import { contextInputTokens, estimateContextMessagesTokens } from '@cognidoc/contracts';
import { describe, expect, it, vi } from 'vitest';
import { consult, consultProse, type AuthorSpec, type ProseSpec } from '../authors/types';
import { AuthorRole, loadConfig } from '../config';
import type { CompletionRequest } from '../llm/provider';
import { Budget } from '../system/io/budget';
import { Cache, RunArtifacts } from '../system/io/cache';
import { createInMemoryCache } from '../system/io/fsCache';
import { createInMemoryOutputSink } from '../system/io/fsOutputSink';
import { S } from '../system/io/json';

vi.mock('../system/io/logger', () => ({ warn: vi.fn(), step: vi.fn() }));

const spec: AuthorSpec<string, { title: string }> = {
  role: AuthorRole.Classifier,
  promptVersion: 'response-format.test',
  system: 'Опиши назначение файла.',
  shape: S.object({ title: S.string('назначение файла') }),
  buildPrompt: (input) => input,
};
const xtxt = [
  '@value(path=$, type=object)',
  '@endvalue',
  '@value(path=$.title, type=string)',
  '# Назначение\nТекст с "кавычками": без экранирования.',
  '@endvalue',
  '@complete',
].join('\n');
const title = '# Назначение\nТекст с "кавычками": без экранирования.';

function fixture(format: 'json' | 'xtxt', replies: string[]) {
  const port = createInMemoryCache();
  const sink = createInMemoryOutputSink();
  const complete = vi.fn<
    (request: CompletionRequest) => Promise<{ text: string; finishReason: string; model: string }>
  >(async () => ({
    text: replies.shift() ?? '',
    finishReason: 'stop',
    model: 'fixture',
  }));
  return {
    port,
    sink,
    complete,
    context: {
      config: loadConfig({}, { contextTokens: 0, responseFormat: format, maxRetries: 3 }),
      budget: new Budget(0),
      provider: { complete },
      cache: new Cache(port),
      artifacts: new RunArtifacts(sink),
      onFailure: vi.fn(),
    },
  };
}

