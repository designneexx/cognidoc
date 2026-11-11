import { instructionsSchema, type Instructions, type PlanStep } from '@cognidoc/apply';
import type { RagConfig } from '../config';
import type { CorpusSource } from '../corpus/load';
import type { CorpusPage } from '../corpus/types';
import type { Llm } from '../llm';
import { allocateByNeed } from '../retrieve/budget';
import { diffOf, type FileDiff } from './diff';
import { selectFiles, type FileSelection } from './select';

/**
 * Планировщик правок.
 *
 * Отвечает на два вопроса сразу, и это главное его отличие от прежнего.
 *
 * Первый: что именно поменять — пошагово, с файлом, сущностью, местом и
 * причиной. Это руководство остаётся полезным, даже когда второй вопрос
 * не решён.
 *
 * Второй: полное новое содержимое файлов. Оно нужно, чтобы правку можно было
 * применить, но получается далеко не всегда: исходник обрезан, связь не видна,
 * контекст не влез. Прежде неудача здесь означала пустой ответ — теперь
 * остаётся план.
 *
 * Исходники отбираются как в разговоре: модель по оглавлению выбирает файлы,
 * которые придётся менять, и файлы для чтения. Лексика идёт вторым эшелоном,
 * если модель не ответила.
 */

const SYSTEM = [
  'Ты готовишь правку проекта. Код ты не применяешь — его применит инструмент.',
  '',
  'Отвечай строго объектом JSON:',
  '{"version":1,"summary":"...","steps":[...],"operations":[...]}',
  '',
  'STEPS — пошаговое руководство. Обязательно, даже если операции не выйдут:',
  '{"order":1,"title":"что сделать","file":"относительный/путь","entity":"имя функции",',
  ' "place":"строки 40–55 или «после проверки бюджета»","action":"что именно изменить",',
  '"why":"почему так и что сломается без этого"}',
  '',
  'Правила для steps:',
  '- каждый шаг — одно действие в одном месте. «Добавить проверку и обновить тип»',
  '  — это два шага;',
  '- file — полный путь из оглавления, дословно;',
  '- entity — функция, класс или метод, где вносится правка. Если правка в типе',
  '  или конфиге, назови его;',
  '- place — где внутри сущности. По строкам, если строки видны; словами, если нет;',
  '- action — глагол и предмет: «добавь проверку `if (!raw) return`», а не',
  '  «нужна обработка ошибок»;',
  '- why — что сломается без правки. Если объяснить нечего, оставь пустым,',
  '  но не пиши «для улучшения качества»;',
  '- порядок — сверху вниз: сначала то, без чего остальное не сработает.',
  '',
  'OPERATIONS — полное новое содержимое файлов:',
  '- {"op":"write","path":"путь","content":"ПОЛНОЕ содержимое","reason":"зачем"}',
  '- {"op":"delete","path":"путь","reason":"зачем"}',
  '- {"op":"install","packages":["имя"],"dev":false,"reason":"зачем"}',
  '',
  'Правила, нарушение которых делает инструкцию негодной:',
  '- content — файл целиком, от первой до последней строки. Не фрагмент и не diff.',
  '  Файл будет записан ровно тем, что ты пришлёшь, и обрезанный текст уничтожит',
  '  остаток кода;',
  '- если в конце исходника стоит пометка об обрезке — НЕ переписывай этот файл.',
  '  Шаг в steps всё равно добавь: по нему правку сделает человек;',
  '- если исходника нужного файла не показали — не угадывай. Опиши правку в steps;',
  '- операции могут быть пустыми, steps — нет. Пустой steps при непустом summary',
  '  означает, что ты не нашёл, что менять: так и напиши в summary.',
  '- соблюдай стиль и соглашения, видимые в показанных исходниках.',
].join('\n');

const DESCRIPTION_CAP = 2_000;

/** Файл для модели: описание роли и исходник. Тот же принцип, что в разговоре. */
function renderFile(page: CorpusPage, budget: number): string {
  const raw = page.raw ?? '';
  const description = page.text.slice(0, Math.min(DESCRIPTION_CAP, Math.floor(budget * 0.35)));
  const sourceShare = budget - description.length;
  const source = raw.length <= sourceShare ? raw : `${raw.slice(0, sourceShare)}\n…[обрезано]`;

  return [
    `### ${page.path}`,
    page.summary ? `Назначение: ${page.summary}\n` : '',
    description,
    '',
    'ИСХОДНИК:',
    '```',
    source,
    '```',
  ].join('\n');
}

