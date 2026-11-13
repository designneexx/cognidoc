import type { RagConfig } from '../config';
import { renderCatalog, renderInventory, type CorpusSource } from '../corpus/load';
import type { ChatMessage, Llm } from '../llm';
import type { CorpusMap } from '../retrieve/map';
import { buildCallFlow } from '../calls/build';
import { resolveCallRoots } from '../calls/roots';
import type { ChatEvent, Emit } from './events';
import { buildPipeline, wantsCallFlow, wantsPipeline } from './pipeline';
import { checkSufficiency } from './stages/gate';
import { decompose } from './stages/plan';
import { addPaths, searchRound, type SemanticSearch } from './stages/search';
import { writeSections, planSections } from './stages/sections';
import { shapeOf } from './stages/shape';
import { reduceQuestion } from './stages/understand';
import { writeSingle } from './stages/write';
import { createState, materialPages, type ChatState } from './state';

/**
 * Разговор целиком: понять вопрос, найти, проверить, ответить.
 *
 * Здесь же решается то, ради чего этот слой написан: углублённый ответ —
 * не режим, а продолжение того же разговора. Пока материала мало, работает
 * быстрый путь; как только он перестаёт влезать в один вызов или вопрос
 * требует развёрнутого ответа, подключаются разделы. Читатель переключений
 * не делает и ничего не выбирает.
 *
 * Круг ограничен, и это свойство, а не недоделка. Проверка достаточности
 * может вечно находить новую нехватку — тогда ответ не придёт никогда.
 * После второго круга пишется то, что есть, и о нехватке сообщается честно:
 * это лучше, чем третий круг в надежде, что следующая проверка скажет «да».
 */

export type ChatParams = {
  question: string;
  history?: ChatMessage[];
  source: CorpusSource;
  map: CorpusMap;
  llm: Llm;
  config: RagConfig;
  emit: Emit;
  /** Семантический поиск по индексу; без него работает только отбор по словам. */
  semantic?: SemanticSearch;
  /** Проверка отмены: клиент мог закрыть соединение, и звонки модели не нужны. */
  isAlive?: () => boolean;
  /**
   * Исходники проекта по пути: по ним строится дерево вызовов.
   *
   * Без него дерево не строится: документация даёт связи между сущностями,
   * но не порядок исполнения. Читает вызывающий — ядро, у которого может быть
   * не диск, а другой источник файлов.
   */
  readSource?: (relPath: string) => string | undefined;
  /** Все пути исходников: по ним разрешаются одноимённые функции. */
  sourceFiles?: string[];
};

/** Сколько прошлых реплик брать: диалог помогает, история целиком — только дорожает. */
function historyMessages(history: ChatMessage[] | undefined, turns: number): ChatMessage[] {
  return (history ?? []).filter((message) => message.content.trim().length > 0).slice(-turns);
}

/**
 * Круги поиска.
 *
 * Первый — по запросам из разложения вопроса. Дальше — только добор по тому,
 * чего не хватило по мнению проверки: либо названные пути, либо новые слова.
 * Как только проверка сказала «достаточно» — выходим, не тратя лишнего вызова.
 *
 * Завершение цикла без ответа проверки — нормальный исход: второй круг без
 * новых кандидатов и новых слов повторил бы первый и дал бы то же самое.
 */
async function gather(params: {
  state: ChatState;
  source: CorpusSource;
  map: CorpusMap;
  inventory: string;
  llm: Llm;
  config: RagConfig;
  emit: Emit;
  alive: () => boolean;
  semantic?: SemanticSearch;
}): Promise<void> {
  for (let round = 1; round <= params.config.maxRounds; round++) {
    if (!params.alive()) return;

    params.state.rounds = round;

    await searchRound({
      queries: params.state.plan?.queries ?? [],
      source: params.source,
      map: params.map,
      state: params.state,
      emit: params.emit,
      ...(params.semantic ? { semantic: params.semantic } : {}),
    });

    // Проверка достаточности — это вызов модели, и он последний по счёту:
    // на последнем круге её результат уже не на что потратить.
    if (round === params.config.maxRounds) return;

    const gate = await checkSufficiency({
      state: params.state,
      source: params.source,
      inventory: params.inventory,
      llm: params.llm,
      config: params.config,
      round,
      emit: params.emit,
    });

    if (gate.enough || !params.alive()) return;

    const paths = gate.missing.flatMap((item) => item.candidates);
    const queries = gate.missing.flatMap((item) => item.queries);

    if (paths.length === 0 && queries.length === 0) return;

    addPaths({ paths, source: params.source, state: params.state, emit: params.emit });

    params.state.plan = {
      ...(params.state.plan ?? { expects: 'fact', expectsLong: false }),
      queries,
    };
  }
}

