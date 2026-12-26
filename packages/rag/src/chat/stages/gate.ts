import type { RagConfig } from '../../config';
import type { CorpusSource } from '../../corpus/load';
import { extractJson } from '../../json';
import { IncompleteResponseError, type Llm } from '../../llm';
import { gateSchema, type Gate } from '../../schemas/chat';
import type { Emit, MissingItem } from '../events';
import { account, materialPages, type ChatState } from '../state';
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
    candidates: item.candidates.filter((path) => known.has(path.trim()) || isNameCandidate(path)),
  }));
}

/** Свежий добор: то, что уже в материале, повторно не запрашивается. */
export function freshMissing(items: MissingItem[], state: ChatState): MissingItem[] {
  return items.filter((item) =>
    item.candidates.length > 0
      ? item.candidates.some((path) => !state.candidates.has(path.trim()))
      : item.queries.length > 0,
  );
}

export async function checkSufficiency(params: {
  state: ChatState;
  source: CorpusSource;
  inventory: string;
  llm: Llm;
  config: RagConfig;
  round: number;
  emit: Emit;
}): Promise<Gate> {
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

  let gate: Gate;

  try {
    const raw = await params.llm.complete({
      model: params.config.routerModel,
      json: true,
      messages,
    });

    const parsed = gateSchema.safeParse(extractJson(raw));
    // Не разобралось — считаем, что хватило: добор без плана хуже, чем ответ
    // по тому, что есть. Отказ проверки не должен превращаться в отказ ответа.
    gate = parsed.success ? parsed.data : { enough: true, missing: [] };
  } catch (error) {
    if (error instanceof IncompleteResponseError) throw error;
    gate = { enough: true, missing: [] };
  }

  const missing = freshMissing(existingPaths(gate.missing, params.source), params.state);

  if (!gate.enough && missing.length > 0) {
    params.emit({ type: 'missing', round: params.round, items: missing });
    return { enough: false, missing };
  }

  return { enough: true, missing: [] };
}
