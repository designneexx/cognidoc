import type { RagConfig } from '../config';
import type { CorpusSource } from '../corpus/load';
import type { CorpusPage } from '../corpus/types';
import { allocateByNeed, truncate } from '../retrieve/budget';
import type { SentFile } from './files';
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

/** Файл, который не влез в общий вызов и идёт частями. */
export type Chunked = {
  path: string;
  summary: string;
  /** Описание роли: короткое, нужно каждому фрагменту. */
  description: string;
  fragments: Fragment[];
  totalFragments?: number;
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
  /**
   * Новые файлы: исходника нет, есть только путь и назначение.
   *
   * Отдельно от `files`, потому что читать и повторять по файлу здесь нечего.
   * Модель обязана увидеть, что цель существует, иначе она либо не станет
   * создавать файл, либо придумает для него путь заново.
   */
  creates: string[];
  /**
   * Что фактически ушло модели по каждому файлу.
   *
   * Отдельно от `files`/`chunked`/`context`, потому что статус в интерфейсе
   * строится по факту отправки, а не по решению отбора: крупный файл мог уйти
   * фрагментами, а файл для чтения — сокращённым. `content` различает полный
   * текст и часть, и это единственное место, где факт известен точно.
   */
  sent: SentFile[];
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

function chunkOf(page: CorpusPage, size: number, overlap: number): Chunked {
  const all = splitSource(page.raw ?? '', size, overlap);

  return {
    path: page.path,
    summary: page.summary,
    description: descriptionOf(page),
    fragments: all,
  };
}

/**
 * Новый файл в материале.
 *
 * Без исходника, но с явным разрешением: иначе модель видит путь в задаче,
 * не находит его в оглавлении и либо молчит, либо пытается править участком
 * файл, которого нет.
 */
export function renderNewFile(path: string): string {
  return [
    `### ${path}`,
    'НОВЫЙ ФАЙЛ: в проекте его пока нет, исходника тоже.',
    'Чтобы создать его, нужна операция write с полным содержимым файла.',
  ].join('\n');
}

/**
 * Крупный файл, который придёт отдельными частями.
 *
 * Без этой пометки модель видит путь в перечне проекта, не находит ни одной
 * строки исходника и пишет «файл не предоставлен» — как и случилось со
 * `styles.css` при правке темы. Текст придёт следующими запросами, и это
 * надо сказать прямо: иначе модель либо отказывается от правки, либо
 * придумывает переменные, не глядя на существующие.
 */
export function renderChunkedNote(chunk: Chunked): string {
  return [
    `### ${chunk.path}`,
    `Файл крупный: исходник показан не здесь, а частями (${chunk.totalFragments ?? chunk.fragments.length}).`,
    chunk.summary ? `Назначение: ${chunk.summary}` : '',
    chunk.description ? `Описание: ${chunk.description.slice(0, 800)}` : '',
    'Не утверждай, что исходника нет: его части придут отдельными запросами.',
  ]
    .filter((line) => line !== '')
    .join('\n');
}

/** Текст одного фрагмента: описание роли плюс сам участок с границами. */
export function renderFragment(chunk: Chunked, fragment: Fragment): string {
  const seams = [
    fragment.overlapsBefore ? 'начало части перекрывается с предыдущей' : '',
    fragment.overlapsAfter ? 'конец части перекрывается со следующей' : '',
  ].filter(Boolean);

  return [
    fragmentHeader(chunk.path, fragment, chunk.totalFragments ?? chunk.fragments.length),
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
  outline = false,
  editSourceLimit = Number.POSITIVE_INFINITY,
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
  const sent: SentFile[] = [];

  /**
   * Новые цели — отдельными блоками: у них нет ни текста, ни доли бюджета.
   * Путь, уже найденный в корпусе, сюда не попадает: это обычная правка.
   */
  const creates = selection.create
    .filter((path) => !byPath.has(path))
    .map((path) =>
      outline ? `### ${path}\nНОВЫЙ ФАЙЛ. Опиши его назначение в шаге.` : renderNewFile(path),
    );

  /** Сколько знаков этого запроса реально занято. Считается по факту, не по резерву. */
  let used = creates.reduce((sum, text) => sum + text.length, 0);
  let wholeFilesLeft = editSourceLimit;

  edit.forEach((page, index) => {
    const raw = page.raw ?? '';
    const description = descriptionOf(page);
    const share = shares[index] ?? 0;

    // Влезает целиком — идёт в общий вызов как есть.
    if (raw.length + description.length <= share && raw.length <= wholeFilesLeft) {
      const text = renderWhole(page, description);

      files.push({ path: page.path, text });
      used += text.length;
      wholeFilesLeft -= raw.length;
      sent.push({ path: page.path, content: 'full', chars: raw.length });
      return;
    }

    // У старых конфигураций остаётся прежняя нижняя граница. При малом
    // выходе она не должна раздувать фрагмент сверх доступного ответа.
    const size = Number.isFinite(editSourceLimit)
      ? Math.min(editSourceLimit, config.planChunkChars, Math.max(share, 2_000))
      : Math.max(2_000, Math.min(config.planChunkChars, Math.max(share, 2_000)));
    const chunk = chunkOf(page, size, config.planOverlapLines);
    const ranges = source.research?.excerpts.filter((item) => item.path === page.path) ?? [];
    if (ranges.length) {
      // Подсказку передаём в общий запрос вместе с карточкой, не вырезая её
      // из будущих фрагментов. Для записи по-прежнему требуется уникальный find.
      const excerpt = ranges[0]!;
      chunk.description = [
        truncate(chunk.description, 400),
        `Строки ${excerpt.fromLine}–${excerpt.toLine}: ${truncate(excerpt.text, 340)}`,
      ].join('\n');
    }
    chunked.push(chunk);
    const count = chunk.fragments.length;
    if (config.planMaxFragments > 0 && count > config.planMaxFragments) {
      // Адресные участки узлового исследования имеют приоритет над префиксом.
      const relevant = (part: Fragment) =>
        ranges.some((r) => r.fromLine <= part.toLine && r.toLine >= part.fromLine);
      chunk.totalFragments = count;
      chunk.fragments = chunk.fragments
        .sort((a, b) => Number(relevant(b)) - Number(relevant(a)))
        .slice(0, config.planMaxFragments)
        .sort((a, b) => a.index - b.index);
      missing.push(
        `${page.path}: лимит фрагментов. Показано ${chunk.fragments.length} из ${count}. Остальное не проверено.`,
      );
      sent.push({
        path: page.path,
        content: 'partial',
        chars: chunk.fragments.reduce((n, p) => n + p.text.length, 0),
      });
    } else {
      sent.push({ path: page.path, content: 'chunks', chars: raw.length });
    }
    used += renderChunkedNote(chunk).length;
  });

  /**
   * Остаток бюджета отдаётся чтению по фактическому расходу.
   *
   * Прежде доля чтения считалась от резерва `budget - limit`, и если правки
   * не занимали весь резерв (а крупные уходят в отдельные запросы и в этом
   * вовсе не участвуют), свободные знаки пропадали. Файлы обрезались до
   * равных долей, хотя места хватало на них целиком.
   */
  const readBudget = Math.max(0, budget - used);
  const readLimits = allocateByNeed(
    read.map((page) => (page.raw ?? '').length),
    readBudget,
  );

  read.forEach((page, index) => {
    const raw = page.raw ?? '';
    const limit = readLimits[index] ?? 0;
    const cut = limit < raw.length;
    const ranges = cut ? (source.research?.excerpts.filter((r) => r.path === page.path) ?? []) : [];
    const part = ranges.length
      ? truncate(
          ranges.map((r) => `Строки ${r.fromLine}–${r.toLine}:\n${r.text}`).join('\n'),
          limit,
        )
      : raw.slice(0, limit);
    const block = [
      `### ${page.path}`,
      'ТОЛЬКО ЧТЕНИЕ: правки сюда не применяются — это контекст, а не цель.',
      `Назначение: ${page.summary}`,
    ];
    if (page.nodeEvidence) block.push(truncate(page.text, Math.min(800, Math.floor(limit / 2))));

    if (cut) {
      /**
       * Обрезка называется вслух. Иначе модель пишет «исходник не предоставлен»
       * о файле, который существует и был выбран: она не отличает границу
       * бюджета от отсутствия кода.
       */
      block.push(
        `ПОКАЗАНО ЧАСТЬЮ: ${part.length} из ${raw.length} знаков. Файл доступен; ` +
          'остальное не показано из-за бюджета, а не потому, что его нет.',
      );
    }

    block.push('', part);
    context.push(block.join('\n'));
    sent.push({
      path: page.path,
      content: cut ? 'partial' : 'full',
      chars: part.length,
    });
  });

  return { files, context, chunked, creates, sent, missing };
}
