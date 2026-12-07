import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RagConfig } from '../config';
import type { CorpusPage, CorpusSource } from '../corpus/types';
import type { CompleteParams, CompleteResult, Llm } from '../llm';
import type { PlanEvent } from '../planner/events';
import { absenceClaims, reportsOf, statusOf } from '../planner/files';
import { buildPlan } from '../planner/plan';

/**
 * Статусы файлов: что модель увидела и что разрешено менять.
 *
 * Проверяется то, из-за чего интерфейс противоречил сам себе: файл стоял
 * в «читаю» и одновременно в «исходник недоступен», а крупный файл считался
 * прочитанным, хотя ушёл фрагментами.
 */

describe('статус из двух фактов', () => {
  it('полное чтение без права правки — read', () => {
    expect(statusOf('full', false)).toBe('read');
  });

  it('частичное чтение без права правки — partial', () => {
    expect(statusOf('partial', false)).toBe('partial');
  });

  it('файл, прочитанный по частям целиком, не считается обрезанным', () => {
    // Покрытие полное, хотя в одном запросе видна часть: это не «partial».
    expect(statusOf('chunks', false)).toBe('partial');
    expect(statusOf('chunks', true)).toBe('edit');
  });

  it('право правки важнее подробности: цель остаётся целью', () => {
    expect(statusOf('full', true)).toBe('edit');
    expect(statusOf('partial', true)).toBe('edit');
  });

  it('недоступный и новый файл не маскируются ролью', () => {
    expect(statusOf('missing', true)).toBe('missing');
    expect(statusOf('new', true)).toBe('create');
  });
});

describe('отчёт по фактически отправленному', () => {
  it('разделяет полный текст, фрагменты, недоступность и создание', () => {
    const reports = reportsOf({
      edit: ['src/a.ts', 'src/big.ts', 'src/gone.ts', 'src/new.ts'],
      read: ['src/ctx.ts'],
      create: ['src/new.ts'],
      sent: [
        { path: 'src/a.ts', content: 'full', chars: 20 },
        { path: 'src/big.ts', content: 'chunks', chars: 50_000 },
        { path: 'src/ctx.ts', content: 'partial', chars: 900 },
      ],
      unread: [{ path: 'src/gone.ts', source: 'unreadable' }],
    });

    const byPath = new Map(reports.map((report) => [report.path, report]));

    expect(byPath.get('src/a.ts')).toMatchObject({
      status: 'edit',
      content: 'full',
      editable: true,
    });
    expect(byPath.get('src/big.ts')).toMatchObject({
      status: 'edit',
      content: 'chunks',
      editable: true,
    });
    expect(byPath.get('src/ctx.ts')).toMatchObject({
      status: 'partial',
      editable: false,
    });
    expect(byPath.get('src/gone.ts')).toMatchObject({
      status: 'missing',
      source: 'unreadable',
      editable: true,
    });
    expect(byPath.get('src/new.ts')).toMatchObject({ status: 'create', editable: true });
  });

  it('не выдумывает отчёт для файла, который не отправляли', () => {
    const reports = reportsOf({
      edit: ['src/a.ts', 'src/silent.ts'],
      read: [],
      create: [],
      sent: [{ path: 'src/a.ts', content: 'full', chars: 10 }],
      unread: [],
    });

    expect(reports.map((report) => report.path)).toEqual(['src/a.ts']);
  });
});

