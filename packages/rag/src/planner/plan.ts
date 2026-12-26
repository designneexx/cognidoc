import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { applyToText, assertNoLinks, resolveInside } from '@cognidoc/apply';
import type { Dropped, Instructions, Operation, PlanStep } from '@cognidoc/apply';
import { estimateContextMessagesTokens, resolveCallBudget } from '@cognidoc/contracts';
import { controlledLlm } from '../chat/control';
import type { RagConfig } from '../config';
import { contextCharsOf } from '../config';
import type { CorpusSource } from '../corpus/load';
import { readSource } from '../corpus/source';
import type { SourceStatus } from '../corpus/types';
import type { Llm } from '../llm';
import { truncate } from '../retrieve/budget';
import { attempt, MIN_PLAN_OUTPUT_TOKENS, stepKey, type Attempt } from './attempt';
import { planningReserve } from './budget';
import { diffsOf, type FileDiff } from './diff';
import type { PlanEmitter } from './events';
import { withFallbackSteps } from './fallback';
import {
  absenceClaims,
  fileReport,
  reportsOf,
  statusOf,
  type FileContent,
  type FileReport,
  type SentFile,
} from './files';
import { demoteWholeWrites, editHistory, repeatedHook } from './merge';
import {
  renderChunkedNote,
  renderFragment,
  renderMaterial,
  type Chunked,
  type Material,
} from './render';
import { resolveNewPath, selectFiles, type FileSelection } from './select';
import { OUTLINE_SYSTEM, PLAN_SYSTEM, REPORT_SYSTEM } from './system';

/**
 * Планировщик правок.
 *
 * Отвечает на два вопроса сразу, и это главное его отличие от прежнего.
 *
 * Первый: что именно поменять — пошагово, с файлом, сущностью, местом и
 * причиной. Это руководство остаётся полезным, даже когда второй вопрос
 * не решён.
 *
 * Второй: операции, по которым правку можно применить. Здесь и была главная
 * поломка: материал отдавался одним запросом, крупный файл в него не влезал,
 * обрезался — и дальше всё зависело от того, заметит ли это модель. Чаще не
 * замечала: присылала полное содержимое по началу файла либо не слала
 * операций вовсе. Человек видел ноль изменений при ненулевом плане.
 *
 * Теперь потолки известны с двух сторон — вход и выход. Файл, который
 * не влезает целиком, режется на фрагменты с перекрытием, и на каждый идёт
 * свой вызов. Обрыв по выходу обнаруживается по `finish_reason` и повторяется
 * по одному файлу, а не молча съедается разбором.
 *
 * Ответ приходит потоком. Собранный целиком план — это десятки секунд тишины,
 * и тишина неотличима от зависания; шаги же идут по одному, и читатель
 * начинает читать раньше, чем модель закончила.
 *
 * Слабая модель добавляет к этому три своих способа ошибиться, и все три
 * проверяются кодом, а не доверием: выдуманный путь в шаге, пустой steps при
 * непустой сводке и оборванный JSON. Ни один из них не должен выглядеть
 * готовым планом.
 */

export type PlanBuildResult = {
  instructions: Instructions;
  /** Редактор может сверить и файлы контекста, которые не будут изменены. */
  sources?: { path: string; sha256: string | null }[];
  /** Markdown-отчёт о плане, исходниках и выполненных проверках. */
  report: string;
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
  /**
   * Состояние каждого файла плана: что модель увидела и что разрешено менять.
   *
   * Интерфейс показывает по нему «Как получен ответ», и без этого списка
   * приходилось угадывать: файл в строке «читаю» мог быть передан частями,
   * а мог не прочитаться вовсе.
   */
  files: FileReport[];
};

export type PlanParams = {
  /** Известные пути соседей. Ограничение относится только к созданию. */
  foreignPaths?: string[];
  mode?: 'instructions' | 'outline';
  context?: string;
  signal?: AbortSignal;
  task: string;
  source: CorpusSource;
  inventory: string;
  /**
   * Корень проекта: по нему читается текущий текст файлов для diff.
   *
   * Из корпуса его брать нельзя — там исходник обрезан на 40 тысячах знаков
   * и помечен как обрезанный, и сравнение показало бы удаление всего хвоста.
   */
  projectDir: string;
  llm: Llm;
  config: RagConfig;
  /** Куда отдавать ход работы. Без него план считается молча. */
  emit?: PlanEmitter;
};

/** Оценка размера кода и полей JSON в ответе Планировщика. */
const OUTPUT_CHARS_PER_TOKEN = 2.2;

function stageLimit(config: RagConfig): number {
  return Math.min(
    Math.floor(config.outputCharBudget / OUTPUT_CHARS_PER_TOKEN),
    config.planMaxOutputTokens ?? 16_384,
  );
}

function materialWindow(config: RagConfig): number {
  const reserve = planningReserve(config, config.answerModel, stageLimit(config));
  return contextCharsOf(config, config.answerModel, reserve);
}

function budgetOf(params: PlanParams): number {
  // Через предел окна модели: настроенный бюджет может быть больше окна,
  // и планировщик отправлял материал, который провайдер отвергал целиком.
  // Нижнего порога в 8 000 нет: на маленьком окне он сам нарушал предел.
  // Сначала резервируем место под ответ планировщика. Иначе окно 32K
  // полностью занимал бы исходник, и JSON-плану не оставалось бы места.
  const available =
    materialWindow(params.config) -
    params.inventory.length -
    (params.mode === 'outline' ? OUTLINE_SYSTEM : PLAN_SYSTEM).length -
    params.task.length -
    (params.context?.length ?? 0);
  // Половина остаётся фрагменту и пояснениям повторного запроса: общий материал
  // сопровождает каждый фрагмент крупного файла и не должен занимать окно целиком.
  return Math.max(0, Math.floor((available - 4000) / 2));
}

/**
 * Одна часть может потребовать замены всего показанного кода. При небольшом
 * выходе отправляем меньшие части, даже если исходник помещается на входе.
 * Оценка дополняет ограничения по входу и числу частей в renderMaterial.
 */
function editSourceLimit(config: RagConfig): number {
  const output = planningReserve(config, config.answerModel, stageLimit(config));
  return output === undefined
    ? Number.POSITIVE_INFINITY
    : Math.floor(Math.max(output, MIN_PLAN_OUTPUT_TOKENS) * OUTPUT_CHARS_PER_TOKEN);
}

/**
 * Потолок выхода в токенах, согласованный с окном.
 *
 * Ответ не может занимать больше, чем осталось в окне после запроса:
 * провайдер отвергает вызов целиком, если `max_tokens` вместе с материалом
 * не влезает. Прежде потолок считался только из `outputCharBudget`, и после
 * ограничения контекста (окно 32k, материал ~24k токенов) запрос стал
 * заведомо невозможным — 11 800 токенов ответа поверх 24 000 входа.
 *
 * Нижний порог в 700 токенов убран: на маленьком окне он сам выводил вызов
 * за предел. Ноль означает «ответу места не осталось» — вызывающий получит
 * честный отказ до отправки, а не обрезку на середине JSON.
 */
export function maxTokensOf(config: RagConfig, content: string, system = PLAN_SYSTEM): number {
  const maxTokens = stageLimit(config);
  if (maxTokens < MIN_PLAN_OUTPUT_TOKENS) return 0;
  const decision = resolveCallBudget(config, {
    model: config.answerModel,
    maxTokens,
    inputTokens: estimateContextMessagesTokens([{ content: system }, { content }]),
    minOutputTokens: MIN_PLAN_OUTPUT_TOKENS,
  });
  return decision.feasible ? decision.maxTokens : 0;
}

async function chooseFiles(params: PlanParams): Promise<FileSelection> {
  params.emit?.({ type: 'stage', stage: 'select', note: 'Выбираю файлы, которые придётся менять' });

  let selection = await selectFiles({
    signal: params.signal,
    context: params.context,
    task: params.task,
    source: params.source,
    llm: params.llm,
    config: params.config,
  });

  const edit = new Set(selection.edit);
  const read = new Set(selection.read);
  const create = new Set(selection.create);

  // Каждый повтор ограничен, даже если модель каждый раз придумывает новые пути.
  for (let i = 0; selection.missing.length > 0 && i < 2; i++) {
    const next = await selectFiles({
      signal: params.signal,
      context: params.context,
      task: `${params.task}\n\nПредыдущий отбор не нашёл:\n${selection.missing
        .map((item) => `- ${item}`)
        .join('\n')}\nВыбери дополнительные файлы, содержащие необходимые данные.`,
      source: params.source,
      llm: params.llm,
      config: params.config,
    });

    let added = false;
    for (const path of next.edit) {
      if (!edit.has(path)) {
        edit.add(path);
        added = true;
      }
    }
    for (const path of next.read) {
      if (!read.has(path)) {
        read.add(path);
        added = true;
      }
    }
    for (const path of next.create) {
      if (!create.has(path)) {
        create.add(path);
        added = true;
      }
    }

    selection = {
      edit: [...edit],
      create: [...create],
      read: [...read].filter((path) => !edit.has(path)),
      missing: next.missing,
    };
    if (selection.missing.length === 0 || !added) break;
  }

  if (params.foreignPaths?.length) {
    const remote = new Set(params.foreignPaths.map(normalisePath));
    selection.create = selection.create.filter((path) => !remote.has(normalisePath(path)));
  }
  params.emit?.({
    type: 'selection',
    edit: selection.edit,
    create: selection.create,
    read: selection.read,
    missing: selection.missing,
  });

  return selection;
}

