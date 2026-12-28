import type { RagConfig } from '../../config';
import type { CorpusSource } from '../../corpus/load';
import { extractJson } from '../../json';
import { IncompleteResponseError, type Llm } from '../../llm';
import { gateSchema, type Gate } from '../../schemas/chat';
import type { Emit, MissingItem } from '../events';
import { account, materialPages, type ChatState } from '../state';
import type { Sufficiency } from '../sufficiency';
import { contextMessages, promptQuestion } from './budget';
import { isNameCandidate } from './read';

/**
 * Проверка достаточности материала.
 *
 * Шаг существует потому, что раньше решение «материала хватило» принимал
 * молча сборщик контекста: сколько влезло — столько и хватило. Модель потом
 * писала «в этой выборке нет подробностей», и это было честно, но бесполезно:
 * система знала, что ответ неполный, и ничего с этим не делала.
 *
 * Здесь модель отвечает на один вопрос — хватит ли — и, если нет, называет,
 * чего именно не хватает и откуда это взять. Кандидаты проверяются по корпусу:
 * выдуманный путь отбрасывается, иначе добор пройдёт впустую, а читатель
 * увидит уверенное «не нашлось» вместо ответа.
 *
 * Отдаётся не полный текст, а краткие описания: проверка — про наличие
 * сведений, а не про их формулировку, и платить за неё полным контекстом
 * незачем.
 */

const SYSTEM = [
  'Ты проверяешь, хватает ли материала, чтобы ответить на вопрос целиком.',
  'Тебе дают вопрос и краткие описания единиц, которые уже отобраны.',
  '',
  'Верни JSON: {"enough": true|false, "missing": [{"what":"...","candidates":["путь"],"queries":["слова"]}]}',
  '',
  'enough: false — если в описаниях нет сведений, без которых ответ будет уклончивым.',
  'Не отделывайся общими словами: назови нехватку так, чтобы по названию можно было искать.',
  '  Плохо: «недостаточно информации». Хорошо: «команда запуска генерации».',
  '',
  'candidates — пути, откуда эта нехватка восполняется. Бери ТОЛЬКО из перечня',
  'всех единиц проекта ниже. Если нужной единицы в перечне нет — оставь candidates пустым',
  'и заполни queries.',
  '',
  'Если нехватка в теле метода, а путь страницы не подходит, пиши имя через точку:',
  '  "Task.run", "Bench.add". Такое имя будет прочитано из исходника по объявлению.',
  '',
  'queries — слова для поиска, если подходящего пути не видно. Пиши так, как это',
  'называется в документации, а не как спрашивают.',
  '',
  'Если материал достаточен — enough: true и пустой missing. Не выдумывай нехватку:',
  'лишний круг стоит времени, а ответ от него не меняется.',
].join('\n');

/** Краткие описания: проверка не требует полного текста, а он здесь дорог. */
function renderBriefs(state: ChatState, limit: number): string {
  return materialPages(state)
    .slice(0, limit)
    .map((page) => `### ${page.path}\n${page.brief}`)
    .join('\n\n');
}

/** Только существующие пути и имена: выдуманный кандидат — это потраченный круг. */
function existingPaths(items: MissingItem[], source: CorpusSource): MissingItem[] {
  const known = new Set(source.pages.map((page) => page.path));

  return items.map((item) => ({
    ...item,
    candidates: item.candidates
      .map((p) => p.trim())
      .filter((path) => known.has(path) || isNameCandidate(path)),
  }));
}

/** Свежий добор: то, что уже в материале, повторно не запрашивается. */
export function freshMissing(items: MissingItem[], state: ChatState): MissingItem[] {
  const tried = new Set([...state.triedQueries].map((query) => query.trim().toLowerCase()));
  return items.flatMap((item) => {
    const candidates = item.candidates.filter((path) => !state.candidates.has(path.trim()));
    const queries = item.queries
      .map((query) => query.trim())
      .filter((query) => query && !tried.has(query.toLowerCase()));
    return candidates.length || queries.length ? [{ ...item, candidates, queries }] : [];
  });
}

type Assessment = Gate & Sufficiency;

function unknown(
  reason: 'gate_error' | 'invalid_gate_result' | 'contradictory_gate_result',
  gaps: string[] = [],
): Assessment {
  return { status: 'unknown', reason, gaps, enough: false, missing: [] };
}

export function isCancellation(error: unknown): boolean {
  return error instanceof Error && ['AbortError', 'APIUserAbortError'].includes(error.name);
}

export async function checkSufficiency(params: {
  state: ChatState;
  source: CorpusSource;
  inventory: string;
  llm: Llm;
  config: RagConfig;
  round: number;
  emit: Emit;
}): Promise<Assessment> {
  params.emit({ type: 'stage', stage: 'gate', note: 'Проверяю, хватает ли материала' });

  const messages = contextMessages({
    system: SYSTEM,
    question: `Вопрос: ${promptQuestion(params.state)}`,
    blocks: [
      { heading: 'ПЕРЕЧЕНЬ ЕДИНИЦ ПРОЕКТА (может быть сокращён):', text: params.inventory },
      { heading: 'УЖЕ ОТОБРАНО:', text: renderBriefs(params.state, params.config.gateBriefs) },
    ],
    config: params.config,
    model: params.config.routerModel,
  });

  account(params.state, messages);

  let raw: string;
  try {
    raw = await params.llm.complete({
      model: params.config.routerModel,
      json: true,
      messages,
    });
  } catch (error) {
    if (isCancellation(error) || error instanceof IncompleteResponseError) throw error;
    return unknown('gate_error');
  }

  let gate: Gate;
  try {
    gate = gateSchema.parse(extractJson(raw));
  } catch {
    return unknown('invalid_gate_result');
  }

  // Пробелы сохраняем отдельно от плана добора. Отброшенный путь или
  // повторный запрос не отменяют вопроса, на который не хватило ответа.
  const gaps = [...new Set(gate.missing.map((item) => item.what.trim().replace(/\s+/g, ' ')))];
  if (gaps.includes('')) return unknown('invalid_gate_result');
  if (gate.enough)
    return gaps.length
      ? unknown('contradictory_gate_result', gaps)
      : { ...gate, status: 'sufficient', reason: 'gate_sufficient', gaps };

  const missing = freshMissing(existingPaths(gate.missing, params.source), params.state);

  // Отсутствие допустимого следующего шага не доказывает полноту сведений.
  if (!missing.length) {
    const proposed = gate.missing.some(
      (item) => item.candidates.some((path) => path.trim()) || item.queries.some((q) => q.trim()),
    );
    return {
      status: 'insufficient',
      reason: proposed ? 'no_new_candidates' : 'no_next_step',
      gaps,
      enough: false,
      missing: [],
    };
  }
  params.emit({ type: 'missing', round: params.round, items: missing });
  return { status: 'insufficient', reason: 'missing_material', gaps, enough: false, missing };
}
