import { estimateContextMessagesTokens } from '@cognidoc/contracts';
import { describe, expect, it } from 'vitest';
import type { RagConfig } from '../config';
import type { CompleteParams, CompleteResult, Llm } from '../llm';
import { attempt } from '../planner/attempt';
import { maxTokensOf } from '../planner/plan';

/**
 * Слабая модель ломается на том, что сильная не замечает: JSON приходит
 * оборванным, пустым или с прозой вокруг. Проверяется поведение `attempt`
 * ровно в этих случаях — прежде любой сбой разбора означал пустой план,
 * и отличить «модель промолчала» от «ответ не разобрался» было нельзя.
 */

function llmOf(text: string, stop: CompleteResult['stop'] = 'stop'): Llm {
  const push = async (
    params: CompleteParams,
    onDelta?: (chunk: string) => void,
  ): Promise<CompleteResult> => {
    void params;
    onDelta?.(text);

    return { text, stop };
  };

  return {
    complete: async (params) => (await push(params)).text,
    completeFull: push,
    stream: async (params, onDelta) => push(params, onDelta),
  };
}

const SYSTEM = 'system';
const params = { model: 'm', system: SYSTEM, content: 'материал', maxTokens: 1000 };

function config(overrides: Partial<RagConfig> = {}): RagConfig {
  return {
    contextTokens: 32_000,
    outputCharBudget: 26_000,
    ...overrides,
  } as RagConfig;
}

describe('потолок ответа и окно модели', () => {
  it('при окне 32K ограничивает ответ даже на коротком запросе', () => {
    const large = config({ contextTokens: 32_768, outputCharBudget: 120_000 });
    expect(maxTokensOf(large, 'задача')).toBe(16_384);
    expect(maxTokensOf({ ...large, planMaxOutputTokens: 4096 }, 'задача')).toBe(4096);
  });

  it('не просит больше, чем осталось в окне после материала', () => {
    // Русская последовательность плотнее прежней оценки по символам.
    const tokens = maxTokensOf(config({ contextTokens: 8192 }), 'м'.repeat(20_000));

    expect(tokens).toBeLessThanOrEqual(8192);
    expect(tokens).toBe(0);
  });

  it('на коротком материале отдаёт обычный потолок', () => {
    expect(maxTokensOf(config(), 'мало')).toBe(Math.floor(26_000 / 2.2));
  });

  it('при неограниченном окне сохраняет потолок ответа', () => {
    const unlimited = config({ contextTokens: 0 });
    expect(maxTokensOf(unlimited, 'мало')).toBe(Math.floor(26_000 / 2.2));
  });

  it('уважает общий и выходной лимит, когда они заданы в token budget', () => {
    const bounded = config({
      budget: { requestTokens: 4_096, maxOutputTokens: 1_000, adaptive: true },
    });
    expect(maxTokensOf(bounded, 'короткий запрос')).toBe(1_000);
    expect(
      maxTokensOf(
        { ...bounded, budget: { requestTokens: 4_096, maxOutputTokens: 100, adaptive: true } },
        'короткий запрос',
      ),
    ).toBe(0);
  });

  it('не разрешает запрос, в котором после входа остаётся меньше 256 токенов ответа', () => {
    const bounded = config({
      contextTokens: 32_768,
      budget: { requestTokens: 4_096, adaptive: true },
    });
    const targetTokens = 3_500;
    let low = 0;
    let high = 50_000;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const tokens = estimateContextMessagesTokens([
        { content: SYSTEM },
        { content: 'a'.repeat(middle) },
      ]);
      if (tokens >= targetTokens) high = middle;
      else low = middle + 1;
    }
    const content = 'a'.repeat(low);
    const inputTokens = estimateContextMessagesTokens([{ content: SYSTEM }, { content }]);

    expect(inputTokens).toBeGreaterThanOrEqual(targetTokens);
    expect(inputTokens).toBeLessThan(3_586);
    expect(maxTokensOf(bounded, content, SYSTEM)).toBe(0);
  });

  it('на крошечном окне не просит потолок, которого нет', () => {
    // Материал заведомо больше окна: места ответу не осталось. Честный ноль
    // означает отказ до отправки, а не `max_tokens` сверх лимита.
    expect(maxTokensOf(config({ contextTokens: 1000 }), 'м'.repeat(100_000))).toBe(0);
  });
});