/** Что показать в сводке, если модель не дала ничего осмысленного. */
function fallbackSummary(missing: string[]): string {
  return missing.length > 0
    ? `Правку не удалось спланировать: ${missing.join('; ')}.`
    : 'Правку не удалось спланировать: модель не назвала, что менять.';
}

// function fallbackReport(
//   instructions: Instructions,
//   diffs: FileDiff[],
//   missing: string[],
//   files: FileReport[],
// ): string {
//   const paths = [...new Set(diffs.map((diff) => diff.path))];
//   const steps = instructions.steps.map(
//     (step) => `- ${step.file} — ${step.entity || step.title}: ${step.action}`,
//   );

//   return [
//     '# Отчёт о работе Планировщика правок',
//     '',
//     '## Итог',
//     instructions.summary,
//     '',
//     '## Изменения и доступный сценарий',
//     'Сформирован план предлагаемых изменений. Планировщик не применяет его к проекту.',
//     ...(steps.length > 0 ? steps : ['Пошаговые изменения не сформированы.']),
//     '',
//     '## Изменённые файлы по diff',
//     ...(paths.length > 0 ? paths.map((path) => `- ${path}`) : ['Diff по файлам отсутствует.']),
//     '',
//     '## Состояние исходников и ограничения',
//     ...(files.length > 0
//       ? files.map((file) => `- ${file.path}: ${file.status}, содержимое — ${file.content}.`)
//       : ['Сведения о прочитанных исходниках не переданы.']),
//     ...(missing.length > 0 ? ['', 'Нехватка или ограничения:', ...missing.map((item) => `- ${item}`)] : []),
//     '',
//     '## Проверка',
//     'Планировщик проверяет допустимость операций и соответствие patch текущему тексту файла. Выполнение тестов и автоматическое применение плана при составлении отчёта не выполнялись.',
//   ].join('\n');
// }

/** Запрос: задача, перечень проекта, цели правки, нехватка и материал. */
function requestText(
  params: PlanParams,
  missing: string[],
  material: string,
  scope: PlanScope,
): string {
  /**
   * Цели правки называются явно, а не выводятся моделью из оглавления.
   *
   * Оглавление — это весь проект, и слабая модель принимает за цель любой
   * файл с похожим назначением. Список целей — единственное, что можно менять;
   * операции над остальными отклоняются кодом, и лучше, чтобы модель об этом
   * знала заранее, а не узнавала из отказа.
   */
  const targets = [...scope.allowed]
    .sort()
    .map((path) => `- ${path}`)
    .join('\n');

  return [
    `Задача: ${params.task}`,
    params.context,
    '',
    'ПЕРЕЧЕНЬ ВСЕХ ЧАСТЕЙ ПРОЕКТА:',
    params.inventory,
    '',
    targets.length > 0
      ? `ЦЕЛИ ПРАВКИ — менять можно только эти файлы (остальные только читать):\n${targets}\n`
      : 'ЦЕЛИ ПРАВКИ: не определены. Изменять файлы нельзя — назови в summary, чего не хватает.\n',
    missing.length > 0
      ? `ЧЕГО НЕ НАШЛОСЬ ПРИ ОТБОРЕ:\n${missing.map((item) => `- ${item}`).join('\n')}\n`
      : '',
    'ИСХОДНИКИ:',
    '',
    material,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Материал в один текст: исходники, блоки новых файлов, окружение.
 *
 * Новые файлы идут рядом с исходниками, а не в конце: модель читает материал
 * сверху вниз и решает, что менять, по первым же блокам. Блоки маленькие,
 * бюджета почти не занимают.
 */
function materialText(material: Material): string {
  return [
    ...material.files.map((file) => file.text),
    ...material.creates,
    ...material.chunked.map((chunk) => renderChunkedNote(chunk)),
    ...material.context,
  ].join('\n\n---\n\n');
}

/**
 * Повторный отбор дополняет материал, а не заменяет его.
 *
 * Прежде повтор уходил модели один: исходники целей правки в нём отсутствовали,
 * и модель честно отвечала «показаны только файлы для чтения». План строился
 * по обрывку, операции по остальным файлам пропадали. Теперь к исходному
 * материалу добавляется найденное, а дубли схлопываются: файл, показанный
 * целиком, не становится снова частичным из-за повтора.
 */
function mergeMaterial(base: Material, extra: Material): Material {
  const rank = { full: 0, chunks: 1, partial: 2 } as const;
  const sent = new Map<string, SentFile>();

  for (const item of [...base.sent, ...extra.sent]) {
    const previous = sent.get(item.path);

    if (!previous || rank[item.content] < rank[previous.content]) sent.set(item.path, item);
  }

  const chunked = new Map<string, Chunked>();
  for (const chunk of [...base.chunked, ...extra.chunked]) chunked.set(chunk.path, chunk);

  const files = new Map(base.files.map((file) => [file.path, file]));
  for (const file of extra.files) files.set(file.path, file);

  return {
    files: [...files.values()],
    context: [...base.context, ...extra.context],
    chunked: [...chunked.values()],
    creates: [...new Set([...base.creates, ...extra.creates])],
    sent: [...sent.values()],
    missing: [...base.missing, ...extra.missing],
  };
}

/**
 * Путь в том же виде, в каком он записан в корпусе.
 *
 * Модель пишет `./src/x.ts`, `src\\x.ts` или `/src/x.ts` — всё это один файл,
 * а сравнение по строке считало бы их разными. Нормализация нужна до сверки,
 * иначе настоящий шаг отбрасывался бы как выдуманный.
 */
function normalisePath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '');
}

/** Пути, которые действительно есть в проекте: по ним сверяются шаги. */
function knownPaths(source: CorpusSource, creates: string[] = []): Set<string> {
  return new Set([
    ...source.pages.map((page) => normalisePath(page.path)),
    ...creates.map((path) => normalisePath(path)),
  ]);
}

/**
 * Шаг, приведённый к целям правки.
 *
 * Схема требует непустой `file` — но строкой может быть что угодно, включая
 * `src/components/Header.tsx`, которого в проекте нет. Такой шаг выглядит
 * готовым и уводит читателя править несуществующий файл; хуже того, он
 * расходится с операциями, где путь настоящий.
 *
 * Шаг проверяется по тому же правилу, что операция: файл должен быть целью
 * правки. Шаг «измени rag/llm.ts» в задаче про фронтенд — тот же промах, что
 * и операция над ним, только руками; показывать его как часть плана нельзя.
 */
function realStep(
  step: PlanStep,
  scope: PlanScope,
): { step?: PlanStep; problem?: string; promoted?: string } {
  const file = normalisePath(step.file);

  if (file.length === 0) {
    return { problem: `шаг «${step.title}» не назвал файл` };
  }

  if (scope.allowed.has(file)) return { step: { ...step, file } };
  // В outline нет write, из которого обычно узнаём имя нового файла.
  // Для нового шага остаётся тем же ограничение на соседние каталоги.
  if (scope.outline && !scope.known.has(file) && !scope.foreign.has(file)) {
    const candidate = resolveNewPath(step.file);
    if (
      'path' in candidate &&
      candidate.path === file &&
      [...scope.anchors].some(
        (anchor) =>
          anchor.includes('/') && file.startsWith(anchor.slice(0, anchor.lastIndexOf('/') + 1)),
      )
    ) {
      scope.known.add(file);
      scope.allowed.add(file);
      scope.content.set(file, 'new');
      scope.promote?.(file);
      return { step: { ...step, file } };
    }
  }

  /**
   * Файл был выбран для чтения, но шаг называет его местом правки.
   *
   * Это не «файл просто лежит в контексте»: шаг — утверждение, что менять
   * нужно здесь. Такой файл становится целью, но проверка полной записи
   * остаётся: `write` по частично показанному файлу по-прежнему отклонится.
   * Иначе план навсегда оставался бы контекстом без операций — ровно то,
   * что случилось с `rag` в задаче про тултип.
   */
  if (scope.read.has(file)) {
    scope.allowed.add(file);
    scope.anchors.add(file);
    scope.read.delete(file);
    scope.promote?.(file);

    return {
      step: { ...step, file },
      promoted: `${file}: назван шагом и был в контексте — добавлен в цели правки`,
    };
  }

  if (scope.known.has(file)) {
    return { problem: `шаг «${step.title}» правит файл вне целей правки: ${file}` };
  }

  return {
    problem: `шаг «${step.title}» указывает на путь, которого нет в проекте: ${step.file}`,
  };
}

/**
 * Операции, приведённые к целям правки.
 *
 * Разрешение менять файл даёт отбор, а не факт его существования. Прежде
 * проверка смотрела только в корпус: любой его файл проходил, и модель,
 * получившая файл для чтения, могла его перезаписать. Особенно опасна была
 * `write` — она затирает файл целиком. Теперь право на операцию даёт только
 * `scope.allowed`: выбранные цели и создаваемые файлы.
 *
 * Отказ всегда объясняет, что не так, и различает два случая: файл показан
 * для чтения или вовсе не выбирался. По этой причине решается, просить ли
 * отбор заново, — молчаливое «отброшено» тут бесполезно.
 *
 * Куда путь ведёт, решает `resolveInside`: он же проверяет абсолютные пути,
 * `..` и служебные каталоги при применении. Двух правил здесь быть не должно.
 */
