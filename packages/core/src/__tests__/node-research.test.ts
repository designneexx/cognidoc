import {
  contextInputTokens,
  estimateContextMessagesTokens,
  type AtomicNode,
  type CustomLlmRequest,
  type CustomLlmResponse,
} from '@cognidoc/contracts';
import { describe, expect, it, vi } from 'vitest';
import { review } from '../authors/nodeResearch';
import { serializeXtxt } from '../system/io/xtxt';
import { researchNode } from '../system/orchestration/researchNode';

const node: AtomicNode = {
  id: 'calc-1',
  projectId: 'shop',
  relPath: 'src/totals.py',
  name: 'subtotal',
  kind: 'function',
  fromLine: 7,
  toLine: 8,
  declaration: 'def subtotal(items):',
  hash: 'v1',
  incomplete: false,
};
const context = [
  'src/totals.py',
  '7| def subtotal(items):',
  '8|     return sum(items)',
  'src/checkout.py',
  '30| total = subtotal(lines)',
  '31| persist(total)',
  'tests/test_totals.py',
  '21| assert subtotal([]) == 0',
  'Описание из документации: alsoReports()',
].join('\n');
const verdict = {
  supported: [
    { statement: 'Складывает позиции (src/totals.py:8).', excerpt: 'sum(items)' },
    { statement: 'Передаёт статистику.', excerpt: 'alsoReports()' },
    { statement: 'Проверяет сеть.', excerpt: 'ping()' },
  ],
  rejected: ['Шифрует сумму.'],
  uncertain: ['Состав items неизвестен.'],
};
const document = [
  '# subtotal',
  '## Назначение',
  'Вычисляет сумму позиций в src/totals.py:8.',
  '## Сценарий',
  'Результат используется при оформлении заказа в src/checkout.py:30.',
  '## Ограничения',
  'Тип элементов не указан.',
].join('\n');
const responses: Record<string, string> = {
  epistemologist: 'Как передаётся итог?',
  resolver: 'Итог сохраняется в обработчике.',
  synthesist: 'Оформление заказа зависит от расчёта.',
  critic: JSON.stringify(verdict),
  methodologist: 'Опиши вычисление перед использованием.',
  writer: document,
};
const roles = Object.keys(responses);

function fixture(override?: (request: CustomLlmRequest) => CustomLlmResponse | undefined) {
  const progress = vi.fn();
  const complete = vi.fn(
    async (request: CustomLlmRequest) => override?.(request) ?? { text: responses[request.role!] },
  );
  const options = {
    node,
    context,
    progress,
    settings: {
      customLlm: { complete },
      models: { heavy: 'local' },
      contextTokens: 32768,
      responseFormat: 'json' as const,
    },
  };
  return { options, progress, complete };
}

