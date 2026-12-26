import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RagConfig } from '../config';
import type { CorpusPage, CorpusSource } from '../corpus/types';
import type { CompleteParams, CompleteResult, Llm } from '../llm';
import type { PlanEvent } from '../planner/events';
import { buildPlan } from '../planner/plan';

/**
 * Планировщик проверяется по тому, чем он ошибается на слабой модели:
 * выдуманный путь в шаге, пустой steps, оборванный JSON и потеря уже
 * полученных шагов при повторе. Ни один из этих случаев не должен
 * выглядеть готовым планом.
 */

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url));

function page(path: string, summary = 'часть проекта'): CorpusPage {
  return {
    path,
    title: path,
    summary,
    text: `Назначение: ${summary}`,
    brief: summary,
    nodes: [],
    capabilities: [],
    kind: 'page',
  };
}

function sourceOf(pages: CorpusPage[]): CorpusSource {
  return { pages, lines: () => [], slice: () => '' };
}

function config(overrides: Partial<RagConfig> = {}): RagConfig {
  return {
    routerModel: 'router',
    answerModel: 'answer',
    contextTokens: 32_000,
    contextCharBudget: 1_000_000,
    outputCharBudget: 26_000,
    planPages: 12,
    planChunkChars: 20_000,
    planOverlapLines: 10,
    planMaxFragments: 28,
    ...overrides,
  } as RagConfig;
}

type Reply = { text: string; stop?: CompleteResult['stop'] };

type Counter = {
  reportCalls: number;
  planCalls: number;
  planPrompts: string[];
  selectCalls: number;
  selectPrompts: string[];
};

/** Заглушка: отбор и Планировщик отвечают по сценарию, вызовы считаются. */
function stubLlm(params: {
  select?: (call: number) => string;
  plan: (call: number) => Reply;
  report?: Reply;
}): Llm & { counter: Counter } {
  // Счётчик живёт отдельным объектом: геттер через Object.assign копирует
  // значение один раз, и `planCalls` навсегда остался бы нулём.
  const counter: Counter = {
    reportCalls: 0,
    planCalls: 0,
    planPrompts: [],
    selectCalls: 0,
    selectPrompts: [],
  };

  const answer = (text: string, stop: CompleteResult['stop'] = 'stop'): CompleteResult => ({
    text,
    stop,
  });

  const llm: Llm = {
    async complete(p: CompleteParams): Promise<string> {
      counter.selectCalls += 1;
      counter.selectPrompts.push(p.messages.map((message) => message.content).join('\n'));

      return (
        params.select?.(counter.selectCalls) ?? JSON.stringify({ edit: [], read: [], missing: [] })
      );
    },
    async completeFull(p: CompleteParams): Promise<CompleteResult> {
      return answer(await llm.complete(p));
    },
    async stream(p: CompleteParams, onDelta: (text: string) => void): Promise<CompleteResult> {
      if (!p.json) {
        counter.reportCalls++;
        return answer(
          params.report?.text ?? 'Предложение подготовлено. Тесты не запускались.',
          params.report?.stop,
        );
      }
      counter.planCalls += 1;
      counter.planPrompts.push(p.messages.map((message) => message.content).join('\n'));

      const reply = params.plan(counter.planCalls);
      onDelta(reply.text);

      return answer(reply.text, reply.stop ?? 'stop');
    },
  };

  return Object.assign(llm, { counter });
}

function planJson(params: {
  file: string;
  title?: string;
  action?: string;
  find?: string;
  replace?: string;
  operations?: boolean;
}): string {
  const operation =
    params.operations === false
      ? []
      : [
          {
            op: 'patch',
            path: params.file,
            find: params.find ?? 'x',
            replace: params.replace ?? 'y',
          },
        ];

  return JSON.stringify({
    summary: 'правлю шапку',
    steps: [
      {
        order: 1,
        title: params.title ?? 'Радужный заголовок',
        file: params.file,
        entity: 'шапка',
        place: '',
        action: params.action ?? 'добавь градиент',
        code: '.title { color: red }',
      },
    ],
    operations: operation,
  });
}

describe('целевой запрос по реальным исходникам', () => {
  const path = 'packages/web-docs/src/styles.css';
  const absolute = join(ROOT, path);

  /**
   * Хвост файла, который в нём ровно один раз.
   *
   * Три последние строки — не гарантия уникальности: после реального
   * применения правки файл оканчивается блоком `}`, и такой хвост
   * повторяется. Якорь расширяется вверх, пока не станет уникальным.
   */
  function uniqueTail(lines: string[]): string {
    /**
     * Пустые строки по краям якорь не считает: `applyPatch` их отбрасывает.
     * Без этого хвост с завершающим переводом строки проверялся бы на
     * уникальность в одном виде, а искался в другом.
     */
    const trimmed = [...lines];
    while (trimmed.length > 0 && (trimmed[trimmed.length - 1] ?? '').trim().length === 0) {
      trimmed.pop();
    }

    for (let take = 3; take <= Math.min(trimmed.length, 40); take += 1) {
      const candidate = trimmed.slice(-take).join('\n');

      if (candidate.split(candidate).length === 2) return candidate;
    }

    return trimmed.slice(-Math.min(trimmed.length, 40)).join('\n');
  }

  it('ссылается на настоящий файл и правит настоящее содержимое', async () => {
    /**
     * Задача «переливающийся радужный цвет» должна приводить к файлу, который
     * в проекте есть, и к участку, который в нём действительно встречается.
     * Выдуманный путь здесь — самая частая ошибка слабой модели.
     */
    const content = readFileSync(absolute, 'utf8').replace(/\r\n/g, '\n');
    const lines = content.split('\n');
    const find = uniqueTail(lines);
    const replace = `${find}\n/* rainbow */`;

    const llm = stubLlm({
      select: () => JSON.stringify({ edit: [path], read: [], missing: [] }),
      plan: () => ({ text: planJson({ file: path, find, replace }) }),
    });

    const events: PlanEvent[] = [];
    const result = await buildPlan({
      task: 'Сделай заголовок в шапке на фронте переливающимся радужным цветом',
      source: sourceOf([
        page(path, 'стили интерфейса'),
        page('packages/web-docs/src/components/Sidebar.tsx'),
      ]),
      inventory: `- ${path} — стили интерфейса\n- packages/web-docs/src/components/Sidebar.tsx — боковая панель`,
      projectDir: ROOT,
      llm,
      config: config(),
      emit: (event) => events.push(event),
    });

    expect(result.instructions.steps[0]?.file).toBe(path);
    expect(
      result.diffs.map((diff) => diff.path),
      result.missing.join('; '),
    ).toEqual([path]);
    expect(events.filter((event) => event.type === 'step')).toHaveLength(1);
  });
});