function realOperations(
  operations: Operation[],
  scope: PlanScope,
): { operations: Operation[]; problems: string[] } {
  const problems: string[] = [];
  const kept: Operation[] = [];

  for (const operation of operations) {
    if (operation.op === 'install') {
      kept.push(operation);
      continue;
    }

    try {
      resolveInside(scope.projectDir, operation.path);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      problems.push(`операция ${operation.op} отброшена: ${reason}`);
      continue;
    }

    const file = normalisePath(operation.path);

    if (scope.allowed.has(file)) {
      /**
       * Полная запись требует полного текста.
       *
       * Файл, показанный частями или обрезанный бюджетом, модель видела не
       * целиком: `write` стёр бы невиданное. Правка участком остаётся —
       * она опирается на видимый фрагмент, и это достаточное основание.
       */
      if (operation.op === 'write') {
        const seen = scope.content.get(file);

        if (seen !== 'full' && seen !== 'new') {
          problems.push(
            seen === 'missing'
              ? `${file}: исходник недоступен — полная запись отброшена, нужна правка участком`
              : `${file}: исходник передан не целиком — полная запись отброшена, нужна правка участком`,
          );
          continue;
        }
      }

      kept.push({ ...operation, path: file });
      continue;
    }

    if (scope.read.has(file)) {
      problems.push(`${file}: файл выбран только для чтения — операция ${operation.op} отброшена`);
      continue;
    }

    if (scope.known.has(file)) {
      problems.push(`${file}: файл не входит в цели правки — операция ${operation.op} отброшена`);
      continue;
    }

    problems.push(
      operation.op === 'write'
        ? `write для невыбранного файла ${operation.path} отброшен: пути нет среди целей правки`
        : `${operation.op} для несуществующего файла ${operation.path} отброшен`,
    );
  }

  return { operations: kept, problems };
}

/**
 * Что плану разрешено менять.
 *
 * `known` — файлы, которые существуют в проекте: по ним сверяются шаги.
 * `allowed` — цели правки: только они дают право на операцию. Разделение
 * и есть суть: файл, показанный для чтения, существует, но менять его нельзя.
 * `anchors` — каталоги, рядом с которыми план может создавать новые файлы.
 */
type PlanScope = {
  foreign: Set<string>;
  outline: boolean;
  known: Set<string>;
  allowed: Set<string>;
  read: Set<string>;
  /**
   * Что модель реально увидела по каждому файлу.
   *
   * Нужно для права на полную запись: `write` требует полного текста. Передан
   * частями — запись уничтожила бы невиданное, и разрешена только правка
   * участком. Это не про то, можно ли трогать файл вообще, а про то, каким
   * способом: `allowed` уже ответил на первый вопрос.
   */
  content: Map<string, FileContent>;
  projectDir: string;
  anchors: Set<string>;
  /**
   * Файл стал целью правки по ходу плана.
   *
   * Отчёт и интерфейс обязаны узнать об этом сразу: иначе файл окажется
   * в шагах как место правки и в «Читаю» как контекст — то самое противоречие,
   * ради которого статусы и вводились.
   */
  promote?: (path: string) => void;
};

/**
 * Накопленный план по всем вызовам.
 *
 * Шаги показываются по мере написания, но один и тот же шаг может прийти
 * дважды — например, при повторном вызове после обрыва. Здесь он проходит
 * ровно один раз: читатель не должен видеть дубль, и итог тоже.
 */
type Draft = {
  shown: Set<string>;
  summary: string;
  steps: PlanStep[];
  operations: Operation[];
  /** Файлы, у которых оборванный ответ не восстановил отброшенную операцию. */
  incompleteFiles: Set<string>;
  /** Фрагменты, по которым не получен полный разбираемый ответ. */
  incompleteFragments: Set<string>;
  dropped: Dropped[];
  notes: string[];
  /** Ответы модели, которые не разобрались: их сохраняем при отказе. */
  raws: string[];
};

function createDraft(): Draft {
  return {
    shown: new Set(),
    summary: '',
    steps: [],
    operations: [],
    incompleteFiles: new Set(),
    incompleteFragments: new Set(),
    dropped: [],
    notes: [],
    raws: [],
  };
}

async function findAdditionalFiles(
  params: PlanParams,
  draft: Draft,
  previous: FileSelection,
): Promise<FileSelection> {
  const report = [
    draft.summary,
    ...draft.steps.flatMap((step) => [step.file, step.entity, step.action, step.why, step.code]),
    /**
     * Отказы проверки тоже повод переспросить: «файл не входит в цели правки»
     * значит, что отбор пропустил файл, который плану действительно нужен.
     * Это законный повод выбрать его повторно — по тем же правилам, что и
     * в первый раз, а не разрешение править что угодно.
     */
    ...draft.notes,
  ].join('\n');

  if (
    !/(не хват|не найден|не наш[её]л|не предостав|не показ|нет исходник|missing|not provided|не входит в цели правки|только для чтения)/i.test(
      report,
    )
  ) {
    return { edit: [], create: [], read: [], missing: [] };
  }

  const next = await selectFiles({
    signal: params.signal,
    context: params.context,
    task: `${params.task}\n\nПервый план сообщает о нехватке исходников. Найди по оглавлению дополнительные файлы, которые разрешают эту нехватку. Сообщение модели:\n${report}`,
    source: params.source,
    llm: params.llm,
    config: params.config,
  });
  const known = new Set([...previous.edit, ...previous.read]);
  const edit = next.edit.filter((path) => !known.has(path));
  const read = next.read.filter((path) => !known.has(path) && !edit.includes(path));

  // Новые файлы не закрывают нехватку исходников: их читать нечего.
  return { edit, create: [], read, missing: next.missing };
}

/**
 * Новые файлы, которые план создаёт сам.
 *
 * Отбор идёт до плана и имён новых файлов знать не может: задача говорит
 * «создай новый компонент», а имя придумывает уже автор плана. Требовать,
 * чтобы отбор угадал это имя заранее, значит никогда не дать создать файл —
 * ровно это и случилось на задаче про `<select>`.
 *
 * Поэтому цель принимается из `write`, но только если она безопасна
 * (`resolveInside`) и лежит в каталоге уже выбранного файла. Второе условие
 * и есть защита от посторонних целей: `write` в чужой пакет или в корень
 * проекта по-прежнему отбрасывается, а новый компонент рядом с правимым
 * файлом — законная часть той же правки.
 */
function plannedCreates(operations: Operation[], scope: PlanScope): string[] {
  const dirs = [...scope.anchors]
    .map((path) => path.slice(0, path.lastIndexOf('/') + 1))
    .filter((dir) => dir.length > 0);
  const found: string[] = [];

  for (const operation of operations) {
    if (operation.op !== 'write') continue;

    const file = normalisePath(operation.path);
    // Существующий файл не «создаётся»: право на него даёт только отбор.
    if (scope.known.has(file) || scope.foreign.has(file)) continue;

    try {
      resolveInside(scope.projectDir, operation.path);
    } catch {
      continue;
    }

    if (!dirs.some((dir) => file.startsWith(dir))) continue;

    found.push(file);
  }

  return found;
}

/**
 * Принять ответ модели: сверить с целями, отбросить дубли, запомнить причины.
 *
 * Проверка здесь, а не в разборе: `parseInstructionsLenient` не знает, какие
 * файлы существуют, и не должен — его дело форма ответа. Знание проекта есть
 * только здесь.
 */
