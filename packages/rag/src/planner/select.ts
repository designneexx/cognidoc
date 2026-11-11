import { z } from 'zod';
import type { RagConfig } from '../config';
import type { CorpusSource } from '../corpus/load';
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
 * Смесь выбора модели и лексики.
 *
 * Лексика добавляется, а не заменяет: модель видит назначение и лучше
 * понимает задачу, но может пропустить файл, чьё имя прямо совпадает
 * с формулировкой. Оба списка объединяются, модель идёт первой.
 */
export async function selectFiles(params: {
  task: string;
  source: CorpusSource;
  llm: Llm;
  config: RagConfig;
}): Promise<FileSelection> {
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
    // Сеть или формат: без модели остаётся лексика. Отказ отбора не должен
    // отменять планирование — это только уменьшит контекст.
    chosen = { edit: [], read: [], missing: [] };
  }

  const clean = (paths: string[]): string[] => [
    ...new Set(paths.map((path) => path.trim()).filter((path) => byPath.has(path))),
  ];

  const edit = clean(chosen.edit);
  const read = clean(chosen.read).filter((path) => !edit.includes(path));

  return {
    edit: edit.length > 0 ? edit : lexical.slice(0, params.config.planPages),
    read,
    missing: chosen.missing,
  };
}
