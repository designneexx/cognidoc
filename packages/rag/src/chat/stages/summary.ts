import type { RagConfig } from '../../config';
import { contextCharsOf } from '../../config';
import type { ChatMessage, Llm } from '../../llm';
import { allocateByNeed, truncate } from '../../retrieve/budget';
import type { Emit } from '../events';
import { account, type ChatState } from '../state';
import { contextMessages } from './budget';

/**
 * Сводка разбора.
 *
 * Идёт перед разделами и отвечает на исходный вопрос целиком. Раздел этого
 * сделать не может по построению: он видит свой набор единиц, а не весь
 * разбор. Поэтому сводка пишется отдельным вызовом по всем готовым разделам —
 * и только после них, иначе суммировать было бы нечего.
 */

/**
 * Готовый раздел: то, что уже написано и отдано читателю.
 *
 * `body` — подробности без сути: суть уже отделена для карточки, и сводке
 * нужнее подробности, чем повтор той же выжимки.
 */
export type WrittenSection = {
  index: number;
  title: string;
  question: string;
  summary: string;
  body: string;
  paths: string[];
};

/** Потолок материала сводки: это обзор, а не второй разбор. */
const MAX_MATERIAL_CHARS = 24_000;

/** Меньше этого раздел не урезаем: обрывок всё же лучше пропуска. */
const MIN_SECTION_SHARE = 600;

const SYSTEM = [
  'Ты пишешь краткую сводку разбора по проекту.',
  '',
  'Сводка стоит перед разделами: читатель должен получить ответ на свой вопрос',
  'здесь, а подробности найти ниже. Поэтому она отвечает на ВОПРОС ЦЕЛИКОМ,',
  'а не пересказывает разделы по очереди.',
  '',
  'ПРАВИЛА:',
  '- только факты из разделов. Чего в них нет — того ты не утверждаешь;',
  '- без вводных («в этом разборе», «как видно»), без рассказа о процессе',
  '  и о том, как ты писал;',
  '- не повторяй разделы дословно и не пересказывай их по одному;',
  '- называй пути и имена из разделов там, где это уточняет ответ;',
  '- сухо и конкретно: ключевые выводы, связи, числа;',
  '- 3–6 предложений или столько же коротких пунктов, не больше 900 знаков;',
  '- markdown без заголовка первого уровня.',
].join('\n');

/** Бюджет материала: каждому разделу достаётся доля, пустых долей нет. */
function materialBudget(config: RagConfig, count: number): number {
  const physical = contextCharsOf(config, config.heavyModel);
  const wanted = Math.max(MIN_SECTION_SHARE * count, Math.min(MAX_MATERIAL_CHARS, physical));

  // Минимум на раздел не должен обходить окно: иначе на маленькой модели
  // сводка получала материала больше, чем провайдер готов принять.
  return Number.isFinite(physical) ? Math.min(wanted, physical) : wanted;
}

/**
 * Материал сводки: все разделы, ни один не выброшен.
 *
 * Доли распределяются по потребности, поэтому короткий раздел попадает
 * целиком, а длинный обрезается — но присутствует. Пропустить раздел значит
 * потерять тему, о которой он был, и сводка перестала бы быть сводкой.
 */
function renderMaterial(
  sections: WrittenSection[],
  budget: number,
): { text: string; truncated: string[] } {
  const needs = sections.map((section) => section.body.length + section.summary.length + 200);
  const headers = sections.map(
    (section) => `## ${section.title}\nВопрос раздела: ${section.question}\n\n`,
  );
  const overhead = headers.reduce((total, header) => total + header.length + 2, 0);
  const limits = allocateByNeed(needs, Math.max(0, budget - overhead));
  const truncated: string[] = [];

  const parts = sections.map((section, index) => {
    const text = section.body.trim() || section.summary;
    const piece = truncate(text, limits[index] ?? 0);

    if (piece.length < text.length) truncated.push(section.title);

    return headers[index] + piece;
  });

  return { text: parts.join('\n\n'), truncated };
}

/**
 * Вопрос, по которому строится сводка.
 *
 * Исходный берётся целиком, пока он влезает в окно: сводка отвечает читателю,
 * а не поисковому запросу. Для очень длинного вопроса берётся `ask` — сжатие,
 * сделанное до разбора, — потому что оно сохраняет требования, в отличие
 * от простого обрезания.
 */
function questionFor(question: string, ask: string, config: RagConfig): string {
  if (question.length <= config.deepQuestionChars) return question;
  if (ask.trim().length > 0) return `${ask}\n\n(исходный запрос был длиннее окна и приведён выше)`;

  return question.slice(0, config.deepQuestionChars);
}

function summaryMessages(params: {
  question: string;
  ask: string;
  thesis: string;
  sections: WrittenSection[];
  config: RagConfig;
}): { messages: ChatMessage[]; truncated: string[] } {
  let truncated: string[] = [];
  const messages = contextMessages({
    system: SYSTEM,
    question: `ВОПРОС ЧИТАТЕЛЯ: ${questionFor(params.question, params.ask, params.config)}`,
    config: params.config,
    model: params.config.heavyModel,
    blocks: [
      { heading: 'ЧТО УСТАНАВЛИВАЕТ РАЗБОР:', text: params.thesis },
      {
        heading: `РАЗДЕЛЫ РАЗБОРА (все, ${params.sections.length}):`,
        text: params.sections.map((section) => section.body || section.summary).join('\n'),
        render: (limit) => {
          const material = renderMaterial(
            params.sections,
            Math.min(limit, materialBudget(params.config, params.sections.length)),
          );
          truncated = material.truncated;
          return material.text;
        },
      },
    ],
  });
  return { messages, truncated };
}

/** Сводка по всем разделам: текст и событие, чтобы фронт поставил её первой. */
export async function writeOverview(params: {
  question: string;
  /** Сжатие длинного вопроса: сохраняет требования, в отличие от обрезки. */
  ask: string;
  thesis: string;
  sections: WrittenSection[];
  llm: Llm;
  config: RagConfig;
  state: ChatState;
  emit: Emit;
}): Promise<string> {
  if (params.sections.length === 0) return '';

  params.emit({ type: 'stage', stage: 'write', note: 'Собираю сводку по всем разделам' });

  const { messages, truncated } = summaryMessages({
    question: params.question,
    ask: params.ask,
    thesis: params.thesis,
    sections: params.sections,
    config: params.config,
  });

  account(params.state, messages);

  const summary = (await params.llm.complete({ model: params.config.heavyModel, messages })).trim();

  params.emit({ type: 'answer-summary', summary, truncated });

  return summary;
}