function absorb(draft: Draft, result: Attempt, scope: PlanScope, notes: string[] = []): void {
  /**
   * Хвост оборванного ответа не принимается.
   *
   * `jsonrepair` закрывает структуру, и последняя операция разбирается —
   * но её `content` может быть обрывком файла. Именно так запись на 11-й
   * строке попала на диск. Отбрасываем последнюю операцию и просим файл
   * заново отдельным вызовом; всё, что было до неё, полноценно.
   */
  const cut = isTruncated(result);
  const rawOps = result.instructions.operations;
  if (cut && rawOps.length > 0) {
    const tail = rawOps[rawOps.length - 1]!;
    if (tail.op !== 'install') draft.incompleteFiles.add(normalisePath(tail.path));
  }
  const { operations, notes: cutNotes } =
    cut && !scope.outline
      ? dropCutTail(rawOps)
      : { operations: rawOps, notes: cut ? ['Ответ с шагами плана оборван по длине.'] : [] };

  /**
   * Создаваемые файлы регистрируются до шагов: шаг и операция одной правки
   * приходят вместе, и шаг нового файла не должен отбрасываться только
   * потому, что операция разобрана ниже.
   */
  for (const path of plannedCreates(operations, scope)) {
    scope.known.add(path);
    scope.allowed.add(path);
    // Новый файл модель создаёт сама: полный текст ей известен по построению.
    scope.content.set(path, 'new');
  }

  for (const step of result.instructions.steps) {
    const checked = realStep(step, scope);

    if (!checked.step) {
      if (checked.problem) draft.notes.push(checked.problem);
      continue;
    }

    if (checked.promoted && !draft.notes.includes(checked.promoted)) {
      draft.notes.push(checked.promoted);
    }

    const item = scope.outline ? { ...checked.step, code: '' } : checked.step;
    const duplicate = draft.steps.some((existing) => stepKey(existing) === stepKey(item));

    if (!duplicate) draft.steps.push(item);
  }

  const checkedOps = realOperations(operations, scope);

  for (const operation of checkedOps.operations) {
    const duplicate = draft.operations.find((existing) => {
      if (existing.op === 'install' && operation.op === 'install') {
        return existing.packages.join(',') === operation.packages.join(',');
      }
      if (existing.op === 'install' || operation.op === 'install') return false;
      if (existing.path !== operation.path) return false;
      if (existing.op === 'patch' && operation.op === 'patch') {
        return existing.find === operation.find;
      }

      return existing.op === operation.op;
    });

    if (!duplicate) draft.operations.push(operation);
    else if (
      (duplicate.op === 'patch' &&
        operation.op === 'patch' &&
        duplicate.replace !== operation.replace) ||
      (duplicate.op === 'write' &&
        operation.op === 'write' &&
        duplicate.content !== operation.content)
    ) {
      draft.notes.push(
        `${operation.path}: конфликт версий правки. Проверьте вручную, оставлено первое предложение.`,
      );
    }
    // Предыдущая операция по тому же файлу не подтверждает обрезанный хвост.
    // Снимаем отметку только когда полный ответ добавил новую операцию.
    if (!cut && !duplicate && operation.op !== 'install') {
      draft.incompleteFiles.delete(normalisePath(operation.path));
    }
  }

  draft.notes.push(...checkedOps.problems, ...cutNotes);
  draft.dropped.push(...result.dropped);
  draft.notes.push(...notes);

  /**
   * Сбой разбора — тоже след, и без него «операций нет» читается как
   * «модель ничего не предложила». Причина приходит из `attempt`: там
   * известно, был ответ пустым, оборванным или закрытым, но повреждённым.
   */
  if (result.parseProblem) draft.notes.push(`ответ не разобран: ${result.parseProblem}`);
}

/**
 * Сколько раз переспрашивать из-за непригодного ответа.
 *
 * Больше двух — расход без шанса на другой ответ: слабая модель повторяет ту же
 * поломку, а сильная чинится с первого раза. Обрыв по длине сюда не входит:
 * его лечит повтор по файлам, где материала меньше.
 */
const MAX_PARSE_RETRIES = 2;

/** Насколько ответ пригоден: по этому выбирается лучший из попыток. */
function scoreOf(result: Attempt): number {
  return result.instructions.steps.length * 2 + result.instructions.operations.length;
}

/**
 * Стоит ли переспрашивать.
 *
 * Сломанный JSON — два раза: модель могла ошибиться в пунктуации, и повтор
 * с указанием на конкретную ошибку её исправляет. Ошибки формы без единой
 * операции — один раз: причина называется точными полями, и второго захода
 * обычно хватает. Пустой, но валидный ответ сюда не входит: его добивает
 * `repairEmptyPlan`, где причина конкретнее — с перечнем нехватки.
 */
function worthRetry(result: Attempt, used: number): boolean {
  /**
   * Обрыв по потолку — тоже повод, но ответ просят короче.
   *
   * Прежде такой ответ не переспрашивался: считалось, что длину лечит
   * повтор по файлам. Но если модель упёрлась в предел вывода на общем
   * шаге, повтора не было вовсе, и план терял операции целиком.
   */
  if (result.stop === 'length') return used < 1;
  if (result.parseIssue) return used < MAX_PARSE_RETRIES;

  return result.dropped.length > 0 && result.instructions.operations.length === 0 && used < 1;
}

/** Что именно не так: формулировка уходит в запрос на исправление. */
function repairReason(result: Attempt): string {
  if (result.parseIssue) {
    return [
      `ответ не разобран: ${result.parseIssue.detail}`,
      result.parseIssue.excerpt ? `Начало ответа: ${result.parseIssue.excerpt}` : '',
    ]
      .filter(Boolean)
      .join('. ');
  }

  const reasons = result.dropped
    .slice(0, 5)
    .map((item) => `${item.where}: ${item.reason}`)
    .join('; ');

  return `часть ответа отброшена проверкой формы: ${reasons}`;
}

/**
 * Повтор с причиной, а не тот же запрос.
 *
 * Без указания на конкретную поломку модель повторяет её: она не знает, что
 * `"title:` — это ошибка. Пример правильной записи ключа назван дословно;
 * просьба «верни весь объект» важна, потому что дописать хвост модель не может.
 */
function repairPrompt(content: string, reason: string, compact = false): string {
  /**
   * Ответ, оборванный по длине, нельзя просить «целиком»: он снова не влезет.
   * Просим только операции — их объём в разы меньше, чем steps с кодом,
   * а шаги восстановит `withFallbackSteps`.
   */
  if (compact) {
    return [
      content,
      '',
      'ПРЕДЫДУЩИЙ ОТВЕТ ОБОРВАН ПО ДЛИНЕ.',
      'Верни КОРОТКО, только объект с полем operations, без steps и пояснений:',
      '{"operations":[{"op":"patch","path":"…","find":"1–3 строки дословно","replace":"…"}]}',
      'Не больше одного patch на файл; find — короткий уникальный участок.',
    ].join('\n');
  }

  return [
    content,
    '',
    'ПРЕДЫДУЩИЙ ОТВЕТ НЕ ПРИНЯТ.',
    reason,
    '',
    'Верни ВЕСЬ объект заново, одним JSON, без markdown и пояснений.',
    'Кавычки у ключей обязательны с двух сторон: "title": "…", а не "title: …".',
    'Строки в значениях не обрывай: незакрытая кавычка делает объект нечитаемым.',
  ].join('\n');
}

/** Ответ не поместился: повтор просим короче, а не тем же объёмом. */
function isTruncated(result: Attempt): boolean {
  return (
    result.truncated === true || result.stop === 'length' || result.parseIssue?.kind === 'truncated'
  );
}

/**
 * Отбросить хвост оборванного ответа.
 *
 * Починка JSON закрывает структуру, поэтому последняя операция выглядит
 * целой, хотя её содержимое может быть обрезано на середине строки. Раньше
 * это приводило к записи файла из 11 строк. Первые операции ответа полны:
 * обрыв всегда в конце.
 */
function dropCutTail(operations: Operation[]): {
  operations: Operation[];
  notes: string[];
} {
  if (operations.length === 0) {
    return { operations, notes: ['ответ оборван по длине — операции не приняты'] };
  }

  const last = operations[operations.length - 1]!;
  const where = last.op === 'install' ? last.packages.join(', ') : last.path;

  return {
    operations: operations.slice(0, -1),
    notes: [`${where}: ответ оборван — последняя операция отброшена, файл будет запрошен заново`],
  };
}

/**
 * Один вызов модели: шаги и сводка уходят в поток, ответ возвращается.
 *
 * Общая точка для всех запросов — и для сводного, и для повторов по файлам,
 * и для фрагментов. Разные обёртки над одним и тем же разбором разошлись бы
 * на первом же краевом случае.
 *
 * Непригодный ответ переспрашивается здесь же и ограниченно: лучший из
 * полученных результатов возвращается наружу, даже если повтор вышел хуже —
 * показанные шаги уже не отменить, и терять их нельзя.
 */