describe('шаги сверяются с проектом', () => {
  it('отбрасывает шаг с выдуманным путём и не выдаёт пустой план за готовый', async () => {
    const llm = stubLlm({
      select: () =>
        JSON.stringify({ edit: ['packages/web-docs/src/styles.css'], read: [], missing: [] }),
      plan: () => ({ text: planJson({ file: 'src/components/Header.tsx' }) }),
    });

    const events: PlanEvent[] = [];

    await expect(
      buildPlan({
        task: 'Сделай заголовок в шапке радужным',
        source: sourceOf([page('packages/web-docs/src/styles.css')]),
        inventory: '- packages/web-docs/src/styles.css — стили',
        projectDir: ROOT,
        llm,
        config: config(),
        emit: (event) => events.push(event),
      }),
    ).rejects.toThrow(/План не составлен/);

    // Выдуманный путь не должен дойти до экрана ни одним событием.
    expect(events.some((event) => event.type === 'step')).toBe(false);
    // Число вызовов зависит от нарезки реального styles.css под окно модели.
    expect(llm.counter.planCalls).toBeGreaterThanOrEqual(2);
    expect(llm.counter.planCalls).toBeLessThanOrEqual(config().planMaxFragments + 3);
  });

  it('показывает только те шаги, что попадут в итог', async () => {
    const llm = stubLlm({
      select: () => JSON.stringify({ edit: ['a.ts'], read: [], missing: [] }),
      plan: () => ({
        text: JSON.stringify({
          summary: 'смешанный ответ',
          steps: [
            { order: 1, title: 'настоящий', file: 'a.ts', action: 'правь' },
            { order: 2, title: 'выдуманный', file: 'nope.ts', action: 'правь' },
          ],
          operations: [],
        }),
      }),
    });

    const events: PlanEvent[] = [];
    const result = await buildPlan({
      task: 'правка',
      source: sourceOf([page('a.ts')]),
      inventory: '- a.ts',
      projectDir: ROOT,
      llm,
      config: config(),
      emit: (event) => events.push(event),
    });

    const shown = events.flatMap((event) => (event.type === 'step' ? [event.step.file] : []));

    expect(shown).toEqual(['a.ts']);
    expect(result.instructions.steps.map((step) => step.file)).toEqual(['a.ts']);
  });

  it('не дублирует шаг, пришедший дважды', async () => {
    const step = { order: 1, title: 'шаг', file: 'a.ts', action: 'правь' };
    const llm = stubLlm({
      select: () => JSON.stringify({ edit: ['a.ts'], read: [], missing: [] }),
      plan: () => ({
        text: JSON.stringify({
          summary: 'с',
          steps: [step, { ...step, order: 2 }],
          operations: [],
        }),
      }),
    });

    const result = await buildPlan({
      task: 'правка',
      source: sourceOf([page('a.ts')]),
      inventory: '- a.ts',
      projectDir: ROOT,
      llm,
      config: config(),
    });

    expect(result.instructions.steps).toHaveLength(1);
  });
});