describe('исследование одного узла для Визуализации', () => {
  it('передаёт вопросы, ответы и сценарий между шестью авторами, публикует только статью', async () => {
    const { options, progress, complete } = fixture();
    await expect(researchNode(options)).resolves.toBe(document);
    const requests = complete.mock.calls.map(([request]) => request);
    expect(requests.map((r) => r.role)).toEqual(roles);
    expect(progress.mock.calls.map(([role, , step, total]) => [role, step, total])).toEqual(
      roles.map((role, i) => [role, i + 1, 6]),
    );
    for (const r of requests) {
      expect(r).toMatchObject({ module: 'core', model: 'local', json: r.role === 'critic' });
      expect(r.text).toContain('src/totals.py:7');
      expect(r.text).toContain('persist(total)');
      expect(r.text).toContain('assert subtotal([])');
    }
    expect(requests[1].text).toContain(responses.epistemologist);
    expect(requests[2].text).toContain(responses.resolver);
    expect(requests[3].text).toContain(responses.synthesist);
    for (const r of requests.slice(4)) {
      expect(r.text).toContain(verdict.supported[0].statement);
      expect(r.text).toContain(verdict.uncertain[0]);
      expect(r.text).not.toContain(verdict.supported[1].statement);
      expect(r.text).not.toContain(verdict.supported[2].statement);
      expect(r.text).not.toContain(verdict.rejected[0]);
    }
    expect(requests[5].text).toContain(responses.methodologist);
  }, 30000);

  it('принимает другую разметку, сохраняя ограду последнего примера кода', async () => {
    const answer =
      '### Входы\nСписок позиций.\n### Результат\nСумма.\n\n```py\nreturn sum(items)\n```';
    const { options, complete } = fixture((r) =>
      r.role === 'writer' ? { text: answer } : undefined,
    );
    await expect(researchNode(options)).resolves.toBe(answer);
    expect(complete).toHaveBeenCalledTimes(6);
  });

  it('исправляет только статью, сообщает номер попытки и не теряет факты и контракт', async () => {
    let attempt = 0;
    const { options, complete, progress } = fixture((r) => {
      if (r.role !== 'writer') return;
      const answers = [
        'Короткая карточка.',
        '## Ход работы\nСумма.\n## Результат\n',
        '```markdown\r\n' + document + '\r\n```',
      ];
      return { text: answers[attempt++] };
    });
    const signature = 'def subtotal(items):';
    const result = await researchNode({
      ...options,
      contract: { signature, parameters: ['items'], toLine: 7 },
      settings: { ...options.settings, maxRetries: 3 },
    });
    expect(result).toContain(signature);
    expect(result).toContain('## Назначение');
    expect(result).not.toContain('Короткая карточка');
    expect(complete.mock.calls.map(([r]) => r.role)).toEqual([...roles, 'writer', 'writer']);
    const calls = complete.mock.calls.map(([r]) => r);
    for (const r of calls) expect(r.text).toContain('1. items');
    for (const r of calls.slice(5)) {
      expect(r.text).toContain(verdict.supported[0].statement);
      expect(r.text).toContain(responses.methodologist);
      expect(estimateContextMessagesTokens(r.messages)).toBeLessThanOrEqual(
        contextInputTokens(32768),
      );
    }
    expect(calls[6].text).toContain('минимум два');
    expect(calls[7].text).toContain('пуст');
    expect(calls[7].text).not.toContain('Короткая карточка');
    expect(progress.mock.calls.at(-1)).toEqual(['writer', expect.stringContaining('3 из 3'), 6, 6]);
  });

  it('не дублирует приведённую автором сигнатуру и не трактует отсутствие типа как void', async () => {
    const contract = { signature: 'def subtotal(items):', parameters: ['items'], toLine: 7 };
    const answer = document + '\n\n```python\n' + contract.signature + '\n```';
    const { options, complete } = fixture((r) =>
      r.role === 'writer' ? { text: answer } : undefined,
    );
    await expect(researchNode({ ...options, contract })).resolves.toBe(answer);
    expect(complete.mock.calls.at(-1)![0].text).not.toContain('Объявленный тип результата — void');
  });

  it('прерывает повтор при отмене и не публикует черновик', async () => {
    const controller = new AbortController();
    let attempt = 0;
    const { options, complete } = fixture((r) => {
      if (r.role !== 'writer') return;
      if (++attempt === 2) controller.abort();
      return { text: 'Не статья.' };
    });
    await expect(
      researchNode({
        ...options,
        signal: controller.signal,
        settings: { ...options.settings, maxRetries: 3 },
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(complete).toHaveBeenCalledTimes(7);
  });

  it('вмещает сложный запрос в 32К, отмечает пропуски, повторяет неудачный XTXT Критика', async () => {
    let attempts = 0;
    const { options, complete, progress } = fixture((r) =>
      r.role === 'critic'
        ? { text: ++attempts === 1 ? 'битый ответ' : serializeXtxt(verdict, review.shape) }
        : undefined,
    );
    const markdown = await researchNode({
      ...options,
      context: context + '\n' + '9| описание данных\n'.repeat(6000) + '21| UNIQUE_TAIL',
      settings: { ...options.settings, responseFormat: 'xtxt', maxRetries: 2 },
    });
    expect(markdown).toContain('Часть материалов');
    expect(attempts).toBe(2);
    expect(progress.mock.calls.filter(([role]) => role === 'critic')).toHaveLength(2);
    for (const [r] of complete.mock.calls) {
      expect(r.json).toBe(false);
      expect(r.text).toContain('sum(items)');
      expect(r.text).toContain('UNIQUE_TAIL');
      expect(r.maxTokens).toBe(8192);
      expect(estimateContextMessagesTokens(r.messages)).toBeLessThanOrEqual(
        contextInputTokens(32768),
      );
    }
  }, 30000);

  it.each(roles)('не принимает обрыв автора %s даже при корректной форме ответа', async (role) => {
    const { options, complete } = fixture((r) =>
      r.role === role ? { text: responses[role], finishReason: 'length' } : undefined,
    );
    await expect(researchNode(options)).rejects.toThrow(/не завершён/);
    expect(complete).toHaveBeenCalledTimes(roles.indexOf(role) + 1);
  });
  it('не принимает краткое описание вместо исходника и готовой статьи', async () => {
    const { options, complete } = fixture((r) =>
      r.role === 'writer' ? { text: 'Функция расчёта суммы.' } : undefined,
    );
    await expect(researchNode({ ...options, context: 'Краткое описание' })).rejects.toThrow(
      'строки исходного кода',
    );
    expect(complete).not.toHaveBeenCalled();
    await expect(
      researchNode({ ...options, settings: { ...options.settings, maxRetries: 2 } }),
    ).rejects.toThrow(/полный документ.*Попыток — 2.*минимум два/);
    expect(complete).toHaveBeenCalledTimes(7);
  });
  it('не вызывает Писателя, когда все цитаты не подтверждены', async () => {
    const { options, complete } = fixture((r) =>
      r.role === 'critic'
        ? { text: JSON.stringify({ ...verdict, supported: verdict.supported.slice(1) }) }
        : undefined,
    );
    await expect(researchNode(options)).rejects.toThrow('Критик');
    expect(complete).toHaveBeenCalledTimes(4);
  });
  it('передаёт отмену до транспорта и не продолжает цепочку', async () => {
    const controller = new AbortController();
    const { options, complete } = fixture((r) => {
      expect(r.signal).toBe(controller.signal);
      if (r.role === 'resolver') controller.abort();
      return undefined;
    });
    await expect(researchNode({ ...options, signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(complete).toHaveBeenCalledTimes(2);
  });
  it('соблюдает бюджет на всё исследование', async () => {
    const { options, complete } = fixture();
    await expect(
      researchNode({ ...options, settings: { ...options.settings, tokenBudget: 1 } }),
    ).rejects.toThrow(/Бюджет/);
    expect(complete).toHaveBeenCalledOnce();
  });
});