async function callPlan(
  params: PlanParams,
  draft: Draft,
  content: string,
  scope: PlanScope,
): Promise<Attempt> {
  const system = params.mode === 'outline' ? OUTLINE_SYSTEM : PLAN_SYSTEM;
  const historyLimit = Math.min(2600, Math.floor(budgetOf(params) / 5));
  const history =
    params.mode === 'outline' && draft.steps.length
      ? truncate(
          'Уже предложенные шаги. Не повторяй их:\n' +
            draft.steps
              .slice(-8)
              .map((step) => `${step.file} ${step.entity}: ${step.action}`)
              .join('\n'),
          historyLimit,
        )
      : editHistory(draft.operations, historyLimit);
  if (history && maxTokensOf(params.config, content + '\n\n' + history, system) >= 1024) {
    content += '\n\n' + history;
  }

  const run = (text: string): Promise<Attempt> =>
    attempt({
      llm: params.llm,
      model: params.config.answerModel,
      system,
      content: text,
      stepsOnly: scope.outline,
      maxTokens: maxTokensOf(params.config, text, system),
      onStep: (step) => {
        /**
         * Сверка до показа, а не после.
         *
         * Поток отдаёт шаги раньше, чем приходит итог; если показать шаг
         * с выдуманным путём и отбросить его в конце, читатель увидит, как
         * план меняется задним числом. Поэтому на экран попадает только то,
         * что потом окажется в `done`.
         */
        const checked = realStep(step, scope);
        if (!checked.step) return;

        if (checked.promoted && !draft.notes.includes(checked.promoted)) {
          draft.notes.push(checked.promoted);
        }

        const key = stepKey(scope.outline ? { ...checked.step, code: '' } : checked.step);
        if (draft.shown.has(key)) return;

        draft.shown.add(key);
        params.emit?.({
          type: 'step',
          step: {
            ...checked.step,
            order: draft.shown.size,
            ...(scope.outline ? { code: '' } : {}),
          },
        });
      },
      onSummary: (text2) => {
        if (draft.summary) return;

        draft.summary = text2;
        params.emit?.({ type: 'summary', text: text2 });
      },
    });

  let result = await run(content);
  let used = 0;

  while (worthRetry(result, used)) {
    used += 1;
    params.emit?.({
      type: 'stage',
      stage: 'write',
      note: `Ответ не разобрался — прошу заново (${used} из ${MAX_PARSE_RETRIES})`,
    });

    const again = await run(
      repairPrompt(content, repairReason(result), params.mode !== 'outline' && isTruncated(result)),
    );

    /**
     * Повтор мог оказаться хуже: тогда остаётся первая попытка. Но разобранный
     * повтор предпочтительнее сломанного оригинала всегда — иначе «короткий»
     * ответ с операциями проигрывал по счёту оборванному ответу с шагами,
     * и операции терялись снова.
     */
    /**
     * Компактный повтор намеренно содержит только операции. Нельзя сравнивать
     * его с исходным ответом по счёту: длинный ответ часто имеет больше шагов,
     * но последняя операция в нём как раз оборвана. Сохраняем проверенные шаги
     * и предыдущие операции, заменяем затронутый файл полной операцией и
     * снимаем признак обрыва.
     */
    if (isTruncated(result) && !again.parseIssue && !isTruncated(again)) {
      const tail = result.instructions.operations.at(-1);
      const recoveredTail =
        (!tail &&
          (again.instructions.operations.length > 0 || again.instructions.steps.length > 0)) ||
        (tail?.op === 'install'
          ? again.instructions.operations.some((operation) => operation.op === 'install')
          : tail
            ? again.instructions.operations.some(
                (operation) =>
                  operation.op !== 'install' &&
                  normalisePath(operation.path) === normalisePath(tail.path),
              )
            : false);

      if (recoveredTail) {
        const prefix = tail
          ? result.instructions.operations.slice(0, -1)
          : result.instructions.operations;
        const compact = again.instructions.operations;
        const operations = [
          // Отбрасываем только оборванный хвост. Предшествующие правки по
          // этому же файлу остаются, если новая операция опирается на их итог.
          ...prefix.filter(
            (previous) =>
              !compact.some((next) => {
                if (previous.op === 'install' || next.op === 'install') {
                  return (
                    previous.op === 'install' &&
                    next.op === 'install' &&
                    previous.packages.join(',') === next.packages.join(',')
                  );
                }
                if (normalisePath(previous.path) !== normalisePath(next.path)) return false;
                if (previous.op === 'patch' && next.op === 'patch') {
                  // Совпадающий якорь повторяет предыдущую правку.
                  return previous.find === next.find;
                }
                return true;
              }),
          ),
          ...compact,
        ];
        const seenSteps = new Set<string>();
        const steps = [...result.instructions.steps, ...again.instructions.steps].filter((step) => {
          const key = stepKey(step);
          if (seenSteps.has(key)) return false;
          seenSteps.add(key);
          return true;
        });
        result = {
          ...result,
          instructions: {
            ...result.instructions,
            summary: result.instructions.summary || again.instructions.summary,
            steps,
            operations,
          },
          stop: again.stop,
          truncated: false,
          parseIssue: undefined,
          parseProblem: undefined,
          raw: again.raw,
        };
      }
    } else {
      const prefer = result.parseIssue ? !again.parseIssue : scoreOf(again) >= scoreOf(result);
      if (prefer) result = again;
    }
  }

  if (result.raw) draft.raws.push(result.raw);

  return result;
}

/**
 * Повтор по одному файлу после обрыва.
 *
 * Потолок вывода не даёт попросить план сразу по всем файлам, когда их много:
 * ответ упирается в предел и обрывается на середине JSON. Повтор с меньшим
 * материалом — единственный способ получить вторую половину, не теряя первую:
 * уже написанные шаги остаются, к ним добавляются недостающие.
 *
 * Повторяются только файлы, о которых модель ничего не сказала. Это и есть
 * признак обрыва: ранние файлы в ответе есть, поздние — нет, потому что текст
 * кончился на них. Повторять всё подряд значило бы дважды платить за уже
 * полученное и рисковать дублями.
 */
function filesUncovered(draft: Draft, files: { path: string; text: string }[]): typeof files {
  const mentioned = new Set(draft.steps.map((step) => step.file));

  for (const operation of draft.operations) {
    if (operation.op !== 'install') mentioned.add(operation.path);
  }

  return files.filter(
    (file) => !mentioned.has(file.path) || draft.incompleteFiles.has(normalisePath(file.path)),
  );
}

async function retryPerFile(
  params: PlanParams,
  draft: Draft,
  files: { path: string; text: string }[],
  missing: string[],
  cut: boolean,
  scope: PlanScope,
): Promise<void> {
  if (files.length === 0) return;

  const pending = new Set(files.map((file) => normalisePath(file.path)));
  if (!cut && ![...draft.incompleteFiles].some((path) => pending.has(path))) return;

  const uncovered = filesUncovered(draft, files);
  const left = cut
    ? uncovered
    : uncovered.filter((file) => draft.incompleteFiles.has(normalisePath(file.path)));
  if (left.length === 0) return;

  params.emit?.({
    type: 'stage',
    stage: 'write',
    note: `Ответ оборвался — повторяю по файлам (${left.length})`,
  });

  for (const file of left) {
    const result = await callPlan(
      params,
      draft,
      requestText(params, missing, file.text, scope),
      scope,
    );
    absorb(
      draft,
      result,
      scope,
      isTruncated(result) ? [`${file.path}: ответ снова оборван по пределу вывода`] : [],
    );
  }
}

/**
 * Добрать файлы, которые план назвал шагом, но не записал.
 *
 * Большая задача «создай пакет» требует нескольких крупных `write` в одном
 * ответе: выход модели кончается раньше, чем очередь доходит до последних
 * файлов. Пропуск виден по шагам — они пришли, а операций для них нет.
 * Каждый такой файл просится отдельным вызовом: ответ короткий, и обрыв
 * больше не режет соседей.
 *
 * Это не догадка: кандидат — путь, который модель сама назвала местом правки
 * и который разрешён как новый файл. Чужие пути сюда не попадают.
 */
const MAX_CREATE_CALLS = 8;

async function fillMissingCreates(
  params: PlanParams,
  draft: Draft,
  scope: PlanScope,
  missing: string[],
  base: string,
): Promise<void> {
  const corpus = new Set(params.source.pages.map((page) => normalisePath(page.path)));
  const written = new Set(
    draft.operations.flatMap((operation) => (operation.op === 'install' ? [] : [operation.path])),
  );
  const named = [
    ...draft.steps.map((step) => step.file),
    ...[...scope.content].filter(([, content]) => content === 'new').map(([path]) => path),
  ];
  const targets = [...new Set(named)].filter(
    (path) => scope.allowed.has(path) && !corpus.has(path) && !written.has(path),
  );

  for (const path of targets.slice(0, MAX_CREATE_CALLS)) {
    params.emit?.({ type: 'stage', stage: 'write', note: `Создаю файл ${path}` });

    const content = requestText(
      params,
      missing,
      [
        base,
        '',
        `СОЗДАЙ ТОЛЬКО ОДИН ФАЙЛ: ${path}.`,
        `Верни {"operations":[{"op":"write","path":"${path}","content":"ПОЛНОЕ содержимое файла"}]}`,
        'и больше ничего: не повторяй операции для других файлов.',
      ].join('\n'),
      scope,
    );
    const result = await callPlan(params, draft, content, scope);
    absorb(draft, result, scope);
  }
}

/** Файл по частям: каждый фрагмент — отдельный вызов, шаги нумеруются по порядку. */
async function planChunked(
  params: PlanParams,
  draft: Draft,
  chunk: Chunked,
  missing: string[],
  scope: PlanScope,
  base: string,
): Promise<void> {
  for (const fragment of chunk.fragments) {
    const coverage = `${normalisePath(chunk.path)}#${fragment.index}`;
    draft.incompleteFragments.add(coverage);
    params.emit?.({
      type: 'stage',
      stage: 'write',
      note: `Файл ${chunk.path}: часть ${fragment.index + 1} из ${chunk.totalFragments ?? chunk.fragments.length}`,
    });

    /**
     * Фрагмент идёт вместе с остальным материалом.
     *
     * Иначе ответ на кусок CSS строится без компонента и его типов: модель
     * не может согласовать правки между файлами и предлагает то, что не
     * ложится в проект. Кусок остаётся куском, но картина — целой.
     */
    const content = requestText(
      params,
      missing,
      [base, renderFragment(chunk, fragment)].filter(Boolean).join('\n\n---\n\n'),
      scope,
    );
    const result = await callPlan(params, draft, content, scope);
    const { operations, notes } = demoteWholeWrites(
      result.instructions.operations,
      fragment,
      chunk.path,
    );

    absorb(draft, { ...result, instructions: { ...result.instructions, operations } }, scope, [
      ...notes,
      ...(result.stop === 'length'
        ? [`${chunk.path}: ответ по части ${fragment.index + 1} оборван по пределу вывода`]
        : []),
    ]);
    if (
      !result.parseIssue &&
      result.stop === 'stop' &&
      !result.truncated &&
      result.dropped.length === 0
    ) {
      draft.incompleteFragments.delete(coverage);
    }
  }
}