describe('пустой и повреждённый ответ', () => {
  it('переспрашивает один раз, когда шагов нет, и берёт второй ответ', async () => {
    const llm = stubLlm({
      select: () => JSON.stringify({ edit: ['a.ts'], read: [], missing: [] }),
      plan: (call) =>
        call === 1
          ? { text: JSON.stringify({ summary: 'не нашёл', steps: [], operations: [] }) }
          : { text: planJson({ file: 'a.ts' }) },
    });

    const result = await buildPlan({
      task: 'правка',
      source: sourceOf([page('a.ts')]),
      inventory: '- a.ts',
      projectDir: ROOT,
      llm,
      config: config(),
    });

    expect(llm.counter.planCalls).toBe(2);
    expect(result.instructions.steps).toHaveLength(1);
    // Повтор обязан нести причину, а не повторять тот же запрос.
    expect(llm.counter.planPrompts[1]).toContain('ПРЕДЫДУЩИЙ ОТВЕТ НЕ ГОДЕН');
  });

  it('пустой план дважды — отказ, а не успех с нулём шагов', async () => {
    const llm = stubLlm({
      select: () => JSON.stringify({ edit: ['a.ts'], read: [], missing: [] }),
      plan: () => ({ text: JSON.stringify({ summary: 'не нашёл', steps: [], operations: [] }) }),
    });

    await expect(
      buildPlan({
        task: 'правка',
        source: sourceOf([page('a.ts')]),
        inventory: '- a.ts',
        projectDir: ROOT,
        llm,
        config: config(),
      }),
    ).rejects.toThrow(/не нашёл/);

    // Предел повторов: первая попытка и один ремонт, не больше.
    expect(llm.counter.planCalls).toBe(2);
  });

  it('сохраняет неразобранные ответы и показывает путь в отказе', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cognidoc-fail-'));
    const broken = '{"summary":"правлю","steps":[1,2,,,3]}';

    const llm = stubLlm({
      select: () => JSON.stringify({ edit: ['a.ts'], read: [], missing: [] }),
      plan: () => ({ text: broken }),
    });

    try {
      await expect(
        buildPlan({
          task: 'правка',
          source: sourceOf([page('a.ts')]),
          inventory: '- a.ts',
          projectDir: dir,
          llm,
          config: config(),
        }),
      ).rejects.toThrow(/plan-failures/);

      // Причина сбоя обязана оставаться на диске: обрезка в сообщении
      // не даёт увидеть место, где модель сломала JSON.
      const failures = readdirSync(join(dir, '.cognidoc', 'plan-failures'));
      expect(failures.length).toBeGreaterThan(0);
      expect(readFileSync(join(dir, '.cognidoc', 'plan-failures', failures[0]!), 'utf8')).toBe(
        broken,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('чинит оборванный JSON вторым запросом и сохраняет валидный результат', async () => {
    const llm = stubLlm({
      select: () => JSON.stringify({ edit: ['a.ts'], read: [], missing: [] }),
      plan: (call) =>
        call === 1
          ? { text: '{"summary":"правлю","steps":[{"order":1,"title":"шаг"', stop: 'length' }
          : { text: planJson({ file: 'a.ts' }) },
    });

    const result = await buildPlan({
      task: 'правка',
      source: sourceOf([page('a.ts')]),
      inventory: '- a.ts',
      projectDir: ROOT,
      llm,
      config: config(),
    });

    expect(result.instructions.steps[0]?.file).toBe('a.ts');
    expect(result.instructions.steps).toHaveLength(1);
  });

  it('сохраняет шаги и принимает полную patch из компактного повтора', async () => {
    const llm = stubLlm({
      select: () => JSON.stringify({ edit: ['a.ts'], read: [], missing: [] }),
      plan: (call) =>
        call === 1
          ? {
              text: JSON.stringify({
                summary: 'правлю',
                steps: [
                  {
                    order: 1,
                    title: 'два последовательных изменения',
                    file: 'a.ts',
                    action: 'обновить две связанные строки',
                  },
                ],
                operations: [
                  { op: 'patch', path: 'a.ts', find: 'x', replace: 'y' },
                  { op: 'patch', path: 'a.ts', find: 'y', replace: 'обрезанный хвост' },
                ],
              }),
              stop: 'length',
            }
          : {
              text: JSON.stringify({
                operations: [{ op: 'patch', path: 'a.ts', find: 'y', replace: 'полная правка' }],
              }),
            },
    });
    const dir = mkdtempSync(join(tmpdir(), 'cognidoc-compact-'));
    writeFileSync(join(dir, 'a.ts'), 'x\n', 'utf8');

    try {
      const result = await buildPlan({
        task: 'правка',
        source: sourceOf([page('a.ts')]),
        inventory: '- a.ts',
        projectDir: dir,
        llm,
        config: config(),
      });

      expect(llm.counter.planCalls).toBe(2);
      expect(result.instructions.steps).toHaveLength(1);
      expect(result.instructions.operations).toEqual([
        { op: 'patch', path: 'a.ts', find: 'x', replace: 'y' },
        { op: 'patch', path: 'a.ts', find: 'y', replace: 'полная правка' },
      ]);
      expect(result.truncated).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('шаги без операций допустимы', async () => {
    const llm = stubLlm({
      select: () => JSON.stringify({ edit: ['a.ts'], read: [], missing: [] }),
      plan: () => ({ text: planJson({ file: 'a.ts', operations: false }) }),
    });

    const result = await buildPlan({
      task: 'правка',
      source: sourceOf([page('a.ts')]),
      inventory: '- a.ts',
      projectDir: ROOT,
      llm,
      config: config(),
    });

    expect(result.instructions.steps).toHaveLength(1);
    expect(result.instructions.operations).toEqual([]);
  });
});

describe('крупный файл по фрагментам', () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('ошибка одного фрагмента не стирает шаги предыдущего', async () => {
    dir = mkdtempSync(join(tmpdir(), 'cognidoc-plan-'));
    const path = 'src/big.ts';
    const body = Array.from(
      { length: 2600 },
      (_, index) => `export const v${index} = ${index};`,
    ).join('\n');
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body, 'utf8');

    const llm = stubLlm({
      select: () => JSON.stringify({ edit: [path], read: [], missing: [] }),
      plan: (call) =>
        call === 1
          ? { text: planJson({ file: path, title: 'первый фрагмент' }) }
          : { text: '{"summary":"второй фрагмент", "steps": [', stop: 'length' },
    });

    const result = await buildPlan({
      task: 'правка крупного файла',
      source: sourceOf([page(path, 'крупный модуль')]),
      inventory: `- ${path} — крупный модуль`,
      projectDir: dir,
      llm,
      config: config({ contextTokens: 16_000, planChunkChars: 12_000 }),
    });

    // Первый фрагмент остался, второй не стёр его.
    expect(result.instructions.steps[0]?.title).toBe('первый фрагмент');
    expect(result.truncated).toContain(path);
  });

  it('полный проход по всем фрагментам не помечает файл оборванным', async () => {
    dir = mkdtempSync(join(tmpdir(), 'cognidoc-plan-complete-'));
    const path = 'src/big.ts';
    const body = Array.from(
      { length: 500 },
      (_, index) => `export const v${index} = ${index};`,
    ).join('\n');
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body, 'utf8');

    const llm = stubLlm({
      select: () => JSON.stringify({ edit: [path], read: [], missing: [] }),
      plan: () => ({ text: planJson({ file: path, operations: false }) }),
    });

    const result = await buildPlan({
      task: 'описать и проверить крупный файл',
      source: sourceOf([page(path, 'крупный модуль')]),
      inventory: `- ${path} — крупный модуль`,
      projectDir: dir,
      llm,
      config: config({
        contextTokens: 0,
        contextCharBudget: 6_000,
        planChunkChars: 2_000,
        planMaxFragments: 10,
      }),
    });

    expect(llm.counter.planCalls).toBeGreaterThan(1);
    expect(result.truncated).toEqual([]);
  });
});

describe('повтор после непригодного ответа', () => {
  it('переспрашивает испорченный JSON и берёт второй ответ', async () => {
    const llm = stubLlm({
      select: () => JSON.stringify({ edit: ['a.ts'], read: [], missing: [] }),
      plan: (call) =>
        call === 1
          ? { text: '{"summary":"правлю", "steps":[{"order:1, "title":"шаг"}]' }
          : { text: planJson({ file: 'a.ts', operations: false }) },
    });

    const result = await buildPlan({
      task: 'правка',
      source: sourceOf([page('a.ts')]),
      inventory: '- a.ts',
      projectDir: ROOT,
      llm,
      config: config(),
    });

    expect(llm.counter.planCalls).toBe(2);
    expect(result.instructions.steps).toHaveLength(1);
    // Повтор обязан назвать причину, а не повторить запрос дословно.
    // Оборванный ответ просится коротко: формулировка отличается от
    // «испорченного» JSON, но причина названа так же явно.
    expect(llm.counter.planPrompts[1]).toMatch(/ПРЕДЫДУЩИЙ ОТВЕТ (НЕ ПРИНЯТ|ОБОРВАН)/);
    // Для обрыва просим операции, для порчи — правильную запись ключей.
    expect(llm.counter.planPrompts[1]).toMatch(/"title": "…"|Верни КОРОТКО/);
  });

  it('переспрашивает, когда шаг отброшен проверкой формы', async () => {
    const llm = stubLlm({
      select: () => JSON.stringify({ edit: ['a.ts'], read: [], missing: [] }),
      plan: (call) =>
        call === 1
          ? {
              // `action` пуст: шаг не проходит схему и попадает в `dropped`.
              text: JSON.stringify({
                summary: 'с',
                steps: [{ order: 1, file: 'a.ts', title: 'т', action: '' }],
                operations: [],
              }),
            }
          : { text: planJson({ file: 'a.ts', operations: false }) },
    });

    const result = await buildPlan({
      task: 'правка',
      source: sourceOf([page('a.ts')]),
      inventory: '- a.ts',
      projectDir: ROOT,
      llm,
      config: config(),
    });

    expect(llm.counter.planCalls).toBe(2);
    expect(llm.counter.planPrompts[1]).toContain('проверкой формы');
    expect(result.instructions.steps).toHaveLength(1);
  });

  it('не переспрашивает, когда ответ разобрался полностью', async () => {
    const llm = stubLlm({
      select: () => JSON.stringify({ edit: ['a.ts'], read: [], missing: [] }),
      plan: () => ({ text: planJson({ file: 'a.ts', operations: false }) }),
    });

    await buildPlan({
      task: 'правка',
      source: sourceOf([page('a.ts')]),
      inventory: '- a.ts',
      projectDir: ROOT,
      llm,
      config: config(),
    });

    expect(llm.counter.planCalls).toBe(1);
    expect(llm.counter.reportCalls).toBe(1);
  });

  it('помечает оборванный технический отчёт как черновик', async () => {
    const llm = stubLlm({
      select: () => JSON.stringify({ edit: ['a.ts'], read: [], missing: [] }),
      plan: () => ({ text: planJson({ file: 'a.ts', operations: false }) }),
      report: { text: '## Как работает\nТекст оборван', stop: 'length' },
    });

    const result = await buildPlan({
      task: 'правка',
      source: sourceOf([page('a.ts')]),
      inventory: '- a.ts',
      projectDir: ROOT,
      llm,
      config: config(),
    });

    expect(result.report).toContain('Отчёт оборван');
    expect(result.report).toContain('Текст оборван');
    expect(result.report).toContain('Подтверждённые сведения');
  });
});

describe('правка участком проверяется по файлу', () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function projectWith(path: string, body: string): string {
    dir = mkdtempSync(join(tmpdir(), 'cognidoc-patch-'));
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body, 'utf8');

    return dir;
  }

  it('сворачивает разные описания одной вставки, сохраняя следующий шаг для той же сущности', async () => {
    const file = 'src/plan.ts';
    const root = projectWith(file, 'const RETRIES = 2;\n');
    const step = {
      order: 1,
      title: 'Увеличить лимит',
      file,
      entity: 'RETRIES',
      place: 'строка 1',
      action: 'Поставить 3',
      code: 'const RETRIES = 3;',
    };
    const llm = stubLlm({
      select: () => JSON.stringify({ edit: [file] }),
      plan: () => ({
        text: JSON.stringify({
          summary: 'Лимит',
          steps: [
            step,
            {
              ...step,
              entity: 'константа RETRIES',
              title: 'Сменить число попыток',
              action: 'Повысить лимит',
              place: 'строка 626',
            },
            { ...step, code: 'export { RETRIES };' },
          ],
          operations: [],
        }),
      }),
    });
    const events: PlanEvent[] = [];
    const result = await buildPlan({
      task: 'правка',
      source: sourceOf([page(file)]),
      inventory: file,
      projectDir: root,
      llm,
      config: config(),
      emit: (event) => events.push(event),
    });
    expect(events.filter((event) => event.type === 'step')).toHaveLength(2);
    expect(result.instructions.steps.map((item) => item.code)).toEqual([
      step.code,
      'export { RETRIES };',
    ]);
  });

  it('отбрасывает неоднозначный участок и оставляет шаг', async () => {
    const path = 'src/a.ts';
    const root = projectWith(
      path,
      'export function a() {\n  return 1;\n}\n\nexport function b() {\n  return 2;\n}\n',
    );

    const llm = stubLlm({
      select: () => JSON.stringify({ edit: [path], read: [], missing: [] }),
      plan: () => ({
        text: JSON.stringify({
          summary: 'правлю',
          steps: [{ order: 1, title: 'правка', file: path, action: 'меняю' }],
          // `}` встречается в файле несколько раз — замена неоднозначна.
          operations: [{ op: 'patch', path, find: '}', replace: '}\n' }],
        }),
      }),
    });

    const result = await buildPlan({
      task: 'правка',
      source: sourceOf([page(path, 'модуль')]),
      inventory: `- ${path}`,
      projectDir: root,
      llm,
      config: config(),
    });

    expect(result.instructions.operations).toEqual([]);
    expect(result.instructions.steps).toHaveLength(1);
    expect(result.missing.join(' ')).toMatch(/встречается \d+ раз/);
  });

  it('отбрасывает участок, которого в файле нет', async () => {
    const path = 'src/a.ts';
    const root = projectWith(path, 'export const a = 1;\n');

    const llm = stubLlm({
      select: () => JSON.stringify({ edit: [path], read: [], missing: [] }),
      plan: () => ({
        text: JSON.stringify({
          summary: 'правлю',
          steps: [{ order: 1, title: 'правка', file: path, action: 'меняю' }],
          operations: [{ op: 'patch', path, find: 'такого текста нет', replace: 'x' }],
        }),
      }),
    });

    const result = await buildPlan({
      task: 'правка',
      source: sourceOf([page(path, 'модуль')]),
      inventory: `- ${path}`,
      projectDir: root,
      llm,
      config: config(),
    });

    expect(result.instructions.operations).toEqual([]);
    expect(result.missing.join(' ')).toContain('не найден');
  });

  it('оставляет однозначный участок и считает diff', async () => {
    const path = 'src/a.ts';
    const root = projectWith(path, 'export const a = 1;\nexport const b = 2;\n');

    const llm = stubLlm({
      select: () => JSON.stringify({ edit: [path], read: [], missing: [] }),
      plan: () => ({
        text: JSON.stringify({
          summary: 'правлю',
          steps: [{ order: 1, title: 'правка', file: path, action: 'меняю' }],
          operations: [
            { op: 'patch', path, find: 'export const b = 2;', replace: 'export const b = 3;' },
          ],
        }),
      }),
    });

    const result = await buildPlan({
      task: 'правка',
      source: sourceOf([page(path, 'модуль')]),
      inventory: `- ${path}`,
      projectDir: root,
      llm,
      config: config(),
    });

    expect(result.instructions.operations).toHaveLength(1);
    expect(result.diffs[0]?.after).toContain('export const b = 3;');
    expect(result.missing).toEqual([]);
  });

  it('находит правку в CRLF-файле, когда модель прислала LF', async () => {
    /**
     * Файлы репозитория лежат в CRLF, а `find` от модели приходит с `\n`.
     * Проверка сравнивала подстроки в сыром тексте и отбрасывала каждую
     * многострочную правку — именно это давало шесть отказов подряд.
     * Применение (`applyPatch`) приводило текст к LF всегда; проверка обязана
     * идти тем же кодом.
     */
    const path = 'src/a.ts';
    const root = projectWith(path, 'export const a = 1;\r\nexport const b = 2;\r\n');

    const llm = stubLlm({
      select: () => JSON.stringify({ edit: [path], read: [], missing: [] }),
      plan: () => ({
        text: JSON.stringify({
          summary: 'правлю',
          steps: [{ order: 1, title: 'правка', file: path, action: 'меняю' }],
          operations: [
            {
              op: 'patch',
              path,
              find: 'export const a = 1;\nexport const b = 2;',
              replace: 'export const a = 10;\nexport const b = 20;',
            },
          ],
        }),
      }),
    });

    const result = await buildPlan({
      task: 'правка',
      source: sourceOf([page(path, 'модуль')]),
      inventory: `- ${path}`,
      projectDir: root,
      llm,
      config: config(),
    });

    expect(result.instructions.operations).toHaveLength(1);
    expect(result.missing).toEqual([]);
    expect(result.diffs[0]?.after).toContain('export const a = 10;');
  });

  it('допускает переотступ участка, как и при применении', async () => {
    const path = 'src/a.ts';
    const root = projectWith(path, 'function a() {\n    return 1;\n}\n');

    const llm = stubLlm({
      select: () => JSON.stringify({ edit: [path], read: [], missing: [] }),
      plan: () => ({
        text: JSON.stringify({
          summary: 'правлю',
          steps: [{ order: 1, title: 'правка', file: path, action: 'меняю' }],
          // Отступ не совпадает с файлом: модель выравнивает иначе.
          operations: [{ op: 'patch', path, find: '\treturn 1;', replace: '\treturn 2;' }],
        }),
      }),
    });

    const result = await buildPlan({
      task: 'правка',
      source: sourceOf([page(path, 'модуль')]),
      inventory: `- ${path}`,
      projectDir: root,
      llm,
      config: config(),
    });

    expect(result.instructions.operations).toHaveLength(1);
  });

  it('применяет несколько правок одного файла по порядку', async () => {
    const path = 'src/a.ts';
    const root = projectWith(path, 'export const a = 1;\n');

    const llm = stubLlm({
      select: () => JSON.stringify({ edit: [path], read: [], missing: [] }),
      plan: () => ({
        text: JSON.stringify({
          summary: 'правлю',
          steps: [{ order: 1, title: 'правка', file: path, action: 'меняю' }],
          operations: [
            { op: 'patch', path, find: 'export const a = 1;', replace: 'export const a = 2;' },
            // Второй якорь существует только после первой правки.
            { op: 'patch', path, find: 'export const a = 2;', replace: 'export const a = 3;' },
          ],
        }),
      }),
    });

    const result = await buildPlan({
      task: 'правка',
      source: sourceOf([page(path, 'модуль')]),
      inventory: `- ${path}`,
      projectDir: root,
      llm,
      config: config(),
    });

    expect(result.instructions.operations).toHaveLength(2);
    // Показ обязан идти по порядку: вторая правка считается по тексту после первой.
    expect(result.diffs).toHaveLength(2);
    expect(result.diffs[1]?.after).toContain('export const a = 3;');
    expect(result.instructions.baseFiles).toEqual([
      {
        path,
        sha256: createHash('sha256').update('export const a = 1;\n').digest('hex'),
      },
    ]);
  });

  it.each(['useCalendar({b: 1, a: 2});', 'useCalendar({a: 0, b: 1, c: 3});'])(
    'отмечает повтор %s для ручной проверки, не стирая первый вызов',
    async (other) => {
      const path = 'src/calendar.ts';
      const first = 'useCalendar({a: 1, b: 2});';
      const root = projectWith(path, '// before\nreturn calendar;\n');
      const llm = stubLlm({
        select: () => JSON.stringify({ edit: [path] }),
        plan: () => ({
          text: JSON.stringify({
            summary: 'Календарь',
            steps: [{ title: 'Вызов', file: path, order: 1, action: 'Настроить календарь' }],
            operations: [
              { op: 'patch', path, find: '// before', replace: first },
              {
                op: 'patch',
                path,
                find: 'return calendar;',
                replace: other + '\nreturn calendar;',
              },
            ],
          }),
        }),
      });
      const result = await buildPlan({
        task: 'Добавь календарь',
        source: sourceOf([page(path)]),
        inventory: path,
        projectDir: root,
        llm,
        config: config(),
      });
      expect(result.instructions.operations).toHaveLength(1);
      expect(result.missing.join(' ')).toContain('возможный повтор вызова useCalendar');
      expect(result.diffs[0]?.after).toBe(first + '\nreturn calendar;\n');
    },
  );

  it('не склеивает вызовы хука в разных функциях', async () => {
    const path = 'src/calendar.ts';
    const before = 'function A(){\nuseCalendar({a:1,b:2});\n}\nfunction B(){\n// here\n}';
    const root = projectWith(path, before);
    const llm = stubLlm({
      select: () => JSON.stringify({ edit: [path] }),
      plan: () => ({
        text: planJson({ file: path, find: '// here', replace: 'useCalendar({b:1,a:2});' }),
      }),
    });
    const result = await buildPlan({
      task: 'Календарь в B',
      source: sourceOf([page(path)]),
      inventory: path,
      projectDir: root,
      llm,
      config: config(),
    });
    expect(result.diffs[0]?.after.match(/useCalendar/gu)).toHaveLength(2);
  });

  it('отказывает при изменении файла пользователем в процессе планирования', async () => {
    const path = 'src/a.ts';
    const root = projectWith(path, 'x\r\n');
    const llm = stubLlm({
      select: () => JSON.stringify({ edit: [path] }),
      plan: () => {
        writeFileSync(join(root, path), 'x\r\n// developer\r\n');
        return { text: planJson({ file: path }) };
      },
    });
    await expect(
      buildPlan({
        task: 'правка',
        source: sourceOf([page(path)]),
        inventory: path,
        projectDir: root,
        llm,
        config: config(),
      }),
    ).rejects.toThrow('файл изменился во время планирования');
    expect(readFileSync(join(root, path), 'utf8')).toBe('x\r\n// developer\r\n');
  });

  it('возвращает агенту шаги и исходные отпечатки без операций, генерации кода и отчёта', async () => {
    const path = 'src/a.ts';
    const created = 'src/new.ts';
    const body = 'x\r\n';
    const root = projectWith(path, body);
    const llm = stubLlm({
      select: () => JSON.stringify({ edit: [path], create: [created] }),
      plan: () => ({ text: planJson({ file: path }) }),
    });
    const result = await buildPlan({
      task: 'правка',
      source: sourceOf([page(path)]),
      inventory: path,
      projectDir: root,
      llm,
      config: config(),
      mode: 'outline',
    });
    expect(result.instructions.operations).toEqual([]);
    expect(result.instructions.steps).toHaveLength(1);
    expect(result.instructions.steps[0]?.code).toBe('');
    expect(result.sources).toEqual([
      { path, sha256: createHash('sha256').update(body).digest('hex') },
      { path: created, sha256: null },
    ]);
    expect(result.diffs).toEqual([]);
    expect(llm.counter.planCalls).toBe(1);
    expect(llm.counter.reportCalls).toBe(0);
    expect(llm.counter.planPrompts[0]).toContain('Не генерируй реализации');
  });

  it('в уточнении не превращает файл из предыдущей задачи в цель создания', async () => {
    const path = 'src/quote.ts';
    const root = projectWith(path, 'x\n');
    writeFileSync(join(root, 'src/discount.ts'), 'y\n');
    const context = 'Предыдущий план затрагивал src/discount.ts';
    const llm = stubLlm({
      select: () => JSON.stringify({ edit: [path] }),
      plan: () => ({ text: planJson({ file: path, operations: false }) }),
    });
    const result = await buildPlan({
      task: 'Меняй только src/quote.ts',
      context,
      source: sourceOf([page(path)]),
      inventory: path,
      projectDir: root,
      llm,
      config: config(),
      mode: 'outline',
    });
    expect(llm.counter.selectPrompts[0]).toContain(context);
    expect(llm.counter.planPrompts[0]).toContain(context);
    expect(result.sources?.map((file) => file.path)).toEqual([path]);
  });

  it('в outline допускает новый файл, названный только шагом, рядом с целью', async () => {
    const path = 'src/a.ts';
    const file = 'src/a.test.ts';
    const root = projectWith(path, 'x\n');
    const llm = stubLlm({
      select: () => JSON.stringify({ edit: [path] }),
      plan: () => ({ text: planJson({ file, operations: false }) }),
    });
    const events: PlanEvent[] = [];
    const result = await buildPlan({
      task: 'добавь тест',
      source: sourceOf([page(path)]),
      inventory: path,
      projectDir: root,
      llm,
      config: config(),
      mode: 'outline',
      emit: (event) => events.push(event),
    });
    expect(result.sources).toContainEqual({ path: file, sha256: null });
    expect(result.instructions.operations).toEqual([]);
    expect(result.missing).toEqual([]);
    expect(result.files.find((f) => f.path === file)?.content).toBe('new');
    expect(events.some((e) => e.type === 'stage' && e.stage === 'diff')).toBe(false);
  });

  it('не продолжает отбор при отмене незавершённого вызова модели', async () => {
    const controller = new AbortController();
    const llm = stubLlm({ plan: () => ({ text: planJson({ file: 'a.ts' }) }) });
    let received: AbortSignal | undefined;
    llm.complete = async (input) => {
      received = input.signal;
      controller.abort(new Error('Остановлено редактором'));
      return new Promise<string>(() => {});
    };
    await expect(
      buildPlan({
        task: 'правка',
        source: sourceOf([page('a.ts')]),
        inventory: 'a.ts',
        projectDir: ROOT,
        llm,
        config: config(),
        signal: controller.signal,
      }),
    ).rejects.toThrow('Остановлено редактором');
    expect(received?.aborted).toBe(true);
    expect(llm.counter.planCalls).toBe(0);
  });
});

describe('создание нового файла', () => {
  const NEW = 'packages/web-docs/src/components/CustomSelect.tsx';

  /**
   * Свой пустой проект, а не корень репозитория: файл, который план создаёт,
   * не должен существовать до теста. Он мог появиться в рабочем дереве после
   * реального применения правки, и тогда «новый путь» перестаёт быть новым.
   */
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cognidoc-create-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('не создаёт копию файла соседа из общего запроса или write, но допускает совпадающий локальный путь', async () => {
    const here = 'src/api.ts';
    const other = 'src/booking.ts';
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, here), 'export const x = 1;\n');
    const draft = JSON.parse(
      planJson({ file: here, find: 'export const x = 1;', replace: 'export const x = 2;' }),
    );
    draft.operations.push({ op: 'write', path: other, content: 'function bookTicket(){}' });
    draft.steps.push({ ...draft.steps[0], file: other, order: 2 });
    const result = await buildPlan({
      task: 'Обнови src/api.ts и src/booking.ts',
      source: sourceOf([page(here)]),
      inventory: here,
      projectDir: dir,
      config: config(),
      foreignPaths: [here, other],
      llm: stubLlm({
        select: () => JSON.stringify({ edit: [here], create: [other] }),
        plan: () => ({ text: JSON.stringify(draft) }),
      }),
    });
    expect(result.instructions.operations).toEqual([expect.objectContaining({ path: here })]);
    expect(result.instructions.steps.map((item) => item.file)).toEqual([here]);
    expect(result.diffs.map((item) => item.path)).toEqual([here]);
  });
  it.each(['src/api.ts', 'src/other.ts'])(
    'перепроверяет единственный несработавший patch, не даёт сменить файл на %s',
    async (next) => {
      const file = 'src/api.ts';
      mkdirSync(join(dir, 'src'));
      writeFileSync(join(dir, file), 'export const a = 1;\n');
      const llm = stubLlm({
        select: () => JSON.stringify({ edit: [file] }),
        plan: (n) => ({
          text: planJson({
            file: n === 1 ? file : next,
            find: n === 1 ? 'missing' : 'export const a = 1;',
            replace: 'export const a = 2;',
          }),
        }),
      });
      const result = await buildPlan({
        task: 'Измени src/api.ts',
        source: sourceOf([page(file)]),
        inventory: file,
        projectDir: dir,
        config: config(),
        foreignPaths: ['src/other.ts'],
        llm,
      });
      expect(llm.counter.planCalls).toBe(2);
      expect(result.instructions.operations).toHaveLength(next === file ? 1 : 0);
      expect(result.diffs.map((item) => item.path)).toEqual(next === file ? [file] : []);
    },
  );
  function createPlan(params: {
    file: string;
    op: 'write' | 'patch';
    content?: string;
    /** Файл шага: у невыбранной цели шаг пришлось бы отбросить. */
    stepFile?: string;
  }): string {
    const operation =
      params.op === 'write'
        ? { op: 'write', path: params.file, content: params.content ?? 'export const X = 1;\n' }
        : { op: 'patch', path: params.file, find: 'x', replace: 'y' };

    return JSON.stringify({
      summary: 'создаю компонент',
      steps: [
        {
          order: 1,
          title: 'Создать компонент',
          file: params.stepFile ?? params.file,
          entity: 'CustomSelect',
          place: 'новый файл',
          action: 'создать компонент',
          code: params.content ?? 'export const X = 1;',
        },
      ],
      operations: [operation],
    });
  }

  it('write в явно названный новый путь доходит до плана и diff', async () => {
    const llm = stubLlm({
      select: () => JSON.stringify({ edit: [], read: [], missing: [] }),
      plan: () => ({ text: createPlan({ file: NEW, op: 'write' }) }),
    });

    const result = await buildPlan({
      task: `Замени select в ${NEW} на кастомный`,
      source: sourceOf([page('a.ts')]),
      inventory: '- a.ts',
      projectDir: dir,
      llm,
      config: config(),
    });

    expect(result.instructions.steps).toHaveLength(1);
    expect(result.instructions.steps[0]?.file).toBe(NEW);
    expect(result.instructions.operations).toHaveLength(1);
    expect(result.diffs[0]).toMatchObject({ path: NEW, added: true });
    expect(result.instructions.baseFiles).toEqual([{ path: NEW, sha256: null }]);
  });

  it('новый файл рядом с правимым создаётся, даже если отбор его не назвал', async () => {
    const ask = 'packages/web-docs/src/components/AskWiki.tsx';
    const component = 'packages/web-docs/src/components/CustomSelect.tsx';
    const css = 'packages/web-docs/src/components/CustomSelect.css';

    /**
     * Имя нового компонента знает только план: отбор видит лишь существующие
     * файлы. Ровно на этом сломался запрос про `<select>` — обе цели отбора
     * были «невыбранными», хотя задача прямо просит создать файл.
     */
    const text = JSON.stringify({
      version: 1,
      summary: 'заменяю select на новый компонент',
      steps: [
        {
          order: 1,
          title: 'Создать новый компонент',
          file: component,
          entity: 'CustomSelect',
          place: 'новый файл',
          action: 'создать компонент',
          code: 'export const CustomSelect = () => null;',
        },
        {
          order: 2,
          title: 'Добавить стили',
          file: css,
          entity: 'CustomSelect',
          place: 'новый файл',
          action: 'добавить стили',
          code: '.select { color: red; }',
        },
      ],
      operations: [
        { op: 'write', path: component, content: 'export const CustomSelect = () => null;\n' },
        { op: 'write', path: css, content: '.select { color: red; }\n' },
      ],
    });

    const llm = stubLlm({
      select: () => JSON.stringify({ edit: [], read: [], missing: [] }),
      plan: () => ({ text }),
    });

    const result = await buildPlan({
      task: `Замени стандартный <select> в файле ${ask} на кастомный. Сейчас такого компонента нет, поэтому создай новый.`,
      source: sourceOf([page(ask)]),
      inventory: `- ${ask}`,
      projectDir: dir,
      llm,
      config: config(),
    });

    expect(result.instructions.steps).toHaveLength(2);
    expect(result.instructions.operations).toHaveLength(2);
    expect(result.missing.join('\n')).not.toContain('невыбранного');
    expect(result.missing.join('\n')).not.toContain('путь, которого нет');
    expect(result.diffs.every((diff) => diff.added)).toBe(true);
  });

  it('write в невыбранный путь отбрасывается с причиной', async () => {
    const llm = stubLlm({
      select: () => JSON.stringify({ edit: ['a.ts'], read: [], missing: [] }),
      plan: () => ({
        text: createPlan({ file: 'src/invented.ts', op: 'write', stepFile: 'a.ts' }),
      }),
    });

    const result = await buildPlan({
      task: 'правка',
      source: sourceOf([page('a.ts')]),
      inventory: '- a.ts',
      projectDir: ROOT,
      llm,
      config: config(),
    });

    expect(result.instructions.operations).toEqual([]);
    expect(result.missing.join('\n')).toContain('невыбранного файла');
  });

  it('patch для нового файла не принимается: нужна операция write', async () => {
    const llm = stubLlm({
      select: () => JSON.stringify({ edit: [], read: [], missing: [] }),
      plan: () => ({ text: createPlan({ file: NEW, op: 'patch' }) }),
    });

    const result = await buildPlan({
      task: `Добавь компонент ${NEW}`,
      source: sourceOf([page('a.ts')]),
      inventory: '- a.ts',
      projectDir: dir,
      llm,
      config: config(),
    });

    expect(result.instructions.operations).toEqual([]);
    expect(result.missing.join('\n')).toContain('для нового файла нужна операция write');
  });

  it('абсолютный путь отбрасывается до записи', async () => {
    const llm = stubLlm({
      select: () => JSON.stringify({ edit: ['a.ts'], read: [], missing: [] }),
      plan: () => ({ text: createPlan({ file: 'C:/tmp/x.ts', op: 'write', stepFile: 'a.ts' }) }),
    });

    const result = await buildPlan({
      task: 'правка',
      source: sourceOf([page('a.ts')]),
      inventory: '- a.ts',
      projectDir: ROOT,
      llm,
      config: config(),
    });

    expect(result.instructions.operations).toEqual([]);
    expect(result.missing.join('\n')).toContain('абсолютный путь');
  });
});