export async function runChat(params: ChatParams): Promise<void> {
  const alive = params.isAlive ?? ((): boolean => true);
  const send = (event: ChatEvent): void => {
    if (alive()) params.emit(event);
  };

  const newState = (ask: string, normalised: boolean): ChatState =>
    createState({
      question: params.question,
      ask,
      normalised,
      maxSectionPages: params.config.deepUnitsPerSection,
    });

  try {
    if (params.source.pages.length === 0) {
      send({ type: 'error', message: 'Представление ещё не сгенерировано: отвечать не по чему.' });
      return;
    }

    send({ type: 'stage', stage: 'understand', note: 'Разбираю вопрос' });

    const probe = newState(params.question, false);

    const reduced = await reduceQuestion({
      question: params.question,
      llm: params.llm,
      config: params.config,
      state: probe,
    });

    const questionState = newState(reduced.ask, reduced.normalised);

    // Сжатие уже потратило вызовы: переносим счётчик, иначе расход занижен.
    questionState.calls = probe.calls;
    questionState.chars = probe.chars;

    if (reduced.normalised) {
      send({
        type: 'stage',
        stage: 'understand',
        note: 'Вопрос длиннее окна — сжал до требований',
      });
    }

    send({ type: 'stage', stage: 'plan', note: 'Готовлю поисковые запросы' });

    await decompose({
      state: questionState,
      catalog: renderCatalog(params.source.pages),
      llm: params.llm,
      config: params.config,
    });

    await gather({
      state: questionState,
      source: params.source,
      map: params.map,
      inventory: renderInventory(params.source.pages),
      llm: params.llm,
      config: params.config,
      emit: send,
      alive,
      ...(params.semantic ? { semantic: params.semantic } : {}),
    });

    if (!alive()) return;

    const pages = materialPages(questionState).slice(0, params.config.maxPages);

    /**
     * Граф пайплайна — до письма, а не после.
     *
     * Он строится по отобранному материалу и связям между сущностями, то есть
     * по факту из документации, а не по тексту ответа. Отдать его раньше
     * значит показать читателю порядок работы, пока модель ещё пишет слова:
     * граф отвечает на «что происходит» быстрее, чем это успеет сказать текст.
     */
    if (wantsPipeline(questionState.question, questionState.plan?.expects)) {
      const pipeline = buildPipeline({ pages, allPages: params.source.pages });

      if (pipeline.nodes.length >= 2) {
        send({ type: 'stage', stage: 'write', note: 'Строю граф пайплайна' });
        send({ type: 'pipeline', nodes: pipeline.nodes, edges: pipeline.edges });
      }

    }

    /**
     * Дерево вызовов — своим условием, а не заодно с графом.
     *
     * Граф говорит «из чего состоит система», дерево — «что выполняется по
     * порядку». Совпадение поводов случайно: «что будет при нажатии на кнопку»
     * даёт дерево, но не граф зависимостей. Внутри ветки графа дерево
     * терялось ровно на таких вопросах.
     */
    if (
      params.readSource &&
      params.sourceFiles &&
      wantsCallFlow(questionState.question, questionState.plan?.expects)
    ) {
      send({ type: 'stage', stage: 'write', note: 'Строю дерево вызовов' });
      const flow = buildCallFlow({
        roots: resolveCallRoots(questionState.question, pages, params.readSource),
        files: params.sourceFiles,
        read: params.readSource,
      });

      if (flow.edges.length > 0) {
        send({
          type: 'call-flow',
          nodes: flow.nodes,
          edges: flow.edges,
          roots: flow.roots,
          unresolved: flow.unresolved.length,
        });
      }
    }

    const shape = shapeOf(questionState, pages, params.config);

    if (shape.kind === 'single') {
      const result = await writeSingle({
        state: questionState,
        pages,
        inventory: renderInventory(params.source.pages),
        history: historyMessages(params.history, params.config.historyTurns),
        llm: params.llm,
        config: params.config,
        emit: send,
      });

      send({
        type: 'done',
        sources: pages.map((page) => page.path),
        truncated: result.truncated,
        usage: usageOf(questionState, pages.length),
      });

      return;
    }

    send({ type: 'shape', kind: 'sections', why: shape.why });

    const plan = await planSections({
      state: questionState,
      pages,
      llm: params.llm,
      config: params.config,
      emit: send,
    });

    const sources = await writeSections({
      plan,
      state: questionState,
      source: params.source,
      map: params.map,
      llm: params.llm,
      config: params.config,
      emit: send,
      alive,
    });

    if (!alive()) return;

    send({
      type: 'done',
      sources,
      truncated: [],
      usage: usageOf(questionState, pages.length),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Неизвестная ошибка';
    send({ type: 'error', message });
  }
}

function usageOf(
  state: ChatState,
  pages: number,
): {
  calls: number;
  chars: number;
  pages: number;
  rounds: number;
} {
  return { calls: state.calls, chars: state.chars, pages, rounds: state.rounds };
}