/** Причина, по которой операций нет, — в «missing», а не в тишине. */
function whyNoOperations(draft: Draft, material: Material, stop: string): string[] {
  if (draft.operations.length > 0) return draft.notes;

  const reasons = [...draft.notes];

  if (stop === 'length') {
    reasons.push('ответ модели оборван по пределу вывода — план пришёл не весь');
  }
  if (draft.steps.length === 0) {
    reasons.push('модель не прислала ни шагов, ни операций: материал не дал адреса правки');
  }
  if (material.chunked.length > 0) {
    reasons.push(
      `крупные файлы разобраны по частям: ${material.chunked.map((item) => item.path).join(', ')}`,
    );
  }

  return reasons;
}

/**
 * Правки участком проверяются по настоящему файлу до выдачи плана.
 *
 * `find` обязан встречаться ровно один раз: замена не того из двух одинаковых
 * участков портит код молча, и отказ здесь дешевле разбора последствий.
 * Слабая модель часто присылает `find: "}"` — такое совпадение есть в любом
 * файле сотни раз, и применять его нельзя.
 *
 * Проверка отбрасывает операцию, но не шаг: по шагу правку сделают руками.
 * Причина уходит в `missing` — отказ виден, а не растворён.
 */
async function verifyPatches(
  operations: Operation[],
  projectDir: string,
  originals: Map<string, string | null>,
): Promise<{ operations: Operation[]; problems: string[] }> {
  const problems: string[] = [];
  const kept: Operation[] = [];
  const texts = new Map(originals);
  const root = resolve(projectDir);

  const outside = (path: string): boolean => {
    const rel = relative(root, resolve(root, path));

    return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  };

  for (const operation of operations) {
    if (operation.op === 'install') {
      kept.push(operation);
      continue;
    }

    if (outside(operation.path)) {
      problems.push(`${operation.path}: путь выходит за пределы проекта — операция отброшена`);
      continue;
    }

    const before = texts.get(operation.path);
    if (before === undefined) {
      problems.push(`${operation.path}: файл не прочитан или уже удалён — операция отброшена`);
      continue;
    }

    /** `write` создаёт или переписывает: правки дальше считаются по новому тексту. */
    if (operation.op === 'write') {
      if (before !== originals.get(operation.path)) {
        problems.push(
          `${operation.path}: полная запись затронула бы ранее предложенную правку, требуется проверка.`,
        );
        continue;
      }
      const repeated = repeatedHook(operation.path, before ?? '', operation.content);
      if (repeated) {
        problems.push(
          `${operation.path}: возможный повтор вызова ${repeated}. Проверьте шаг вручную, запись отброшена.`,
        );
        continue;
      }
      texts.set(operation.path, operation.content);
      kept.push(operation);
      continue;
    }

    if (operation.op === 'delete') {
      if (before === null || before !== originals.get(operation.path)) {
        problems.push(
          `${operation.path}: удаление конфликтует с другими правками, требуется проверка.`,
        );
        continue;
      }
      texts.delete(operation.path);
      kept.push(operation);
      continue;
    }

    if (before === null) {
      problems.push(`${operation.path}: файла ещё нет — для нового файла нужна операция write`);
      continue;
    }

    /**
     * Проверка — тем же кодом, что применяет и рисует: `applyToText`.
     *
     * Собственный поиск по подстроке расходился с ним на переводах строк:
     * файлы репозитория лежат в CRLF, `find` от модели приходит в LF, и каждая
     * многострочная правка считалась ненайденной при верной по смыслу операции.
     * `applyPatch` приводит текст к LF и допускает переотступ — повторять это
     * здесь значило завести второе правило, которое неизбежно разойдётся.
     */
    const outcome = applyToText(operation, before);

    if (!outcome.ok) {
      problems.push(`${operation.path}: ${outcome.reason} — правка отброшена`);
      continue;
    }

    if (outcome.text === before) continue;
    const repeated = repeatedHook(operation.path, before, outcome.text);
    if (repeated) {
      problems.push(
        `${operation.path}: возможный повтор вызова ${repeated}. Проверьте шаг вручную, правка отброшена.`,
      );
      continue;
    }
    texts.set(operation.path, outcome.text);
    kept.push(operation);
  }

  return { operations: kept, problems };
}

/**
 * Прочитать выбранные исходники с диска.
 *
 * Чтение идёт через `readSource`: он различает «файла нет», «файл не читается»
 * и «файл пуст». Прямой `readFile` смешивал их в одну причину, и статус файла
 * в интерфейсе нельзя было бы построить честно.
 *
 * `unread` возвращается отдельно: по нему строится статус «недоступен», и он
 * не должен смешиваться с обычной нехваткой материала.
 */
async function loadSelectedSources(
  projectDir: string,
  source: CorpusSource,
  selection: FileSelection,
  originals: Map<string, string | null>,
): Promise<{
  source: CorpusSource;
  missing: string[];
  unread: { path: string; source: SourceStatus }[];
}> {
  const selected = new Set([...selection.edit, ...selection.read]);
  const root = resolve(projectDir);
  const missing: string[] = [];
  const unread: { path: string; source: SourceStatus }[] = [];
  const pages = [];

  for (const page of source.pages) {
    if (!selected.has(page.path)) {
      pages.push(page);
      continue;
    }

    const absolute = resolve(root, page.path);
    const rel = relative(root, absolute);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      missing.push(`${page.path}: путь выходит за пределы проекта`);
      unread.push({ path: page.path, source: 'unreadable' });
      continue;
    }
    try {
      await assertNoLinks(root, resolveInside(root, page.path));
    } catch {
      missing.push(`${page.path}: чтение по ссылке или служебному пути запрещено`);
      unread.push({ path: page.path, source: 'unreadable' });
      continue;
    }

    /**
     * Потолок снят: планировщик режет крупный файл сам, а diff считается по
     * полному тексту. Обрезка здесь дала бы ложное «удалили весь хвост».
     */
    // Исследователь уже прочитал файл. Используем именно его снимок, чтобы
    // выводы, отправленный текст и отпечаток относились к одной версии.
    const read =
      source.research &&
      page.raw !== undefined &&
      page.rawMode !== 'fragment' &&
      (page.rawState === 'ok' || page.rawState === 'empty')
        ? { text: page.raw, status: page.rawState }
        : readSource(root, page.path, new Map(), Number.MAX_SAFE_INTEGER);

    if (read.status === 'missing' || read.status === 'unreadable') {
      missing.push(
        read.status === 'missing'
          ? `${page.path}: файл не найден по корню проекта`
          : `${page.path}: файл не читается`,
      );
      unread.push({ path: page.path, source: read.status });
      continue;
    }

    originals.set(page.path, read.text);
    pages.push({ ...page, raw: read.text, rawState: read.status });
  }

  return { source: { ...source, pages }, missing, unread };
}

async function buildReport(
  params: PlanParams,
  facts: {
    task: string;
    source: string;
    instructions: Instructions;
    diffs: FileDiff[];
    files: FileReport[];
    missing: string[];
    checks: string[];
  },
): Promise<string> {
  const budget = budgetOf(params);
  const source = facts.source.slice(0, Math.floor(budget * 0.25));
  const details = JSON.stringify({
    task: facts.task,
    summary: facts.instructions.summary,
    steps: facts.instructions.steps,
    operations: facts.instructions.operations,
    diffs: facts.diffs.map(({ path, before, after, added }) => ({
      path,
      added,
      before: before.slice(0, 2_000),
      after: after.slice(0, 3_000),
    })),
    files: facts.files,
    missing: facts.missing,
    checks: facts.checks,
    testsRun: false,
  }).slice(0, Math.floor(budget * 0.65));
  const content = [
    'ФАКТЫ О ПЛАНЕ И ПРОВЕРКАХ:',
    details,
    '',
    'МАТЕРИАЛ ИЗ ИСХОДНИКОВ (может быть ограничен бюджетом):',
    source,
    source.length < facts.source.length
      ? '[материал исходников сокращён; не делай выводов о невидимой части]'
      : '',
  ]
    .filter(Boolean)
    .join('\n');

  try {
    const maxTokens = maxTokensOf(params.config, content, REPORT_SYSTEM);
    if (maxTokens < MIN_PLAN_OUTPUT_TOKENS) {
      throw new Error(
        `для отчёта доступно ${maxTokens} токенов ответа, нужно не меньше ${MIN_PLAN_OUTPUT_TOKENS}`,
      );
    }
    const result = await params.llm.stream(
      {
        model: params.config.answerModel,
        json: false,
        maxTokens,
        messages: [
          { role: 'system', content: REPORT_SYSTEM },
          { role: 'user', content },
        ],
      },
      () => undefined,
    );
    const report = result.text.trim();
    if (report && result.stop === 'stop') return report;
    if (report) {
      return [
        '## Статус отчёта',
        'Отчёт оборван по пределу ответа модели. Ниже приведён только черновик.',
        '',
        '## Черновик отчёта',
        report,
        '',
        '## Подтверждённые сведения',
        facts.instructions.summary,
        ...facts.instructions.steps.map((step) => `- ${step.file}: ${step.action}`),
        '',
        '## Ограничения',
        '- Полный отчёт не получен. Не делайте выводов по отсутствующим разделам.',
      ].join('\n');
    }
  } catch (error) {
    params.signal?.throwIfAborted();
    const reason = error instanceof Error ? error.message : String(error);
    return [
      '## Статус отчёта',
      `Полный отчёт автоматически сформировать не удалось: ${reason}`,
      '',
      '## Подтверждённые сведения',
      facts.instructions.summary,
      ...facts.instructions.steps.map((step) => `- ${step.file}: ${step.action}`),
      '',
      '## Проверки и ограничения',
      ...facts.checks.map((check) => `- ${check}`),
      '- Тесты при формировании плана не запускались; изменения предложены к применению, но этим вызовом не внесены в исходники.',
    ].join('\n');
  }

  return [
    '## Статус отчёта',
    'Модель не вернула текст отчёта.',
    '',
    '## Подтверждённые сведения',
    facts.instructions.summary,
    ...facts.instructions.steps.map((step) => `- ${step.file}: ${step.action}`),
    '',
    '## Проверки и ограничения',
    ...facts.checks.map((check) => `- ${check}`),
    '- Тесты при формировании плана не запускались; изменения предложены к применению, но этим вызовом не внесены в исходники.',
  ].join('\n');
}

