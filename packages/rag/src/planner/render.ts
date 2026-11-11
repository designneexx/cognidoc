import type { RagConfig } from '../config';
import type { CorpusSource } from '../corpus/load';
import type { CorpusPage } from '../corpus/types';
import { allocateByNeed } from '../retrieve/budget';
import { fragmentHeader, splitSource, type Fragment } from './fragments';
import type { FileSelection } from './select';

/**
 * Материал для планировщика: что менять — с исходником, что читать — короче.
 *
 * Одного описания мало: переписать функцию, не видя её текста, можно, но
 * получится правдоподобный мусор, который затрёт рабочий код. Поэтому
 * манипулируемым файлам достаётся почти весь бюджет, а сопутствующим —
 * назначение и начало исходника: их читают, а не переписывают.
 *
 * Главное отличие от прежнего: здесь больше нет обрезки. Файл либо уходит
 * целиком, либо разбирается на фрагменты и обрабатывается частями. Обрезать
 * и промолчать нельзя — модель, видя начало файла и не зная про остальное,
 * пишет правку не туда, а «…[обрезано]» она толкует как разрешение не трогать
 * файл вовсе. Оба исхода выглядят для человека как отказ инструмента.
 */

const DESCRIPTION_CAP = 2_000;

/** Доля бюджета файлам, которые меняются. Без их текста правку не составить. */
const EDIT_SHARE = 0.78;

/** Потолок вызовов на фрагменты: больше — правку всё равно не собрать за сеанс. */
const MAX_FRAGMENT_CALLS = 16;

/** Файл, который не влез в общий вызов и идёт частями. */
export type Chunked = {
  path: string;
  summary: string;
  /** Описание роли: короткое, нужно каждому фрагменту. */
  description: string;
  fragments: Fragment[];
};

export type Material = {
  /**
   * Файлы по отдельности, а не склеенный текст.
   *
   * Отдельно потому, что при обрыве ответа на пределе вывода единственный
   * выход — повторить вызов по одному файлу. Для этого нужен текст каждого,
   * а не общий кусок: заново собирать его из общего значит повторно решать
   * уже решённое и разойтись с ним.
   */
  files: { path: string; text: string }[];
  /**
   * Сопутствующий материал: файлы, которые читают, но не меняют.
   *
   * Отдельно от `files`, потому что на повторы по одному файлу он не идёт:
   * это фон, а не цель правки. И обрезается он сознательно — читать начало
   * достаточно, переписывать его никто не будет.
   */
  context: string[];
  /** Файлы, каждый фрагмент которых требует своего вызова. */
  chunked: Chunked[];
  /** Чего не хватило: причина, а не факт молчания. */
  missing: string[];
};

function isPage(page: CorpusPage | undefined): page is CorpusPage {
  return page !== undefined;
}

function descriptionOf(page: CorpusPage): string {
  return page.text.slice(0, DESCRIPTION_CAP);
}

/** Файл целиком, без пометок об обрезке: он и правда весь здесь. */
function renderWhole(page: CorpusPage, description: string): string {
  return [
    `### ${page.path}`,
    page.summary ? `Назначение: ${page.summary}\n` : '',
    description,
    '',
    'ИСХОДНИК:',
    '```',
    page.raw ?? '',
    '```',
  ].join('\n');
}

/** Файл частями: у каждой части свой номер, строки и признак шва. */
function chunkOf(
  page: CorpusPage,
  size: number,
  overlap: number,
  cap: number,
): { chunk: Chunked; cut: boolean } {
  const all = splitSource(page.raw ?? '', size, overlap);

  return {
    chunk: {
      path: page.path,
      summary: page.summary,
      description: descriptionOf(page),
      fragments: all.slice(0, cap),
    },
    cut: all.length > cap,
  };
}

/** Текст одного фрагмента: описание роли плюс сам участок с границами. */
export function renderFragment(chunk: Chunked, fragment: Fragment): string {
  const seams = [
    fragment.overlapsBefore ? 'начало части перекрывается с предыдущей' : '',
    fragment.overlapsAfter ? 'конец части перекрывается со следующей' : '',
  ].filter(Boolean);

  return [
    fragmentHeader(chunk.path, fragment, chunk.fragments.length),
    chunk.summary ? `Назначение: ${chunk.summary}` : '',
    seams.length > 0 ? `Швы: ${seams.join('; ')}` : '',
    '',
    'ИСХОДНИК (только этот участок):',
    '```',
    fragment.text,
    '```',
  ]
    .filter((line) => line !== '')
    .join('\n');
}

/**
 * Раскладка материала по бюджету.
 *
 * Меняемые файлы делят бюджет по потребности: крупному файлу больше, мелкому
 * меньше, при этом ни один не съедает всё. Кто в свою долю не влез — уходит
 * в нарезку, а не в обрезку.
 */
export function renderMaterial(
  source: CorpusSource,
  selection: FileSelection,
  budget: number,
  config: RagConfig,
): Material {
  const byPath = new Map(source.pages.map((page) => [page.path, page]));
  const edit = selection.edit.map((path) => byPath.get(path)).filter(isPage);
  const read = selection.read.map((path) => byPath.get(path)).filter(isPage);

  const limit = Math.floor(budget * EDIT_SHARE);
  const needs = edit.map((page) => (page.raw ?? '').length + DESCRIPTION_CAP);
  const shares = allocateByNeed(needs, limit);

  const files: { path: string; text: string }[] = [];
  const context: string[] = [];
  const chunked: Chunked[] = [];
  const missing: string[] = [];
  let calls = 0;

  edit.forEach((page, index) => {
    const raw = page.raw ?? '';
    const description = descriptionOf(page);
    const share = shares[index] ?? 0;

    // Влезает целиком — идёт в общий вызов как есть.
    if (raw.length + description.length <= share) {
      files.push({ path: page.path, text: renderWhole(page, description) });
      return;
    }

    const size = Math.max(2_000, Math.min(config.planChunkChars, Math.max(share, 2_000)));
    const { chunk, cut } = chunkOf(page, size, config.planOverlapLines, config.planMaxFragments);

    if (cut) {
      const lines = raw.split('\n').length;
      missing.push(
        `${page.path}: показаны не все части файла — правка покрывает строки до ` +
          `${chunk.fragments.at(-1)?.toLine ?? 0} из ${lines}`,
      );
    }

    if (calls + chunk.fragments.length > MAX_FRAGMENT_CALLS) {
      missing.push(
        `${page.path}: на файл не хватило вызовов (${chunk.fragments.length} частей); правьте его отдельной задачей`,
      );
      return;
    }

    calls += chunk.fragments.length;
    chunked.push(chunk);
  });

  const readShare = Math.max(0, budget - limit) / Math.max(1, read.length);

  for (const page of read) {
    context.push(
      `### ${page.path}\nНазначение: ${page.summary}\n\n${(page.raw ?? '').slice(0, Math.floor(readShare))}`,
    );
  }

  return { files, context, chunked, missing };
}
