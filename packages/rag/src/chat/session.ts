import { buildCallFlow } from '../calls/fromDocs';
import { resolveCallRoots } from '../calls/roots';
import type { RagConfig } from '../config';
import { renderCatalog, renderInventory, type CorpusSource } from '../corpus/load';
import type { ChatMessage, Llm } from '../llm';
import { describeFailure } from '../llm';
import type { CorpusMap } from '../retrieve/map';
import type { ChatEvent, Emit } from './events';
import { buildPipeline, wantsCallFlow, wantsPipeline } from './pipeline';
import { checkSufficiency } from './stages/gate';
import { decompose } from './stages/plan';
import { isNameCandidate, nameOfCandidate, readNames, readNamedSources } from './stages/read';
import { addPaths, searchRound, type SemanticSearch } from './stages/search';
import { writeSections, planSections } from './stages/sections';
import { shapeOf } from './stages/shape';
import { writeOverview } from './stages/summary';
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
  mode?: 'full' | 'short';
  source: CorpusSource;
  map: CorpusMap;
  llm: Llm;
  config: RagConfig;
  emit: Emit;
  /** Семантический поиск по индексу; без него работает только отбор по словам. */
  semantic?: SemanticSearch;
  /** Проверка отмены: клиент мог закрыть соединение, и звонки модели не нужны. */
  isAlive?: () => boolean;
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

    const candidates = gate.missing.flatMap((item) => item.candidates);
    const queries = gate.missing.flatMap((item) => item.queries);

    if (candidates.length === 0 && queries.length === 0) return;

    collectMissing({
      candidates,
      source: params.source,
      state: params.state,
      emit: params.emit,
    });

    params.state.plan = {
      ...(params.state.plan ?? { expects: 'fact', expectsLong: false }),
      queries,
    };
  }
}

/**
 * Добор по проверке достаточности: пути и имена — разными путями.
 *
 * Путь ведёт на страницу: описание и исходник файла. Имя (`Task.run`) ведёт
 * на участок по объявлению — то, чего в описании страницы нет вовсе. Смешивать
 * их нельзя: поиск по имени файла бессмыслен, а страница по имени метода
 * не находится.
 */