describe('формат ответа и три попытки автора', () => {
  it.each(['json', 'xtxt'] as const)(
    'принимает исправление только на третьей попытке (%s)',
    async (format) => {
      const invalidShape =
        format === 'json' ? '{}' : '@value(path=$, type=object)\n@endvalue\n@complete';
      const f = fixture(format, [
        '',
        invalidShape,
        format === 'json' ? JSON.stringify({ title }) : xtxt,
      ]);
      await expect(consult(f.context, spec, 'Исходная задача')).resolves.toEqual({ title });
      expect(f.complete).toHaveBeenCalledTimes(3);
      expect(f.context.onFailure).not.toHaveBeenCalled();
      expect(f.port.entries.size).toBe(1);
      for (const [request] of f.complete.mock.calls) {
        expect(request.user).toContain('Исходная задача');
        expect(request.responseFormat).toBe(format);
        if (format === 'xtxt') expect(request.system + request.user).not.toMatch(/json/i);
      }
      expect(f.complete.mock.calls[1]![0].user).toContain('ПРЕДЫДУЩИЙ ОТВЕТ НЕ ПРИНЯТ');
      expect(f.complete.mock.calls[2]![0].user).toContain('title');
    },
  );

  it.each(['json', 'xtxt'] as const)(
    'сообщает итоговую ошибку только после трёх непригодных ответов (%s)',
    async (format) => {
      const f = fixture(format, ['не структура', '', 'оборванный ответ']);
      await expect(consult(f.context, spec, 'Задача')).rejects.toThrow('за 3 попыток');
      expect(f.complete).toHaveBeenCalledTimes(3);
      expect(f.context.onFailure).toHaveBeenCalledOnce();
      expect(f.port.entries.size).toBe(0);
      expect(f.sink.failures).toHaveLength(3);
    },
  );

  it('разделяет кеш между форматами и использует успешный ответ повторно', async () => {
    const f = fixture('json', [JSON.stringify({ title }), xtxt]);
    await consult(f.context, spec, 'Задача');
    f.context.config.responseFormat = 'xtxt';
    await consult(f.context, spec, 'Задача');
    await expect(consult(f.context, spec, 'Задача')).resolves.toEqual({ title });
    expect(f.complete).toHaveBeenCalledTimes(2);
    expect(f.port.entries.size).toBe(2);
  });

  it('разделяет кеш по бюджету вызова', async () => {
    const f = fixture('json', [JSON.stringify({ title }), JSON.stringify({ title })]);
    await consult(f.context, spec, 'Задача');
    f.context.config.budget = { maxOutputTokens: 100 };
    await consult(f.context, spec, 'Задача');

    expect(f.complete).toHaveBeenCalledTimes(2);
    expect(f.port.entries.size).toBe(2);
  });

  it('не принимает оборванный XTXT с уже закрытым полем', async () => {
    const f = fixture('xtxt', [xtxt.replace('\n@complete', ''), xtxt]);
    await expect(consult(f.context, spec, 'Задача')).resolves.toEqual({ title });
    expect(f.complete).toHaveBeenCalledTimes(2);
    expect(f.sink.failures).toHaveLength(1);
  });

  it('не принимает формально валидный JSON, оборванный по finish_reason=length', async () => {
    const f = fixture('json', [JSON.stringify({ title })]);
    f.complete.mockImplementationOnce(async () => ({
      text: JSON.stringify({ title: 'часть' }),
      finishReason: 'length',
      model: 'fixture',
    }));

    await expect(consult(f.context, spec, 'Задача')).resolves.toEqual({ title });

    expect(f.complete).toHaveBeenCalledTimes(2);
    expect(f.complete.mock.calls[1]?.[0].user).toContain('Сократи значения полей');
  });

  it('повторяет текстовый документ после обрыва и возвращает только завершённый ответ', async () => {
    const prose: ProseSpec<string> = {
      role: AuthorRole.Writer,
      promptVersion: 'prose-length.test',
      system: 'Подготовь документ.',
      buildPrompt: (input) => input,
    };
    const f = fixture('json', ['черновик']);
    f.complete
      .mockImplementationOnce(async () => ({
        text: 'Оборванный документ',
        finishReason: 'length',
        model: 'fixture',
      }))
      .mockImplementationOnce(async () => ({
        text: '# Завершённый документ',
        finishReason: 'stop',
        model: 'fixture',
      }));

    await expect(consultProse(f.context, prose, 'Задача')).resolves.toBe('# Завершённый документ');
    expect(f.complete).toHaveBeenCalledTimes(2);
    expect(f.complete.mock.calls[1]?.[0].user).toContain('более короткий, но завершённый документ');
  });

  it('вмещает инструкции XTXT и повтор с диагностикой в окно 32K', async () => {
    const f = fixture('xtxt', ['не структура', xtxt]);
    f.context.config.contextTokens = 32768;
    await expect(
      consult(f.context, spec, 'Материал проекта на русском. '.repeat(10000)),
    ).resolves.toEqual({ title });
    expect(f.complete).toHaveBeenCalledTimes(2);
    for (const [request] of f.complete.mock.calls) {
      expect(
        estimateContextMessagesTokens([{ content: request.system }, { content: request.user }]),
      ).toBeLessThanOrEqual(contextInputTokens(32768));
    }
  }, 30000);

  it('прерывает повторы при отмене пользователя', async () => {
    const f = fixture('xtxt', ['']);
    const controller = new AbortController();
    f.complete.mockImplementationOnce(async () => {
      controller.abort();
      return { text: '', finishReason: 'stop', model: 'fixture' };
    });
    await expect(
      consult({ ...f.context, signal: controller.signal }, spec, 'Задача'),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.complete).toHaveBeenCalledOnce();
    expect(f.context.onFailure).not.toHaveBeenCalled();
  });
});
