import type { RagConfig } from './config';
import type { CorpusPage } from './corpus';
import type { ChatMessage, Llm } from './llm';

/**
 * Ответ по выбранным страницам.
 *
 * Страницы кладутся в контекст целиком, а не фрагментами: страница core —
 * это связный разбор одного файла, и вырванный из неё абзац теряет то, что
 * делает его правдой — ссылку на строки и оговорки о границах разбора.
 */

const SYSTEM = [
  'Ты — Вики, помощник по этому проекту.',
  'Тебе дают две вещи: ПЕРЕЧЕНЬ всех частей системы и ПОДРОБНОСТИ по нескольким из них.',
  'Перечень полон — в проекте нет ничего, чего в нём не было бы.',
  'На вопросы о составе, структуре и о том, что вообще есть в проекте,',
  'отвечай по перечню и считай его исчерпывающим.',
  'На вопросы по существу отвечай по подробностям.',
  'Если вопрос требует подробностей о части, которая есть в перечне, но подробностей',
  'по ней не дано, — так и скажи: часть такая есть, а деталей в этой выборке нет.',
  'Ничего не достраивай по общим соображениям о программировании.',
  'Ссылайся на источники, упоминая путь части в обратных кавычках.',
  'Отвечай по-русски, markdown-ом, коротко и по существу: сначала ответ, потом детали.',
].join(' ');

type Fragment = { page: CorpusPage; text: string };

const SEPARATOR = '\n\n---\n\n';
const TRUNCATED = '\n…[обрезано]';

/**
 * Набирает страницы в пределах бюджета.
 *
 * Потолок на страницу обязателен: без него одна крупная страница занимает весь
 * контекст, остальные выбранные не попадают в него вовсе, а читатель видит
 * уверенный ответ по одному источнику и не знает, что остальные были отброшены.
 */
function fitToBudget(pages: CorpusPage[], budget: number): Fragment[] {
  const fragments: Fragment[] = [];
  let left = Math.max(0, Math.floor(budget));

  for (let i = 0; i < pages.length; i++) {
    const page = pages[i]!;
    const separatorLength = fragments.length > 0 ? SEPARATOR.length : 0;

    // Делим оставшийся бюджет между оставшимися страницами.
    const allowance = Math.floor(left / (pages.length - i)) - separatorLength;
    if (allowance <= 0) continue;

    const pageHeader = `### Страница \`${page.path}\`\n\n`;
    const hasRaw = page.raw !== undefined;
    const rawHeader = hasRaw
      ? `\n\n### Исходный код \`${page.path}\`\n\n`
      : '';

    const contentBudget = allowance - pageHeader.length - rawHeader.length;
    if (contentBudget < 0) continue;

    const raw = page.raw ?? '';

    // При наличии исходника сначала делим место пополам. Если одна часть
    // короткая, её неиспользованное место достаётся другой.
    const textLimit = hasRaw
      ? Math.min(
        page.text.length,
        Math.max(Math.floor(contentBudget / 2), contentBudget - raw.length),
      )
      : contentBudget;
    const rawLimit = contentBudget - textLimit;

    const text =
      pageHeader +
      truncate(page.text, textLimit) +
      (hasRaw ? rawHeader + truncate(raw, rawLimit) : '');

    fragments.push({ page, text });
    left -= separatorLength + text.length;
  }

  return fragments;
}

function renderContext(fragments: Fragment[]): string {
  return fragments.map((fragment) => fragment.text).join(SEPARATOR);
}

function historyMessages(history: ChatMessage[] | undefined, turns: number): ChatMessage[] {
  return (history ?? []).slice(-turns);
}

function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text;

  // Пометка тоже должна помещаться в бюджет.
  if (limit <= TRUNCATED.length) return TRUNCATED.slice(0, limit);

  return text.slice(0, limit - TRUNCATED.length) + TRUNCATED;
}

export type Answer = {
  answer: string;
  /** Пути страниц, которые реально попали в контекст. */
  sources: string[];
};

export async function answerQuestion(params: {
  question: string;
  pages: CorpusPage[];
  /** Перечень всех частей системы без описаний: полный состав проекта. */
  inventory: string;
  history?: ChatMessage[];
  llm: Llm;
  config: RagConfig;
}): Promise<Answer> {
  // Перечень вычитается из бюджета: он небольшой, но подробности должны
  // ужиматься под него, а не вытеснять его.
  const budget = Math.max(
    0,
    params.config.contextCharBudget - params.inventory.length,
  );
  const fragments = fitToBudget(params.pages, budget);

  const messages: ChatMessage[] = [
    { role: 'system', content: SYSTEM },
    ...historyMessages(params.history, params.config.historyTurns),
    {
      role: 'user',
      content: [
        `Вопрос: ${params.question}`,
        '',
        'ПЕРЕЧЕНЬ ВСЕХ ЧАСТЕЙ СИСТЕМЫ (полный, другого состава в проекте нет):',
        params.inventory,
        '',
        'ПОДРОБНОСТИ ПО ОТОБРАННЫМ ЧАСТЯМ:',
        '',
        renderContext(fragments),
      ].join('\n'),
    },
  ];

  console.log('messages', messages);

  const answer = await params.llm.complete({ model: params.config.answerModel, messages });

  return { answer: answer.trim(), sources: fragments.map((fragment) => fragment.page.path) };
}