describe('разбор ответа при сбое', () => {
  it('отказывает до транспорта, если потолок ответа ниже минимума Планировщика', async () => {
    let streamCalls = 0;
    const base = llmOf('{}');
    const llm: Llm = {
      ...base,
      async stream() {
        streamCalls += 1;
        return { text: '{}', stop: 'stop' };
      },
    };

    await expect(attempt({ ...params, llm, maxTokens: 0 })).rejects.toThrow(/нужно не меньше 256/);
    expect(streamCalls).toBe(0);
  });

  it('сохраняет разные шаги с одним номером и не дублирует их из потока', async () => {
    const step = { order: 1, title: 'Виджет', file: 'src/ui.ts', action: 'Смена цвета' };
    const text = JSON.stringify({
      steps: [step, { ...step, action: 'Смена размера' }, { ...step, order: 3 }],
      operations: [{ op: 'patch' }],
    });
    const result = await attempt({ ...params, llm: llmOf(text), stepsOnly: true });
    expect(result.instructions.steps.map((item) => item.action)).toEqual([
      'Смена цвета',
      'Смена размера',
    ]);
    expect(result.instructions.operations).toEqual([]);
    expect(result.dropped).toEqual([]);
  });

  it('игнорирует подставленные моделью отпечатки и сохраняет сам план', async () => {
    for (const sha256 of ['ошибка', '0'.repeat(64)]) {
      const text = JSON.stringify({
        baseFiles: [{ path: 'src/a.ts', sha256 }],
        steps: [{ order: 1, file: 'src/a.ts', title: 'шаг', action: 'правлю' }],
      });
      const { instructions } = await attempt({ ...params, llm: llmOf(text) });
      expect(instructions.baseFiles).toBeUndefined();
      expect(instructions.steps).toHaveLength(1);
    }
  });

  it('сохраняет шаги, показанные из потока, когда JSON оборван', async () => {
    /**
     * Обрыв по пределу вывода — обычный случай на слабой модели. Шаги,
     * которые уже видел читатель, обязаны попасть и в итог: они настоящие.
     *
     * Починка теперь дописывает закрывающие скобки, поэтому текст
     * разбирается; оборванность остаётся в `stop`, и именно по нему решается
     * повтор по файлам. `parseProblem` в этом случае не ставится: разбор
     * состоялся.
     */
    const truncated =
      '{"summary":"делаю","steps":[{"order":1,"file":"src/a.ts","title":"шаг","action":"правлю"}';

    const result = await attempt({ ...params, llm: llmOf(truncated, 'length') });

    expect(result.stop).toBe('length');
    expect(result.instructions.steps).toHaveLength(1);
  });

  it('называет пустой ответ пустым, а не «нет работы»', async () => {
    const result = await attempt({ ...params, llm: llmOf('') });

    // Причина теперь несёт и длину ответа: она нужна в запросе на исправление.
    expect(result.parseProblem).toContain('модель вернула пустой ответ');
    expect(result.instructions.operations).toEqual([]);
  });

  it('чинит закрытый, но повреждённый JSON вместо отказа', async () => {
    // Висячая запятая — поломка пунктуации, а не смысла: ответ пригоден.
    const result = await attempt({ ...params, llm: llmOf('{"steps": , }') });

    expect(result.parseProblem).toBeUndefined();
    expect(result.repaired?.length).toBeGreaterThan(0);
  });

  it('не жалуется, когда ответ разобрался', async () => {
    const ok = JSON.stringify({
      summary: 'делаю',
      steps: [{ order: 1, file: 'src/a.ts', title: 'шаг', action: 'правлю' }],
      operations: [],
    });

    const result = await attempt({ ...params, llm: llmOf(ok) });

    expect(result.parseProblem).toBeUndefined();
    expect(result.instructions.steps).toHaveLength(1);
  });

  it('берёт JSON из ответа, обёрнутого в прозу', async () => {
    const wrapped =
      'Вот план:\n```json\n{"steps":[{"order":1,"file":"a.ts","title":"т","action":"д"}]}\n```';

    const result = await attempt({ ...params, llm: llmOf(wrapped) });

    expect(result.parseProblem).toBeUndefined();
    expect(result.instructions.steps).toHaveLength(1);
  });
});

describe('починка пунктуации', () => {
  it('разбирает ключ без закрывающей кавычки', async () => {
    // Ровно та поломка, на которой слабая модель теряет весь ответ.
    const broken =
      '{"summary: "делаю", "steps":[{"order: 1, "file": "a.ts", "title": "шаг", "action": "правлю"}]}';

    const result = await attempt({ ...params, llm: llmOf(broken) });

    expect(result.parseProblem).toBeUndefined();
    expect(result.instructions.steps).toHaveLength(1);
    expect(result.repaired?.length).toBeGreaterThan(0);
  });

  it('убирает висячую запятую', async () => {
    const broken = '{"summary":"ок","steps":[{"order":1,"file":"a.ts","title":"т","action":"д"},]}';

    const result = await attempt({ ...params, llm: llmOf(broken) });

    expect(result.parseProblem).toBeUndefined();
    expect(result.instructions.steps).toHaveLength(1);
  });

  it('не трогает двоеточие внутри значения', async () => {
    // Значение начинается с «title:» — это текст, а не сломанный ключ.
    const value = '{"summary":"title: починка","steps":[]}';

    const result = await attempt({ ...params, llm: llmOf(value) });

    expect(result.parseProblem).toBeUndefined();
    expect(result.instructions.summary).toBe('title: починка');
  });

  it('не выдаёт починку за разбор, когда структура не восстанавливается', async () => {
    /**
     * Починка дописывает скобки и спасает почти всё, поэтому «обрыв» больше
     * не ошибка — он остаётся в `stop`. Неразбираемый случай — тот, где
     * структура невозможна: здесь лишняя запятая внутри массива, по которой
     * пакет отказывается угадывать. Отказ обязан дойти до повтора с причиной
     * и началом ответа.
     */
    const broken = await attempt({ ...params, llm: llmOf('{"steps": [1,2,,,3]}') });

    expect(broken.parseIssue?.kind).toBe('syntax');
    expect(broken.parseIssue?.excerpt).toContain('steps');
  });

  it('называет пустой ответ пустым', async () => {
    const empty = await attempt({ ...params, llm: llmOf('   ') });

    expect(empty.parseIssue?.kind).toBe('empty');
  });
});