describe('цели правки и файлы для чтения', () => {
  /**
   * Свой проект с настоящими файлами: проверка правки участком читает текст
   * с диска, и на несуществующем файле отказ придёт по другой причине —
   * тогда тест перестал бы отличать ограничение целей от отсутствия файла.
   */
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cognidoc-scope-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function project(files: Record<string, string>): void {
    for (const [path, content] of Object.entries(files)) {
      const full = join(dir, path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content, 'utf8');
    }
  }

  function planWith(params: {
    stepFile: string;
    operation: Record<string, unknown>;
    summary?: string;
  }): string {
    return JSON.stringify({
      version: 1,
      summary: params.summary ?? 'правка',
      steps: [
        {
          order: 1,
          title: 'шаг',
          file: params.stepFile,
          entity: '',
          place: '',
          action: 'правка',
          code: '',
        },
      ],
      operations: [params.operation],
    });
  }

  it('правка файла, показанного только для чтения, отбрасывается', async () => {
    project({ 'a.ts': 'const a = 1;\n', 'b.ts': 'const b = 1;\n' });

    const llm = stubLlm({
      select: () => JSON.stringify({ edit: ['a.ts'], read: ['b.ts'], missing: [] }),
      plan: () =>
        ({
          text: planWith({
            stepFile: 'a.ts',
            operation: { op: 'patch', path: 'b.ts', find: 'const b = 1;', replace: 'const b = 2;' },
          }),
        }) as Reply,
    });

    const result = await buildPlan({
      task: 'правка',
      source: sourceOf([page('a.ts'), page('b.ts')]),
      inventory: '- a.ts\n- b.ts',
      projectDir: dir,
      llm,
      config: config(),
    });

    expect(result.instructions.operations).toEqual([]);
    expect(result.missing.join('\n')).toContain('только для чтения');
  });

  it('операция над существующим, но невыбранным файлом отбрасывается', async () => {
    project({ 'a.ts': 'const a = 1;\n', 'c.ts': 'const c = 1;\n' });

    const llm = stubLlm({
      select: () => JSON.stringify({ edit: ['a.ts'], read: [], missing: [] }),
      plan: () =>
        ({
          text: planWith({
            stepFile: 'a.ts',
            operation: { op: 'patch', path: 'c.ts', find: 'const c = 1;', replace: 'const c = 2;' },
          }),
        }) as Reply,
    });

    const result = await buildPlan({
      task: 'правка',
      source: sourceOf([page('a.ts'), page('c.ts')]),
      inventory: '- a.ts\n- c.ts',
      projectDir: dir,
      llm,
      config: config(),
    });

    expect(result.instructions.operations).toEqual([]);
    expect(result.missing.join('\n')).toContain('не входит в цели правки');
  });

  it('write в существующий невыбранный файл отбрасывается: перезапись уничтожила бы его', async () => {
    project({ 'a.ts': 'const a = 1;\n', 'c.ts': 'const c = 1;\n' });

    const llm = stubLlm({
      select: () => JSON.stringify({ edit: ['a.ts'], read: [], missing: [] }),
      plan: () =>
        ({
          text: planWith({
            stepFile: 'a.ts',
            operation: { op: 'write', path: 'c.ts', content: 'const c = 2;\n' },
          }),
        }) as Reply,
    });

    const result = await buildPlan({
      task: 'правка',
      source: sourceOf([page('a.ts'), page('c.ts')]),
      inventory: '- a.ts\n- c.ts',
      projectDir: dir,
      llm,
      config: config(),
    });

    expect(result.instructions.operations).toEqual([]);
    expect(result.missing.join('\n')).toContain('не входит в цели правки');
  });

  it('межпакетная правка работает, когда файл выбран целью', async () => {
    const app = 'packages/web-docs/src/App.tsx';
    const llmFile = 'packages/rag/src/llm.ts';

    project({ [app]: 'export const App = null;\n', [llmFile]: 'export const model = 1;\n' });

    const llm = stubLlm({
      select: () => JSON.stringify({ edit: [app, llmFile], read: [], missing: [] }),
      plan: () =>
        ({
          text: planWith({
            stepFile: llmFile,
            operation: {
              op: 'patch',
              path: llmFile,
              find: 'export const model = 1;',
              replace: 'export const model = 2;',
            },
          }),
        }) as Reply,
    });

    const result = await buildPlan({
      task: `поправь модель в ${llmFile}`,
      source: sourceOf([page(app), page(llmFile)]),
      inventory: `- ${app}\n- ${llmFile}`,
      projectDir: dir,
      llm,
      config: config(),
    });

    expect(result.instructions.operations).toHaveLength(1);
    expect(result.diffs[0]?.after).toContain('export const model = 2;');
  });

  it('повторный отбор расширяет цели, и правка найденного файла проходит', async () => {
    project({ 'a.ts': 'const a = 1;\n', 'c.ts': 'const c = 1;\n' });

    const llm = stubLlm({
      select: (call) =>
        call === 1
          ? JSON.stringify({ edit: ['a.ts'], read: [], missing: ['нужен c.ts'] })
          : JSON.stringify({ edit: ['c.ts'], read: [], missing: [] }),
      plan: () =>
        ({
          text: planWith({
            stepFile: 'c.ts',
            operation: { op: 'patch', path: 'c.ts', find: 'const c = 1;', replace: 'const c = 2;' },
          }),
        }) as Reply,
    });

    const result = await buildPlan({
      task: 'правка',
      source: sourceOf([page('a.ts'), page('c.ts')]),
      inventory: '- a.ts\n- c.ts',
      projectDir: dir,
      llm,
      config: config(),
    });

    expect(result.instructions.operations).toHaveLength(1);
    expect(result.diffs[0]?.after).toContain('const c = 2;');
  });
});