export async function buildPlan(params: PlanParams): Promise<PlanBuildResult> {
  const signal = params.signal;
  signal?.throwIfAborted();
  if (signal) {
    params = {
      ...params,
      llm: controlledLlm(params.llm, {
        signal,
        async checkpoint() {
          signal.throwIfAborted();
        },
      }),
    };
  }
  // Перечень — навигация, а не редактируемый исходник. Ограничиваем его отдельно,
  // чтобы размер репозитория не вытеснил задачу и фактические цели правки.
  params = {
    ...params,
    inventory: truncate(params.inventory, Math.floor(materialWindow(params.config) * 0.1)),
  };
  const selection = await chooseFiles(params);
  const originals = new Map<string, string | null>();
  const loaded = await loadSelectedSources(params.projectDir, params.source, selection, originals);
  const material = renderMaterial(
    loaded.source,
    selection,
    budgetOf(params),
    params.config,
    params.mode === 'outline',
    editSourceLimit(params.config),
  );

  /**
   * Материал дополняется повторами и не заменяется: файл, показанный целиком,
   * остаётся целым, а найденное повторным отбором добавляется к нему.
   */
  let currentMaterial = material;

  const missing = [...selection.missing, ...loaded.missing, ...material.missing];
  if (selection.edit.length === 0 && selection.create.length === 0) {
    missing.push('по оглавлению не нашлось файла, который нужно менять');
  }

  /**
   * Состояние файлов накапливается по ходу плана.
   *
   * Один путь может встретиться дважды: сначала в отборе для чтения, затем
   * в повторном отборе как цель правки. Показ обязан идти за фактом, поэтому
   * карта хранит последнее состояние, а событие уходит на каждое изменение.
   */
  const reports = new Map<string, FileReport>();

  const emitReports = (list: FileReport[]): void => {
    for (const report of list) {
      reports.set(report.path, report);
      params.emit?.({
        type: 'reading',
        path: report.path,
        chars: report.chars,
        truncated: report.content === 'partial',
        status: report.status,
        content: report.content,
        editable: report.editable,
        source: { state: report.source, chars: report.chars },
      });
    }
  };

  emitReports(
    reportsOf({
      edit: selection.edit,
      read: selection.read,
      create: selection.create,
      sent: material.sent,
      unread: loaded.unread,
    }),
  );

  params.emit?.({ type: 'stage', stage: 'write', note: 'Пишу план: шаги, места, правки' });

  const draft = createDraft();

  /**
   * Пути проекта — один раз на весь план.
   *
   * Сверяются и потоковые шаги, и итоговые: экран и `done` обязаны совпадать,
   * иначе шаг с выдуманным путём сначала покажется, а потом исчезнет.
   */
  const known = knownPaths(params.source, selection.create);

  /**
   * Цели правки отдельно от существования файла.
   *
   * `known` отвечает на вопрос «есть ли такой файл», `allowed` — «можно ли его
   * менять». Файлы на чтение в `allowed` не попадают: их показали, чтобы
   * понять окружение, и операция над ними — промах отбора, а не правка.
   *
   * Каталоги для новых файлов (`anchors`) — тоже только из целей: новый
   * компонент рядом с правимым файлом — часть той же правки, а файл в чужом
   * пакете или рядом с файлом «для чтения» — посторонняя цель.
   */
  const scope: PlanScope = {
    foreign: new Set(params.foreignPaths?.map(normalisePath)),
    outline: params.mode === 'outline',
    known,
    allowed: new Set([...selection.edit, ...selection.create].map(normalisePath)),
    read: new Set(selection.read.map(normalisePath)),
    content: new Map(),
    projectDir: params.projectDir,
    anchors: new Set(
      [...selection.edit, ...(params.mode === 'outline' ? selection.create : [])].map(
        normalisePath,
      ),
    ),
  };

  /**
   * Карта содержимого синхронизируется с отчётами: полную запись можно
   * разрешать только по факту, что файл был показан целиком.
   */
  const syncContent = (): void => {
    for (const [path, report] of reports) scope.content.set(path, report.content);
  };

  syncContent();

  /**
   * Повышение файла из контекста в цели правки видно и в отчётах.
   *
   * Без этого шаг говорил бы «менять здесь», а панель показывала бы файл
   * в «Читаю»: два состояния одного пути одновременно — то, что просили
   * исключить. Событие уходит заново, и карта статусов в интерфейсе
   * заменяет прежнюю запись.
   */
  scope.promote = (path: string): void => {
    const report = reports.get(path);
    if (!report && scope.content.get(path) === 'new') {
      emitReports([fileReport({ path, content: 'new', editable: true })]);
      return;
    }
    if (!report) return;

    emitReports([{ ...report, editable: true, status: statusOf(report.content, true) }]);
    syncContent();
  };

  const content = requestText(params, missing, materialText(material), scope);

  const first = await callPlan(params, draft, content, scope);
  absorb(draft, first, scope);

  const additional = await findAdditionalFiles(params, draft, selection);
  if (additional.edit.length > 0 || additional.read.length > 0) {
    params.emit?.({
      type: 'stage',
      stage: 'select',
      note: 'Ищу исходники, которых не хватило для плана',
    });
    const loadedAdditional = await loadSelectedSources(
      params.projectDir,
      loaded.source,
      additional,
      originals,
    );
    const additionalMaterial = renderMaterial(
      loadedAdditional.source,
      additional,
      Math.max(0, budgetOf(params) - materialText(material).length),
      params.config,
      scope.outline,
      editSourceLimit(params.config),
    );

    /**
     * Дополнительный отбор расширяет цели по тем же правилам, что и первый:
     * `edit` становится разрешённым, `read` — только для чтения. Иначе файл,
     * найденный повторно, нельзя было бы править, а прочитанный — можно.
     */
    for (const path of additional.edit) {
      const file = normalisePath(path);
      scope.allowed.add(file);
      scope.anchors.add(file);
      scope.read.delete(file);
    }
    for (const path of additional.read) {
      const file = normalisePath(path);
      if (!scope.allowed.has(file)) scope.read.add(file);
    }

    emitReports(
      reportsOf({
        edit: additional.edit,
        read: additional.read,
        create: [],
        sent: additionalMaterial.sent,
        unread: loadedAdditional.unread,
      }),
    );
    syncContent();

    missing.push(...loadedAdditional.missing, ...additionalMaterial.missing);
    params.emit?.({
      type: 'selection',
      edit: [...selection.edit, ...additional.edit],
      create: selection.create,
      read: [...selection.read, ...additional.read],
      missing,
    });

    currentMaterial = mergeMaterial(material, additionalMaterial);
    const retryContent = requestText(params, missing, materialText(currentMaterial), scope);
    const retry = await callPlan(params, draft, retryContent, scope);
    // Сводка первого плана не перетирается жалобой повтора на «нехватку».
    if (!draft.summary.trim() && retry.instructions.summary.trim()) {
      draft.summary = retry.instructions.summary;
    }
    absorb(draft, retry, scope);
    await retryPerFile(params, draft, additionalMaterial.files, missing, isTruncated(retry), scope);

    for (const chunk of additionalMaterial.chunked) {
      await planChunked(params, draft, chunk, missing, scope, materialText(currentMaterial));
    }
  }

  await retryPerFile(params, draft, material.files, missing, isTruncated(first), scope);

  for (const chunk of material.chunked) {
    await planChunked(params, draft, chunk, missing, scope, materialText(currentMaterial));
  }

  /**
   * План без шагов и без операций не пускаем дальше одной попытки.
   *
   * Слабая модель отвечает формально верным JSON с пустым `steps` — и это
   * не «план из ничего», а несостоявшаяся работа. Переспрашиваем один раз
   * с прямым указанием, чего не хватило; больше нельзя, иначе каждый сбой
   * превращается в удвоенный расход без шанса на другой ответ.
   */
  if (draft.steps.length === 0 && draft.operations.length === 0) {
    await repairEmptyPlan(params, draft, scope, missing, content);
  }

  /**
   * Файлы, названные шагами, но не записанные, просятся отдельно.
   *
   * Ответ на задачу «создай пакет» не помещается в один выход модели: конец
   * обрывается на последних файлах. Добор идёт после плана, поэтому весь
   * контекст уже собран, а каждый вызов возвращает один файл.
   */
  if (params.mode !== 'outline') {
    await fillMissingCreates(params, draft, scope, missing, materialText(currentMaterial));
  }

  /**
   * «Исходник не предоставлен» о файле, который передан целиком, — не мнение,
   * а ошибка. Факт известен коду, поэтому проверяется кодом: утверждение
   * попадает в список нехватки, а не выдаётся за состояние проекта.
   */
  const provided = new Set(
    [...reports.values()]
      .filter((report) => report.content === 'full')
      .map((report) => report.path),
  );

  draft.notes.push(
    ...absenceClaims(
      [
        draft.summary,
        ...draft.steps.flatMap((step) => [step.title, step.action, step.why, step.place]),
      ],
      provided,
    ),
  );

  const instructions: Instructions = {
    version: 1,
    summary: draft.summary || fallbackSummary(missing),
    steps: draft.steps.map((step, index) => ({ ...step, order: index + 1 })),
    operations: draft.operations,
  };

  const filled = withFallbackSteps(instructions);
  /**
   * Всё, что есть в `known`, но отсутствует в корпусе, — создаваемые файлы.
   * Их два вида: выбранные отбором и предложенные самим планом.
   */
  const corpus = new Set(params.source.pages.map((page) => normalisePath(page.path)));
  const created = new Set([...known].filter((path) => !corpus.has(path)));
  for (const path of created) originals.set(path, null);
  let verified = await verifyPatches(filled.operations, params.projectDir, originals);
  // При разделении задачи одна неточная привязка могла оставлять всю
  // галактику без правок. Повторяем только эту операцию на том же снимке.
  const patch = filled.operations.length === 1 ? filled.operations[0] : undefined;
  if (
    params.foreignPaths &&
    patch?.op === 'patch' &&
    provided.has(patch.path) &&
    !verified.operations.length &&
    verified.problems.length &&
    !scope.outline
  ) {
    const text = originals.get(patch.path);
    const prompt = [
      params.task,
      'Исправь только одну операцию patch для ' +
        patch.path +
        '. Другие файлы не трогай. Скопируй уникальный find дословно из снимка ниже, без вымышленных строк. Не повторяй имеющиеся комментарии.',
      verified.problems.join('\n'),
      'Предыдущая попытка ' + JSON.stringify(patch),
      'Снимок файла ' + patch.path,
      text,
    ].join('\n\n');
    const maxTokens = maxTokensOf(params.config, prompt);
    if (text && maxTokens >= 512) {
      params.emit?.({
        type: 'stage',
        stage: 'write',
        note: 'Проверяю привязку правки к ' + patch.path,
      });
      try {
        const retry = await attempt({
          llm: params.llm,
          model: params.config.answerModel,
          system: PLAN_SYSTEM,
          content: prompt,
          maxTokens,
        });
        const ops = retry.instructions.operations;
        if (
          !isTruncated(retry) &&
          ops.length === 1 &&
          ops[0]?.op === 'patch' &&
          ops[0].path === patch.path
        ) {
          const checked = await verifyPatches(ops, params.projectDir, originals);
          if (checked.operations.length) verified = checked;
        }
      } catch {
        signal?.throwIfAborted();
      }
    }
  }
  const sources = [...originals].map(([path, text]) => ({
    path,
    sha256: text === null ? null : createHash('sha256').update(text, 'utf8').digest('hex'),
  }));
  const targets = new Set(
    verified.operations.flatMap((op) => (op.op === 'install' ? [] : [op.path])),
  );
  const baseFiles = sources.filter(({ path }) => targets.has(path));
  const finalInstructions: Instructions = {
    ...filled,
    operations: verified.operations,
    ...(baseFiles.length ? { baseFiles } : {}),
  };

  /**
   * Отказ возвращается отказом, а не пустым планом.
   *
   * Пустой план в интерфейсе выглядит как выполненная работа: сводка есть,
   * шагов нет, и непонятно, сломался ли инструмент или он так и задуман.
   * Существующий путь ошибки показывает причину и не даёт принять пустое
   * за результат.
   */
  if (filled.steps.length === 0) {
    const reasons = [
      ...missing,
      ...verified.problems,
      ...(scope.outline ? [] : whyNoOperations(draft, material, first.stop)),
      ...draft.dropped.map((item) => `${item.where}: ${item.reason}`),
      ...draft.notes,
    ].filter(Boolean);

    /**
     * Сырой ответ сохраняется рядом с планом.
     *
     * Без него причину сбоя не установить: `excerpt` — 240 знаков начала,
     * а ломается обычно ближе к концу, там, где лежит правка. Путь печатается
     * в сообщении, чтобы его было видно сразу.
     */
    const saved = params.mode === 'outline' ? [] : await saveRawFailures(params, draft.raws);
    const where = saved.length > 0 ? `. Сырые ответы: ${saved.join(', ')}` : '';

    throw new Error(
      `План не составлен: ${draft.summary || 'модель не назвала, что менять'}` +
        (reasons.length > 0 ? `. Причины: ${[...new Set(reasons)].slice(0, 4).join('; ')}` : '') +
        where,
    );
  }

  if (!scope.outline) {
    params.emit?.({ type: 'stage', stage: 'diff', note: 'Считаю изменения по файлам' });
  }

  const diffs = diffsOf(params.projectDir, finalInstructions.operations, originals);
  const finalMissing = [
    ...missing,
    ...verified.problems,
    ...(scope.outline ? draft.notes : whyNoOperations(draft, material, first.stop)),
    ...draft.dropped.map((item) => `${item.where}: ${item.reason}`),
  ];
  const report =
    params.mode === 'outline'
      ? finalInstructions.summary
      : await buildReport(params, {
          task: params.task,
          source: materialText(currentMaterial),
          instructions: finalInstructions,
          diffs,
          files: [...reports.values()],
          missing: finalMissing,
          checks: verified.problems,
        });

  // При изменении файла за время подготовки нельзя подменить исходный снимок при
  // построении diff или подписать новую версию. Повторную проверку делает apply.
  for (const { path, sha256 } of sources) {
    signal?.throwIfAborted();
    if (!targets.has(path) && params.mode !== 'outline') continue;
    const absolute = resolveInside(params.projectDir, path);
    await assertNoLinks(params.projectDir, absolute);
    try {
      const current = await readFile(absolute, { signal });
      if (sha256 !== null && createHash('sha256').update(current).digest('hex') === sha256)
        continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (sha256 === null) continue;
    }
    throw new Error(
      `${path}: файл изменился во время планирования или уже существует. Повторите планирование.`,
    );
  }
  signal?.throwIfAborted();
  const incompleteChunkPaths = [...draft.incompleteFragments].map((item) =>
    item.slice(0, item.lastIndexOf('#')),
  );
  const omittedChunkPaths = currentMaterial.chunked
    .filter(
      (chunk) =>
        chunk.totalFragments !== undefined && chunk.fragments.length < chunk.totalFragments,
    )
    .map((chunk) => chunk.path);
  const truncated = [
    ...new Set([...draft.incompleteFiles, ...incompleteChunkPaths, ...omittedChunkPaths]),
  ];
  return {
    instructions: finalInstructions,
    sources,
    diffs,
    report,
    missing: finalMissing,
    truncated,
    files: [...reports.values()],
  };
}

