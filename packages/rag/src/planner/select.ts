import { z } from 'zod';
import type { RagConfig } from '../config';
import type { CorpusSource } from '../corpus/load';
import type { CorpusPage } from '../corpus/types';
import { extractJson } from '../json';
import type { Llm } from '../llm';
import { lexicalScores } from '../retrieve/lexical';

/**
 * Отбор файлов под задачу правки.
 *
 * Прежде файлы выбирались по совпадению слов с формулировкой задачи. Для
 * вопроса «как устроен кэш» это работает, для задачи «добавь повтор запроса
 * при сетевой ошибке» — почти никогда: в формулировке нет имён файлов, а в
 * названиях нет слов «повтор» и «ошибка». Планировщик получал случайные
 * исходники и честно отказывался.
 *
 * Здесь выбор делает модель по оглавлению: она видит назначение каждой части
 * и понимает, где живёт повтор запросов. Стоит один дешёвый вызов, экономит
 * все остальные.
 */

const selectSchema = z.object({
  /** Пути, которые придётся менять. Копируются из оглавления дословно. */
  edit: z.array(z.string()).max(12).default([]),
  /** Пути, которые нужно прочитать, чтобы понять контекст, но не менять. */
  read: z.array(z.string()).max(16).default([]),
  /** Чего не хватает, по мнению модели. Пишется в план, если правка не выйдет. */
  missing: z.array(z.string()).max(8).default([]),
});

export type FileSelection = z.infer<typeof selectSchema>;

const SYSTEM = [
  'Ты готовишь правку проекта. Тебе дают задачу и оглавление: путь и назначение.',
  '',
  'Верни JSON: {"edit":["путь"],"read":["путь"],"missing":["чего не хватает"]}',
  '',
  'Правила:',
  '- edit — файлы, которые придётся ИЗМЕНИТЬ. Копируй пути из оглавления дословно;',
  '  выдуманный путь отбросят, и правка ляжет не туда;',
  '- read — файлы, которые надо прочитать, чтобы понять, как устроено вокруг',
  '  (типы, конфиг, вызывающие). Не больше шестнадцати: контекст конечен;',
  '- не бери тесты, lock-файлы и конфиги сборки, если задача прямо их не касается;',
  '- если по оглавлению не видно, где это менять, — оставь edit пустым и напиши',
  '  в missing, каких частей не хватает. Это честнее, чем угадать.',
].join('\n');

/** Оглавление: путь и назначение, без текста. Оно и так большое. */
function renderCatalog(source: CorpusSource): string {
  return source.pages
    .filter((page) => page.kind === 'page')
    .map((page) => `- ${page.path} — ${page.title}: ${page.summary}`)
    .join('\n');
}

/**
 * Сколько файлов можно предложить менять. Совпадает с пределом схемы отбора:
 * список длиннее модель присылать не может, и явные пути живут в том же лимите.
 */
const MAX_EDIT = 12;

/** Пределы чтения и нехватки — из той же схемы, чтобы контракт не разъезжался. */
const MAX_READ = 16;
const MAX_MISSING = 8;

/**
 * Путь в тексте задачи.
 *
 * Требуется хотя бы один разделитель и расширение в последнем сегменте:
 * без этого совпадением считались бы обычные слова с точкой. Обратные слэши
 * допустимы — в задачах их пишут постоянно, а в корпусе пути всегда прямые.
 */
const PATH_LIKE = /[A-Za-z0-9_@.$-]+(?:[\\/][A-Za-z0-9_@.-]+)+\.[A-Za-z0-9]+/g;