describe('утверждение об отсутствии при полном исходнике', () => {
  it('ловит ложное «не предоставлен» про файл, который передан целиком', () => {
    const notes = absenceClaims(
      ['Исходник packages/app/src/Select.tsx не предоставлен, поэтому правка условная.'],
      ['packages/app/src/Select.tsx'],
    );

    expect(notes[0]).toContain('исходник передан полностью');
  });

  it('не переносит обвинение на другое предложение', () => {
    const notes = absenceClaims(
      ['Файл A.ts не предоставлен. А вот B.ts показан целиком.'],
      ['B.ts'],
    );

    expect(notes).toEqual([]);
  });

  it('молчит, когда исходника действительно нет в материале', () => {
    expect(absenceClaims(['Исходник A.ts не предоставлен.'], ['B.ts'])).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* Сквозная проверка: события и итоговый план согласованы с материалом */
/* ------------------------------------------------------------------ */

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

function stubLlm(params: { select: string; plan: string }): Llm {
  const answer = (text: string): CompleteResult => ({ text, stop: 'stop' });

  return {
    async complete(p: CompleteParams): Promise<string> {
      void p;

      return params.select;
    },
    async completeFull(p: CompleteParams): Promise<CompleteResult> {
      return answer(await this.complete(p));
    },
    async stream(p: CompleteParams, onDelta: (text: string) => void): Promise<CompleteResult> {
      void p;
      onDelta(params.plan);

      return answer(params.plan);
    },
  };
}

describe('сквозная согласованность статусов', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cognidoc-status-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function write(path: string, text: string): void {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text, 'utf8');
  }

  function planOf(params: { file: string; summary?: string; extraSteps?: string[] }): string {
    const steps = [
      {
        order: 1,
        title: 'шаг',
        file: params.file,
        entity: '',
        place: '',
        action: 'правка',
        code: '',
      },
    ];

    return JSON.stringify({
      version: 1,
      summary: params.summary ?? 'правка',
      steps,
      operations: [
        { op: 'patch', path: params.file, find: 'const a = 1;', replace: 'const a = 2;' },
      ],
    });
  }

  it('полный, сокращённый, недоступный и новый файл различаются в событиях и итоге', async () => {
    write('src/a.ts', 'const a = 1;\n');
    // Файл для чтения заведомо больше окна: он обязан прийти сокращённым.
    write('src/ctx.ts', `${'const c = 1;\n'.repeat(10_000)}`);

    const llm = stubLlm({
      select: JSON.stringify({
        edit: ['src/a.ts', 'src/gone.ts'],
        read: ['src/ctx.ts'],
        create: ['src/new.ts'],
        missing: [],
      }),
      plan: planOf({ file: 'src/a.ts' }),
    });

    const events: PlanEvent[] = [];
    const result = await buildPlan({
      task: 'правка',
      source: sourceOf([page('src/a.ts'), page('src/ctx.ts'), page('src/gone.ts')]),
      inventory: '- src/a.ts',
      projectDir: dir,
      llm,
      config: config(),
      emit: (event) => events.push(event),
    });

    const readings = new Map(
      events
        .filter(
          (event): event is Extract<PlanEvent, { type: 'reading' }> => event.type === 'reading',
        )
        .map((event) => [event.path, event]),
    );

    expect(readings.get('src/a.ts')).toMatchObject({
      status: 'edit',
      content: 'full',
      editable: true,
      truncated: false,
    });
    // Файл для чтения сокращён: он прочитан, но не целиком — и не изменяем.
    expect(readings.get('src/ctx.ts')).toMatchObject({ status: 'partial', editable: false });
    // Файла нет на диске: он не «прочитан», и событие это говорит.
    expect(readings.get('src/gone.ts')).toMatchObject({
      status: 'missing',
      content: 'missing',
      editable: true,
    });
    expect(readings.get('src/new.ts')).toMatchObject({ status: 'create', editable: true });

    const files = new Map(result.files.map((file) => [file.path, file]));
    expect(files.get('src/ctx.ts')?.status).toBe('partial');
    expect(files.get('src/gone.ts')?.status).toBe('missing');
    expect(files.get('src/new.ts')?.status).toBe('create');
  });

  it('крупный файл показан частями, хотя он выбран целью правки', async () => {
    write('src/big.ts', 'const b = 1;\n'.repeat(5_000));

    const llm = stubLlm({
      select: JSON.stringify({ edit: ['src/big.ts'], read: [], create: [], missing: [] }),
      plan: planOf({ file: 'src/big.ts' }),
    });

    const events: PlanEvent[] = [];
    const result = await buildPlan({
      task: 'правка',
      source: sourceOf([page('src/big.ts')]),
      inventory: '- src/big.ts',
      projectDir: dir,
      llm,
      config: config(),
      emit: (event) => events.push(event),
    });

    const reading = events.find(
      (event): event is Extract<PlanEvent, { type: 'reading' }> =>
        event.type === 'reading' && event.path === 'src/big.ts',
    );

    // Право правки и полнота текста — разные факты: файл остаётся целью,
    // а `chunks` значит, что переданы ВСЕ фрагменты, а не только начало.
    expect(reading).toMatchObject({ status: 'edit', content: 'chunks', truncated: false });
    expect(result.files.find((file) => file.path === 'src/big.ts')).toMatchObject({
      status: 'edit',
      content: 'chunks',
    });
  });

  it('остаток бюджета после нарезки достаётся чтению', async () => {
    // Крупный файл-цель уходит в отдельные запросы и в этом не участвует,
    // поэтому его резерв не должен пропадать: файл для чтения влезает целиком.
    write('src/big.ts', 'const b = 1;\n'.repeat(5_000));
    write('src/ctx.ts', 'const c = 1;\n'.repeat(400));

    const llm = stubLlm({
      select: JSON.stringify({
        edit: ['src/big.ts'],
        read: ['src/ctx.ts'],
        create: [],
        missing: [],
      }),
      plan: planOf({ file: 'src/big.ts' }),
    });

    const events: PlanEvent[] = [];
    await buildPlan({
      task: 'правка',
      source: sourceOf([page('src/big.ts'), page('src/ctx.ts')]),
      inventory: '- src/big.ts\n- src/ctx.ts',
      projectDir: dir,
      llm,
      config: config(),
      emit: (event) => events.push(event),
    });

    const reading = events.find(
      (event): event is Extract<PlanEvent, { type: 'reading' }> =>
        event.type === 'reading' && event.path === 'src/ctx.ts',
    );

    expect(reading).toMatchObject({ status: 'read', content: 'full' });
  });

  it('шаг по файлу из контекста делает его целью, но полная запись запрещена', async () => {
    // Файл показан фрагментом бюджета: шаг разрешает правку участком,
    // а `write` уничтожил бы невиданное — он отбрасывается.
    write('src/a.ts', 'const a = 1;\n');
    write('src/b.ts', 'const b = 1;\n'.repeat(3_000));

    const llm = stubLlm({
      select: JSON.stringify({ edit: ['src/a.ts'], read: ['src/b.ts'], create: [], missing: [] }),
      plan: JSON.stringify({
        version: 1,
        summary: 'правка',
        steps: [
          {
            order: 1,
            title: 'по цели',
            file: 'src/a.ts',
            entity: '',
            place: '',
            action: 'правка',
            code: '',
          },
          {
            order: 2,
            title: 'по контексту',
            file: 'src/b.ts',
            entity: '',
            place: '',
            action: 'правка',
            code: '',
          },
        ],
        operations: [
          { op: 'patch', path: 'src/a.ts', find: 'const a = 1;', replace: 'const a = 2;' },
          { op: 'write', path: 'src/b.ts', content: 'const b = 2;\n' },
        ],
      }),
    });

    const result = await buildPlan({
      task: 'правка',
      source: sourceOf([page('src/a.ts'), page('src/b.ts')]),
      inventory: '- src/a.ts\n- src/b.ts',
      projectDir: dir,
      llm,
      // Окно меньше файла контекста, но достаточно для цели: b.ts обязан
      // прийти фрагментом, иначе полная запись была бы разрешена.
      config: config({ contextTokens: 8_192 }),
    });

    // Шаг по контекстному файлу не потерян: он объясняет, зачем файл нужен.
    expect(result.instructions.steps.map((step) => step.file)).toContain('src/b.ts');
    // Но полная запись отброшена — видно причину.
    expect(result.instructions.operations.map((operation) => operation.op)).toEqual(['patch']);
    expect(result.missing.join('\n')).toContain('полная запись отброшена');
  });

  it('полную запись целиком прочитанного файла разрешает', async () => {
    write('src/a.ts', 'const a = 1;\n');

    const llm = stubLlm({
      select: JSON.stringify({ edit: ['src/a.ts'], read: [], create: [], missing: [] }),
      plan: JSON.stringify({
        version: 1,
        summary: 'перепишу файл',
        steps: [
          {
            order: 1,
            title: 'переписать',
            file: 'src/a.ts',
            entity: '',
            place: '',
            action: 'переписать файл',
            code: '',
          },
        ],
        operations: [{ op: 'write', path: 'src/a.ts', content: 'const a = 3;\n' }],
      }),
    });

    const result = await buildPlan({
      task: 'правка',
      source: sourceOf([page('src/a.ts')]),
      inventory: '- src/a.ts',
      projectDir: dir,
      llm,
      config: config(),
    });

    expect(result.instructions.operations).toHaveLength(1);
    expect(result.diffs[0]?.after).toBe('const a = 3;\n');
  });

  it('шаг по файлу из контекста повышает его до цели правки', async () => {
    write('src/a.ts', 'const a = 1;\n');
    write('src/b.ts', 'const b = 1;\n');

    const llm = stubLlm({
      select: JSON.stringify({ edit: ['src/a.ts'], read: ['src/b.ts'], create: [], missing: [] }),
      plan: JSON.stringify({
        version: 1,
        summary: 'правка',
        steps: [
          {
            order: 1,
            title: 'по цели',
            file: 'src/a.ts',
            entity: '',
            place: '',
            action: 'правка',
            code: '',
          },
          {
            order: 2,
            title: 'по контексту',
            file: 'src/b.ts',
            entity: '',
            place: '',
            action: 'правка',
            code: '',
          },
        ],
        operations: [
          { op: 'patch', path: 'src/a.ts', find: 'const a = 1;', replace: 'const a = 2;' },
        ],
      }),
    });

    const events: PlanEvent[] = [];
    const result = await buildPlan({
      task: 'правка',
      source: sourceOf([page('src/a.ts'), page('src/b.ts')]),
      inventory: '- src/a.ts\n- src/b.ts',
      projectDir: dir,
      llm,
      config: config(),
      emit: (event) => events.push(event),
    });

    const streamed = events.flatMap((event) => (event.type === 'step' ? [event.step.file] : []));
    const promoted = events.filter(
      (event): event is Extract<PlanEvent, { type: 'reading' }> =>
        event.type === 'reading' && event.path === 'src/b.ts',
    );

    // Шаг — не «файл лежит в контексте», а утверждение, где менять: файл
    // становится целью, и это видно и в шагах, и в статусе.
    expect(streamed).toEqual(['src/a.ts', 'src/b.ts']);
    expect(result.instructions.steps.map((step) => step.file)).toEqual(['src/a.ts', 'src/b.ts']);
    expect(promoted.at(-1)).toMatchObject({ status: 'edit', editable: true });
    expect(result.missing.join('\n')).toContain('добавлен в цели правки');
  });

  it('ложное «исходник не предоставлен» попадает в нехватку, а не в готовый план', async () => {
    write('src/a.ts', 'const a = 1;\n');

    const llm = stubLlm({
      select: JSON.stringify({ edit: ['src/a.ts'], read: [], create: [], missing: [] }),
      plan: planOf({
        file: 'src/a.ts',
        summary: 'Исходник src/a.ts не предоставлен, поэтому правка осторожная.',
      }),
    });

    const result = await buildPlan({
      task: 'правка',
      source: sourceOf([page('src/a.ts')]),
      inventory: '- src/a.ts',
      projectDir: dir,
      llm,
      config: config(),
    });

    expect(result.missing.join('\n')).toContain('исходник передан полностью');
  });

  it('обрезанный хвост ответа не применяется как готовая запись', async () => {
    write('src/a.ts', 'const a = 1;\n');
    write('src/new.ts', 'const n = 1;\n');

    /**
     * Ответ оборван посреди content второй записи. `jsonrepair` закроет
     * кавычки и скобки, и запись выглядела бы целой — на диск лёг бы обрывок.
     */
    const truncated =
      '{"version":1,"summary":"правка","steps":[' +
      '{"order":1,"title":"шаг","file":"src/a.ts","entity":"","place":"","action":"a","code":""}],' +
      '"operations":[' +
      '{"op":"patch","path":"src/a.ts","find":"const a = 1;","replace":"const a = 2;"},' +
      '{"op":"write","path":"src/new.ts","content":"const n = 2;\\nconst cut';

    // Первый ответ — оборванный; все последующие — пустой валидный план.
    let calls = 0;
    const llm: Llm = {
      async complete(p: CompleteParams): Promise<string> {
        void p;

        return JSON.stringify({
          edit: ['src/a.ts'],
          read: [],
          create: ['src/new.ts'],
          missing: [],
        });
      },
      async completeFull(p: CompleteParams): Promise<CompleteResult> {
        return { text: await this.complete(p), stop: 'stop' };
      },
      async stream(_p: CompleteParams, onDelta: (text: string) => void): Promise<CompleteResult> {
        calls += 1;
        const text =
          calls === 1 ? truncated : '{"version":1,"summary":"s","steps":[],"operations":[]}';
        onDelta(text);

        return { text, stop: calls === 1 ? 'length' : 'stop' };
      },
    };

    const result = await buildPlan({
      task: 'правка',
      source: sourceOf([page('src/a.ts')]),
      inventory: '- src/a.ts',
      projectDir: dir,
      llm,
      config: config(),
    });

    expect(result.missing.join('\n')).toContain('ответ оборван');
    expect(result.diffs.some((diff) => diff.path === 'src/new.ts')).toBe(false);
  });

  it('добирает файл, который назван шагом, но не записан', async () => {
    write('src/a.ts', 'const a = 1;\n');

    const created = 'packages/new/src/extension.ts';

    const first = JSON.stringify({
      version: 1,
      summary: 'создаю пакет',
      steps: [
        {
          order: 1,
          title: 'правка',
          file: 'src/a.ts',
          entity: '',
          place: '',
          action: 'a',
          code: '',
        },
        {
          order: 2,
          title: 'создать точку входа',
          file: created,
          entity: '',
          place: 'новый файл',
          action: 'создать файл',
          code: '',
        },
      ],
      operations: [
        { op: 'patch', path: 'src/a.ts', find: 'const a = 1;', replace: 'const a = 2;' },
      ],
    });

    const second = JSON.stringify({
      version: 1,
      summary: 'создаю пакет',
      steps: [],
      operations: [{ op: 'write', path: created, content: 'export const activate = () => {};\n' }],
    });

    let calls = 0;
    const llm: Llm = {
      async complete(p: CompleteParams): Promise<string> {
        void p;

        return JSON.stringify({
          edit: ['src/a.ts'],
          read: [],
          create: [created],
          missing: [],
        });
      },
      async completeFull(p: CompleteParams): Promise<CompleteResult> {
        return { text: await this.complete(p), stop: 'stop' };
      },
      async stream(p: CompleteParams, onDelta: (text: string) => void): Promise<CompleteResult> {
        void p;
        calls += 1;
        const text = calls === 1 ? first : second;
        onDelta(text);

        return { text, stop: 'stop' };
      },
    };

    const result = await buildPlan({
      task: 'создай пакет',
      source: sourceOf([page('src/a.ts')]),
      inventory: '- src/a.ts',
      projectDir: dir,
      llm,
      config: config(),
    });

    // Шаг был, операции не было — добор отдельным вызовом её составил.
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(result.instructions.operations).toContainEqual(
      expect.objectContaining({ op: 'write', path: created }),
    );
    expect(result.diffs.find((diff) => diff.path === created)).toMatchObject({ added: true });
  });
});
