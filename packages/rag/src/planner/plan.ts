import { readFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { Dropped, Instructions, Operation, PlanStep } from '@cognidoc/apply';
import type { RagConfig } from '../config';
import { contextCharsOf } from '../config';
import type { CorpusSource } from '../corpus/load';
import type { Llm } from '../llm';
import { attempt, type Attempt } from './attempt';
import { diffsOf, type FileDiff } from './diff';
import type { PlanEmitter } from './events';
import { withFallbackSteps } from './fallback';
import { demoteWholeWrites } from './merge';
import { renderFragment, renderMaterial, type Chunked, type Material } from './render';
import { selectFiles, type FileSelection } from './select';
import { PLAN_SYSTEM } from './system';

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
 */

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

export type PlanParams = {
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

function budgetOf(params: PlanParams): number {
  // Через предел окна модели: настроенный бюджет может быть больше окна,
  // и планировщик отправлял материал, который провайдер отвергал целиком.
  return Math.max(
    8_000,
    contextCharsOf(params.config) - params.inventory.length - PLAN_SYSTEM.length,
  );
}

/** Потолок выхода в токенах: символы делим на плотность русского текста. */
function maxTokensOf(config: RagConfig): number {
  return Math.max(1_000, Math.floor(config.outputCharBudget / 2.2));
}

async function chooseFiles(params: PlanParams): Promise<FileSelection> {
  params.emit?.({ type: 'stage', stage: 'select', note: 'Выбираю файлы, которые придётся менять' });

  let selection = await selectFiles({
    task: params.task,
    source: params.source,
    llm: params.llm,
    config: params.config,
  });

  const edit = new Set(selection.edit);
  const read = new Set(selection.read);

  while (selection.missing.length > 0) {
    const next = await selectFiles({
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

    selection = { edit: [...edit], read: [...read], missing: next.missing };
    if (selection.missing.length === 0 || !added) break;
  }

  params.emit?.({
    type: 'selection',
    edit: selection.edit,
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

/** Запрос: задача, перечень проекта, чего не нашли и материал. */
function requestText(params: PlanParams, missing: string[], material: string): string {
  return [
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
    material,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Накопленный план по всем вызовам.
 *
 * Шаги показываются по мере написания, но один и тот же шаг может прийти
 * дважды — например, при повторном вызове после обрыва. Здесь он проходит
 * ровно один раз: читатель не должен видеть дубль, и итог тоже.
 */
type Draft = {
  summary: string;
  steps: PlanStep[];
  operations: Operation[];
  dropped: Dropped[];
  notes: string[];
};

function createDraft(): Draft {
  return { summary: '', steps: [], operations: [], dropped: [], notes: [] };
}

async function findAdditionalFiles(
  params: PlanParams,
  draft: Draft,
  previous: FileSelection,
): Promise<FileSelection> {
  const report = [
    draft.summary,
    ...draft.steps.flatMap((step) => [step.file, step.entity, step.action, step.why, step.code]),
  ].join('\n');

  if (
    !/(не хват|не найден|не наш[её]л|не предостав|не показ|нет исходник|missing|not provided)/i.test(
      report,
    )
  ) {
    return { edit: [], read: [], missing: [] };
  }

  const next = await selectFiles({
    task: `${params.task}\n\nПервый план сообщает о нехватке исходников. Найди по оглавлению дополнительные файлы, которые разрешают эту нехватку. Сообщение модели:\n${report}`,
    source: params.source,
    llm: params.llm,
    config: params.config,
  });
  const known = new Set([...previous.edit, ...previous.read]);
  const edit = next.edit.filter((path) => !known.has(path));
  const read = next.read.filter((path) => !known.has(path) && !edit.includes(path));

  return { edit, read, missing: next.missing };
}

function absorb(draft: Draft, result: Attempt, notes: string[] = []): void {
  for (const step of result.instructions.steps) {
    const duplicate = draft.steps.some(
      (item) =>
        item.file === step.file &&
        item.title === step.title &&
        item.action.slice(0, 80) === step.action.slice(0, 80),
    );

    if (!duplicate) draft.steps.push(step);
  }

  draft.operations.push(...result.instructions.operations);
  draft.dropped.push(...result.dropped);
  draft.notes.push(...notes);
}

/**
 * Один вызов модели: шаги и сводка уходят в поток, ответ возвращается.
 *
 * Общая точка для всех запросов — и для сводного, и для повторов по файлам,
 * и для фрагментов. Разные обёртки над одним и тем же разбором разошлись бы
 * на первом же краевом случае.
 */
async function callPlan(params: PlanParams, draft: Draft, content: string): Promise<Attempt> {
  const shown = new Set<string>();

  return attempt({
    llm: params.llm,
    model: params.config.answerModel,
    system: PLAN_SYSTEM,
    content,
    maxTokens: maxTokensOf(params.config),
    onStep: (step) => {
      const key = `${step.file}|${step.order}|${step.title}`;
      if (shown.has(key)) return;

      shown.add(key);
      params.emit?.({ type: 'step', step });
    },
    onSummary: (text) => {
      if (draft.summary) return;

      draft.summary = text;
      params.emit?.({ type: 'summary', text });
    },
  });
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

  return files.filter((file) => !mentioned.has(file.path));
}

async function retryPerFile(
  params: PlanParams,
  draft: Draft,
  files: { path: string; text: string }[],
  missing: string[],
  stop: string,
): Promise<void> {
  if (stop !== 'length' || files.length === 0) return;

  const left = filesUncovered(draft, files);
  if (left.length === 0) return;

  params.emit?.({
    type: 'stage',
    stage: 'write',
    note: `Ответ оборвался — повторяю по файлам (${left.length})`,
  });

  for (const file of left) {
    const result = await callPlan(params, draft, requestText(params, missing, file.text));
    absorb(draft, result, [
      ...(result.stop === 'length' ? [`${file.path}: ответ снова оборван по пределу вывода`] : []),
    ]);
  }
}

/** Файл по частям: каждый фрагмент — отдельный вызов, шаги нумеруются по порядку. */
async function planChunked(
  params: PlanParams,
  draft: Draft,
  chunk: Chunked,
  missing: string[],
): Promise<void> {
  for (const fragment of chunk.fragments) {
    params.emit?.({
      type: 'stage',
      stage: 'write',
      note: `Файл ${chunk.path}: часть ${fragment.index + 1} из ${chunk.fragments.length}`,
    });

    const content = requestText(params, missing, renderFragment(chunk, fragment));
    const result = await callPlan(params, draft, content);
    const { operations, notes } = demoteWholeWrites(result.instructions.operations, fragment);

    absorb(draft, { ...result, instructions: { ...result.instructions, operations } }, [
      ...notes,
      ...(result.stop === 'length'
        ? [`${chunk.path}: ответ по части ${fragment.index + 1} оборван по пределу вывода`]
        : []),
    ]);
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

async function loadSelectedSources(
  projectDir: string,
  source: CorpusSource,
  selection: FileSelection,
): Promise<{ source: CorpusSource; missing: string[] }> {
  const selected = new Set([...selection.edit, ...selection.read]);
  const root = resolve(projectDir);
  const missing: string[] = [];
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
      pages.push(page);
      continue;
    }

    try {
      pages.push({ ...page, raw: await readFile(absolute, 'utf8') });
    } catch {
      missing.push(`${page.path}: не удалось прочитать полный исходник с диска`);
      pages.push(page);
    }
  }

  return { source: { ...source, pages }, missing };
}

export async function buildPlan(params: PlanParams): Promise<PlanBuildResult> {
  const selection = await chooseFiles(params);
  const loaded = await loadSelectedSources(params.projectDir, params.source, selection);
  const material = renderMaterial(loaded.source, selection, budgetOf(params), params.config);

  const missing = [...selection.missing, ...loaded.missing, ...material.missing];
  if (selection.edit.length === 0) {
    missing.push('по оглавлению не нашлось файла, который нужно менять');
  }

  for (const page of params.source.pages) {
    if (!selection.edit.includes(page.path)) continue;

    params.emit?.({
      type: 'reading',
      path: page.path,
      chars: (page.raw ?? '').length,
      truncated: material.chunked.some((item) => item.path === page.path),
    });
  }

  params.emit?.({ type: 'stage', stage: 'write', note: 'Пишу план: шаги, места, правки' });

  const draft = createDraft();
  const content = requestText(
    params,
    missing,
    [...material.files.map((file) => file.text), ...material.context].join('\n\n---\n\n'),
  );

  const first = await callPlan(params, draft, content);
  absorb(draft, first);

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
    );
    const additionalMaterial = renderMaterial(
      loadedAdditional.source,
      additional,
      budgetOf(params),
      params.config,
    );

    missing.push(...loadedAdditional.missing, ...additionalMaterial.missing);
    params.emit?.({
      type: 'selection',
      edit: [...selection.edit, ...additional.edit],
      read: [...selection.read, ...additional.read],
      missing,
    });

    const retryContent = requestText(
      params,
      missing,
      [...additionalMaterial.files.map((file) => file.text), ...additionalMaterial.context].join(
        '\n\n---\n\n',
      ),
    );
    const retry = await callPlan(params, draft, retryContent);
    if (retry.instructions.summary.trim()) draft.summary = retry.instructions.summary;
    absorb(draft, retry);
    await retryPerFile(params, draft, additionalMaterial.files, missing, retry.stop);

    for (const chunk of additionalMaterial.chunked) {
      await planChunked(params, draft, chunk, missing);
    }
  }

  await retryPerFile(params, draft, material.files, missing, first.stop);

  for (const chunk of material.chunked) {
    await planChunked(params, draft, chunk, missing);
  }

  params.emit?.({ type: 'stage', stage: 'diff', note: 'Считаю изменения по файлам' });

  const instructions: Instructions = {
    version: 1,
    summary: draft.summary || fallbackSummary(missing),
    steps: draft.steps.map((step, index) => ({ ...step, order: index + 1 })),
    operations: draft.operations,
  };

  const filled = withFallbackSteps(instructions);

  return {
    instructions: filled,
    diffs: diffsOf(params.projectDir, filled.operations),
    missing: [
      ...missing,
      ...whyNoOperations(draft, material, first.stop),
      ...draft.dropped.map((item) => `${item.where}: ${item.reason}`),
    ],
    truncated: material.chunked.map((item) => item.path),
  };
}