function collectMissing(params: {
  candidates: string[];
  source: CorpusSource;
  state: ChatState;
  emit: Emit;
}): void {
  const paths = params.candidates.filter((value) => !isNameCandidate(value));
  const names = params.candidates
    .filter((value) => isNameCandidate(value))
    .flatMap((value) => nameOfCandidate(value) ?? []);

  addPaths({ paths, source: params.source, state: params.state, emit: params.emit });

  if (names.length > 0) {
    readNames({
      names,
      source: params.source,
      state: params.state,
      emit: params.emit,
      origin: 'по нехватке материала',
    });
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

    /**
     * Добор по именам из вопроса — после поиска и до выбора формы ответа.
     *
     * Поиск идёт по назначению, а `Bench.run()` в назначении не упомянут:
     * страница могла не найтись вовсе. Здесь имя даёт участок файла, и он
     * попадает в материал наравне с найденными страницами.
     */
    readNamedSources({
      question: questionState.question,
      source: params.source,
      state: questionState,
      emit: send,
    });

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
    if (wantsCallFlow(questionState.question, questionState.plan?.expects)) {
      send({ type: 'stage', stage: 'write', note: 'Строю дерево вызовов' });
      const flow = buildCallFlow({
        pages: params.source.pages,
        roots: resolveCallRoots(questionState.question, pages),
      });

      if (flow.edges.length > 0) {
        const functionalKinds = new Set(['класс', 'объект с методами', 'объект с функциями']);
        const functionalNodes = flow.nodes
          .filter(
            (node) => node.kind === 'function' || functionalKinds.has(node.rawKind.toLowerCase()),
          )
          .map((node) => ({
            id: node.id,
            name: node.name,
            label: node.label?.trim() || node.name,
          }));
        const functionalNodeIds = new Set(functionalNodes.map((node) => node.id));
        const callTree = {
          nodes: functionalNodes,
          edges: flow.edges.filter(
            (edge) => functionalNodeIds.has(edge.source) && functionalNodeIds.has(edge.target),
          ),
          roots: flow.roots.filter((root) => functionalNodeIds.has(root)),
        };

        let explanation = '';
        if (functionalNodes.length > 0) {
          const sourceText = JSON.stringify(callTree, null, 2);
          try {
            explanation = await params.llm.complete({
              model: params.config.answerModel,
              messages: [
                {
                  role: 'system',
                  content: [
                    'Тебе будет предоставлено дерево вызовов, каждый узел содержит:',
                    'label - краткое описание какой функционал выполняет узел;',
                    'name - название узла в коде.',
                    'Составь общую картину того, что произошло, учитывай также и само дерево - ',
                    'что произошло пошагово за следующее событие:',
                    questionState.question,
                    '',
                    'Не повторяй названия узлов, методов, функций, параметр, только восстанови что произошло за событие.',
                    'Постарайся упростить текст перед ответом',
                  ].join('\n'),
                },
                { role: 'user', content: sourceText },
              ],
            });
          } catch {
            explanation = sourceText;
          }
        }

        send({
          type: 'call-flow',
          nodes: flow.nodes,
          edges: flow.edges,
          roots: flow.roots,
          truncated: flow.truncated,
          explanation,
        });
      }
    }

    /**
     * Режим «Спроси Вики» отвечает разделами всегда.
     *
     * Прежде форма зависела от объёма материала, и на небольшом вопросе
     * читатель получал один поток без разделов и без сводки. Теперь разделы —
     * свойство режима, а не следствие размера: сводка впереди и разбор ниже
     * выглядят одинаково независимо от того, сколько нашлось.
     *
     * «Коротко» и вызовы без режима не тронуты: первый по-прежнему отвечает
     * одним вызовом, второй выбирает форму по материалу.
     */
    const shape =
      params.mode === 'short'
        ? {
            kind: 'single' as const,
            why: 'режим «Спроси Вики (коротко)» ограничивает ответ одним вызовом',
          }
        : params.mode === 'full'
          ? { kind: 'sections' as const, why: 'режим «Спроси Вики» отвечает разделами' }
          : shapeOf(questionState, pages, params.config);

    if (shape.kind === 'single') {
      const result = await writeSingle({
        state: questionState,
        pages,
        source: params.source,
        inventory: renderInventory(params.source.pages),
        history: historyMessages(params.history, params.config.historyTurns),
        llm: params.llm,
        config: params.config,
        mode: params.mode,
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
      fallback: params.mode === 'full',
    });

    const written = await writeSections({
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

    /**
     * Сводка идёт после разделов, а показывается перед ними.
     *
     * Суммировать можно только готовое, поэтому её нельзя отдать первой по
     * времени. Порядок на экране задаёт фронт: сводка встаёт над списком
     * разделов, как только приходит. Если сводка не получилась, ответ всё
     * равно полный — разделы уже написаны и отданы.
     */
    try {
      await writeOverview({
        question: questionState.question,
        ask: questionState.ask,
        thesis: plan.thesis,
        sections: written.sections,
        llm: params.llm,
        config: params.config,
        state: questionState,
        emit: send,
      });
    } catch {
      send({ type: 'stage', stage: 'write', note: 'Сводку собрать не удалось' });
    }

    if (!alive()) return;

    send({
      type: 'done',
      sources: written.sources,
      truncated: [],
      usage: usageOf(questionState, pages.length),
    });
  } catch (error) {
    // Сырой отказ провайдера о переполнении окна читателю ничего не говорит,
    // поэтому заменяется фразой, по которой видно, какой параметр менять.
    send({ type: 'error', message: describeFailure(error) });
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