/** Материал: что менять — целиком, что читать — описанием и началом исходника. */
function renderMaterial(
  source: CorpusSource,
  selection: FileSelection,
  budget: number,
): { text: string; truncated: string[] } {
  const byPath = new Map(source.pages.map((page) => [page.path, page]));
  const edit = selection.edit.map((path) => byPath.get(path)).filter(isPage);
  const read = selection.read.map((path) => byPath.get(path)).filter(isPage);

  // Меняемые файлы получают больший бюджет: без их текста правку не составить.
  const editBudget = Math.floor(budget * 0.78);
  const needs = edit.map((page) => (page.raw ?? page.text).length + DESCRIPTION_CAP);
  const limits = allocateByNeed(needs, editBudget);
  const truncated: string[] = [];

  const parts = edit.map((page, index) => {
    const limit = limits[index] ?? 0;
    const rendered = renderFile(page, limit);

    if (rendered.includes('…[обрезано]')) truncated.push(page.path);

    return rendered;
  });

  const readShare = Math.max(0, budget - editBudget) / Math.max(1, read.length);

  for (const page of read) {
    parts.push(
      `### ${page.path}\nНазначение: ${page.summary}\n\n${(page.raw ?? '').slice(0, Math.floor(readShare))}`,
    );
  }

  return { text: parts.join('\n\n---\n\n'), truncated };
}

function isPage(page: CorpusPage | undefined): page is CorpusPage {
  return page !== undefined;
}

function parseInstructions(raw: string): Instructions {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');

  if (start === -1 || end === -1) throw new Error('модель вернула не JSON');

  const parsed = instructionsSchema.safeParse(JSON.parse(raw.slice(start, end + 1)));

  if (!parsed.success) {
    const where = parsed.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');

    throw new Error(`план не соответствует формату — ${where}`);
  }

  return parsed.data;
}

/**
 * Страховка: без шагов план бесполезен, даже если операции есть.
 *
 * Модель иногда пишет только операции, считая шаги лишними. Но операции —
 * это «файл целиком», по ним не видно, что именно поменялось; шаги — это
 * объяснение. Если их нет, они выводятся из операций: путь и причина уже
 * есть, остаётся назвать это шагом.
 */
function withFallbackSteps(plan: Instructions): Instructions {
  if (plan.steps.length > 0) return plan;

  const steps: PlanStep[] = plan.operations.map((operation, index) => ({
    order: index + 1,
    title:
      operation.op === 'install'
        ? `Установить ${operation.packages.join(', ')}`
        : operation.op === 'delete'
          ? `Удалить файл`
          : `Изменить файл`,
    file: operation.op === 'install' ? 'package.json' : operation.path,
    entity: '',
    place: '',
    action:
      operation.op === 'install'
        ? `Добавить зависимости: ${operation.packages.join(', ')}`
        : operation.op === 'delete'
          ? 'Удалить файл целиком'
          : 'Заменить содержимое файла на предложенное',
    why: operation.reason ?? '',
  }));

  return { ...plan, steps };
}

export type PlanBuildResult = {
  instructions: Instructions;
  /**
   * Изменения по файлам: только правленые участки, как в обзоре merge request.
   *
   * Считаются здесь, потому что здесь есть текущее содержимое файлов.
   * Показывать файл целиком незачем: читатель просил поправить одну функцию,
   * и её правка утонула бы в шестистах строках вокруг.
   */
  diffs: FileDiff[];
  /** Чего не хватило по мнению отбора: пишется в сводку плана. */
  missing: string[];
  truncated: string[];
};

export async function buildPlan(params: {
  task: string;
  source: CorpusSource;
  inventory: string;
  llm: Llm;
  config: RagConfig;
}): Promise<PlanBuildResult> {
  const selection = await selectFiles({
    task: params.task,
    source: params.source,
    llm: params.llm,
    config: params.config,
  });

  const budget = Math.max(
    8_000,
    params.config.contextCharBudget - params.inventory.length - SYSTEM.length,
  );

  const { text, truncated } = renderMaterial(params.source, selection, budget);

  const missing = [...selection.missing];

  if (selection.edit.length === 0) {
    missing.push('по оглавлению не нашлось файла, который нужно менять');
  }

  const raw = await params.llm.complete({
    model: params.config.answerModel,
    json: true,
    messages: [
      { role: 'system', content: SYSTEM },
      {
        role: 'user',
        content: [
          `Задача: ${params.task}`,
          '',
          'ПЕРЕЧЕНЬ ВСЕХ ЧАСТЕЙ ПРОЕКТА:',
          params.inventory,
          '',
          missing.length > 0
            ? `ЧЕГО НЕ НАШЛОСЬ ПРИ ОТБОРЕ:\n${missing.map((item) => `- ${item}`).join('\n')}\n`
            : '',
          'ИСХОДНИКИ:',
          '',
          text,
        ]
          .filter(Boolean)
          .join('\n'),
      },
    ],
  });

  return {
    instructions: withFallbackSteps(parseInstructions(raw)),
    diffs: diffsOf(params.source, withFallbackSteps(parseInstructions(raw))),
    missing,
    truncated,
  };
}

/**
 * Diff по каждой операции записи.
 *
 * Текущий текст берётся из корпуса: он уже прочитан при загрузке, и читать
 * файл с диска второй раз незачем. Если файла в корпусе нет — операция
 * создаёт новый, и он показывается целиком.
 */
function diffsOf(source: CorpusSource, plan: Instructions): FileDiff[] {
  const byPath = new Map(source.pages.map((page) => [page.path, page]));

  return plan.operations.flatMap((operation) => {
    if (operation.op !== 'write') return [];

    const current = byPath.get(operation.path)?.raw ?? '';

    return [diffOf(operation.path, current, operation.content)];
  });
}
