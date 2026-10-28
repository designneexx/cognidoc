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
  'Отвечай ТОЛЬКО по приведённым ниже страницам документации.',
  'Если ответа в них нет — так и скажи прямо и назови, чего не хватает;',
  'не достраивай недостающее по общим соображениям о программировании.',
  'Ссылайся на источники, упоминая путь страницы в обратных кавычках.',
  'Отвечай по-русски, markdown-ом, коротко и по существу: сначала ответ, потом детали.',
].join(' ');

type Fragment = { page: CorpusPage; text: string };

/**
 * Набирает страницы в пределах бюджета.
 *
 * Потолок на страницу обязателен: без него одна крупная страница занимает весь
 * контекст, остальные выбранные не попадают в него вовсе, а читатель видит
 * уверенный ответ по одному источнику и не знает, что остальные были отброшены.
 */
function fitToBudget(pages: CorpusPage[], budget: number): Fragment[] {
  const perPage = Math.max(Math.floor(budget / Math.max(pages.length, 1)), 4_000);
  const fragments: Fragment[] = [];
  let left = budget;

  for (const page of pages) {
    if (left <= 0) break;

    const limit = Math.min(perPage, left);
    const text =
      page.text.length <= limit ? page.text : `${page.text.slice(0, limit)}\n…[страница обрезана]`;

    fragments.push({ page, text });
    left -= text.length;
  }

  return fragments;
}

function renderContext(fragments: Fragment[]): string {
  return fragments
    .map((fragment) => `### Страница \`${fragment.page.path}\`\n\n${fragment.text}`)
    .join('\n\n---\n\n');
}

function historyMessages(
  history: ChatMessage[] | undefined,
  turns: number,
): ChatMessage[] {
  return (history ?? []).slice(-turns);
}

export type Answer = {
  answer: string;
  /** Пути страниц, которые реально попали в контекст. */
  sources: string[];
};

export async function answerQuestion(params: {
  question: string;
  pages: CorpusPage[];
  history?: ChatMessage[];
  llm: Llm;
  config: RagConfig;
}): Promise<Answer> {
  const fragments = fitToBudget(params.pages, params.config.contextCharBudget);

  const messages: ChatMessage[] = [
    { role: 'system', content: SYSTEM },
    ...historyMessages(params.history, params.config.historyTurns),
    {
      role: 'user',
      content: `Вопрос: ${params.question}\n\nСтраницы документации:\n\n${renderContext(fragments)}`,
    },
  ];

  const answer = await params.llm.complete({ model: params.config.answerModel, messages });

  return { answer: answer.trim(), sources: fragments.map((fragment) => fragment.page.path) };
}
