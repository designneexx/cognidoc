import type { RagConfig } from '../config';
import { renderCatalog, type CorpusPage } from '../corpus';
import type { Llm } from '../llm';
import { routingSchema } from '../schemas/routing';
import { lexicalSelect } from './lexical';

/**
 * Отбор страниц через модель: она читает оглавление и называет нужные файлы.
 *
 * Выбор именно такой, а не поиск по эмбеддингам: core уже написал по каждой
 * странице осмысленное саммари, и модель, прочитавшая их все разом, понимает
 * перефразированный вопрос там, где совпадение векторов или слов промахнулось
 * бы. Цена — лишний дешёвый вызов и оглавление, растущее с числом файлов;
 * на корпусе в сотни страниц этот шаг придётся заменить.
 */

const SYSTEM = [
  'Ты — навигатор по документации проекта.',
  'Тебе дают оглавление: по строке на страницу, с путём и кратким содержанием.',
  'Твоя задача — выбрать страницы, которых достаточно для ответа на вопрос.',
  'Отвечай строго объектом JSON вида {"pages": ["путь", ...], "reason": "..."}.',
  'Пути копируй дословно из оглавления, не придумывай и не сокращай.',
  'Выбирай по сути вопроса, а не по совпадению слов: названия файлов технические,',
  'а спрашивают о смысле.',
  'В начале строки в квадратных скобках стоит категория части системы — опирайся на неё.',
  'Предпочитай конкретные части: в них разбор по существу.',
  '«Обзор проекта» бери только тогда, когда спрашивают про устройство целиком или порядок изучения.',
  'Выбери минимум три страницы: одной почти никогда не хватает.',
].join(' ');

function buildUserPrompt(question: string, pages: CorpusPage[], limit: number): string {
  return [
    `Вопрос: ${question}`,
    '',
    `Выбери не больше ${limit} страниц.`,
    '',
    'Оглавление:',
    renderCatalog(pages),
  ].join('\n');
}

/** Модель могла назвать несуществующий путь: берём только то, что есть в корпусе. */
function resolvePaths(paths: string[], pages: CorpusPage[]): CorpusPage[] {
  const byPath = new Map(pages.map((page) => [page.path, page]));

  return paths
    .map((path) => byPath.get(path.trim()))
    .filter((page): page is CorpusPage => page !== undefined);
}

function parseRouting(raw: string): string[] {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end === -1) return [];

  const parsed = routingSchema.safeParse(JSON.parse(raw.slice(start, end + 1)));

  return parsed.success ? parsed.data.pages : [];
}

export async function selectPages(
  question: string,
  pages: CorpusPage[],
  llm: Llm,
  config: RagConfig,
): Promise<CorpusPage[]> {
  const fallback = (): CorpusPage[] => lexicalSelect(question, pages, config.maxPages);

  try {
    const raw = await llm.complete({
      model: config.routerModel,
      json: true,
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: buildUserPrompt(question, pages, config.maxPages) },
      ],
    });

    const selected = resolvePaths(parseRouting(raw), pages).slice(0, config.maxPages);

    return selected.length > 0 ? selected : fallback();
  } catch {
    return fallback();
  }
}