/**
 * Сырые ответы на диск: `.cognidoc/plan-failures/`.
 *
 * Каталог уже исключён из сканирования проекта, поэтому его файлы не попадут
 * ни в корпус, ни в документацию. Имя с отметкой времени — чтобы несколько
 * прогонов подряд не затирали друг друга.
 *
 * Ошибка записи не заменяет исходную: если каталог недоступен, отказ плана
 * всё равно показывается, просто без пути к ответу.
 */
async function saveRawFailures(params: PlanParams, raws: string[]): Promise<string[]> {
  // Повторы часто повторяют один и тот же текст: файл ему нужен один.
  const unique = [...new Set(raws)];
  if (unique.length === 0) return [];

  const dir = resolve(params.projectDir, '.cognidoc', 'plan-failures');
  const stamp = new Date().toISOString().replace(/[:.]/gu, '-');
  const saved: string[] = [];

  try {
    await mkdir(dir, { recursive: true });

    for (const [index, text] of unique.entries()) {
      const path = resolve(dir, `${stamp}-${index + 1}.txt`);
      await writeFile(path, text, 'utf8');
      saved.push(path);
    }
  } catch {
    return [];
  }

  return saved;
}

/** Одна попытка добить пустой план: с причиной, а не тем же запросом. */
async function repairEmptyPlan(
  params: PlanParams,
  draft: Draft,
  scope: PlanScope,
  missing: string[],
  content: string,
): Promise<void> {
  params.emit?.({
    type: 'stage',
    stage: 'write',
    note: 'План пришёл без шагов — переспрашиваю один раз',
  });

  const reason =
    missing.length > 0
      ? `Предыдущий ответ сообщил о нехватке: ${missing.slice(0, 5).join('; ')}.`
      : 'Предыдущий ответ не назвал, что менять.';

  const repair = await callPlan(
    params,
    draft,
    [
      content,
      '',
      'ПРЕДЫДУЩИЙ ОТВЕТ НЕ ГОДЕН: в нём не было ни одного шага.',
      reason,
      'Ответь заново. Обязателен непустой steps; file каждого шага — из списка',
      'файлов, которые разрешено менять. Если менять нечего — так и скажи в summary,',
      'но не присылай пустой steps без объяснения.',
    ].join('\n'),
    scope,
  );

  if (repair.instructions.summary.trim()) draft.summary = repair.instructions.summary;
  absorb(draft, repair, scope);
}