/** Кавычки и скобки, в которые путь заворачивают в тексте. */
const BEFORE = /^["'`«»(]+/;
const AFTER = /["'`«»)!,;:]+$/;

/** Путь в том виде, в каком он записан в корпусе. */
function normalise(raw: string): string {
  return raw
    .replace(BEFORE, '')
    .replace(AFTER, '')
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .trim();
}

export type ExplicitResolution = { path: string } | { reason: string };

/**
 * Явный путь из задачи → канонический путь корпуса.
 *
 * Порядок разрешения: точное совпадение, затем хвост по сегментам пути.
 * `web-docs/src/App.tsx` — не имя файла, а путь относительно пакета: он
 * допускается только если такой хвост у страницы корпуса ровно один.
 * По голому имени (`App.tsx`) не сопоставляем вовсе: одноимённых файлов
 * в проекте много, и угадывание здесь дороже отказа.
 *
 * Совпадений может не быть или оказаться несколько — тогда путь не
 * добавляется, а причина уходит в `missing`. Подставить похожий путь значит
 * отправить читателя править не тот файл.
 */
export function resolveCorpusPath(raw: string, pages: CorpusPage[]): ExplicitResolution {
  const path = normalise(raw);

  if (path.length === 0) return { reason: 'путь пуст' };
  if (path.split('/').includes('..')) return { reason: 'путь выходит за пределы проекта' };

  const files = pages.filter((page) => page.kind === 'page');
  const exact = files.find((page) => page.path === path);
  if (exact) return { path: exact.path };

  /**
   * Одно имя без каталога — не путь. `App.tsx` есть в десятке мест, и хвост
   * из одного сегмента совпадёт с любым из них: это угадывание, а не выбор.
   */
  if (!path.includes('/')) return { reason: 'указано только имя файла, без пути' };

  const suffix = files.filter((page) => page.path.endsWith(`/${path}`));

  if (suffix.length === 1) return { path: suffix[0]!.path };
  if (suffix.length === 0) return { reason: 'нет такой страницы в корпусе' };

  return { reason: `неоднозначно: подходит ${suffix.length} файла` };
}

/** Явные пути задачи, уже приведённые к корпусу, и причины отказов. */
export function explicitPaths(
  task: string,
  pages: CorpusPage[],
): { edit: string[]; missing: string[] } {
  const edit: string[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  const tried = new Set<string>();

  for (const match of task.matchAll(PATH_LIKE)) {
    const raw = match[0];
    if (tried.has(raw)) continue;
    tried.add(raw);

    const resolved = resolveCorpusPath(raw, pages);

    if ('path' in resolved) {
      if (seen.has(resolved.path)) continue;

      seen.add(resolved.path);
      edit.push(resolved.path);
      continue;
    }

    missing.push(`явный путь «${raw}»: ${resolved.reason}`);
  }

  return {
    edit: edit.slice(0, MAX_EDIT),
    missing: missing.slice(0, MAX_MISSING),
  };
}

/**
 * Смесь выбора модели и лексики.
 *
 * Лексика добавляется, а не заменяет: модель видит назначение и лучше
 * понимает задачу, но может пропустить файл, чьё имя прямо совпадает
 * с формулировкой. Оба списка объединяются, модель идёт первой.
 *
 * Явно названный в задаче путь не зависит от модели вовсе: он разрешается
 * до вызова, ставится первым и остаётся, даже если модель выбрала другое,
 * ответила пусто или отказала. Человек, назвавший файл, уже сделал выбор;
 * модель его не отменяет.
 */
export async function selectFiles(params: {
  task: string;
  source: CorpusSource;
  llm: Llm;
  config: RagConfig;
}): Promise<FileSelection> {
  // До модели: отказ вызова не должен стирать выбор, сделанный в задаче.
  const explicit = explicitPaths(params.task, params.source.pages);

  const messages = [
    { role: 'system' as const, content: SYSTEM },
    {
      role: 'user' as const,
      content: [`ЗАДАЧА: ${params.task}`, '', 'ОГЛАВЛЕНИЕ:', renderCatalog(params.source)].join(
        '\n',
      ),
    },
  ];

  const byPath = new Map(params.source.pages.map((page) => [page.path, page]));
  const lexical = lexicalScores(params.task, params.source.pages)
    .filter((item) => item.page.kind === 'page')
    .slice(0, params.config.planPages)
    .map((item) => item.page.path);

  let chosen: FileSelection;

  try {
    const raw = await params.llm.complete({
      model: params.config.routerModel,
      json: true,
      messages,
    });

    const parsed = selectSchema.safeParse(extractJson(raw));
    chosen = parsed.success ? parsed.data : { edit: [], read: [], missing: [] };
  } catch {
    // Сеть или формат: без модели остаются явные пути и лексика. Отказ отбора
    // не должен отменять планирование — это только уменьшит контекст.
    chosen = { edit: [], read: [], missing: [] };
  }

  const clean = (paths: string[]): string[] => [
    ...new Set(paths.map((path) => path.trim()).filter((path) => byPath.has(path))),
  ];

  /**
   * Явные пути идут первыми, поэтому лимит их не вытесняет: он отсекает
   * хвост, который модель добавила сверх названного человеком.
   */
  const edit = [...new Set([...explicit.edit, ...clean(chosen.edit)])].slice(0, MAX_EDIT);
  const read = clean(chosen.read)
    .filter((path) => !edit.includes(path))
    .slice(0, MAX_READ);

  /**
   * Запасной вариант — только когда выбирать нечего. Если явный путь найден,
   * лексика его не заменяет и не разбавляет: задача называет конкретный файл.
   */
  return {
    edit: edit.length > 0 ? edit : lexical.slice(0, params.config.planPages),
    read,
    missing: [...chosen.missing, ...explicit.missing].slice(0, MAX_MISSING),
  };
}
