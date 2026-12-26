import { buildCallFlow } from '../calls/fromDocs';
import { resolveCallRoots } from '../calls/roots';
import type { RagConfig } from '../config';
import { renderCatalog, renderInventory, type CorpusSource } from '../corpus/load';
import { describeFailure, type ChatMessage, type Llm } from '../llm';
import type { CorpusMap } from '../retrieve/map';
import type { ChatEvent, Emit } from './events';
import { buildPipeline, wantsCallFlow, wantsPipeline } from './pipeline';
import { writeAnswerSummary } from './stages/answerSummary';
import { promptQuestion } from './stages/budget';
import { callFlowMessages } from './stages/callFlow';
import { checkSufficiency } from './stages/gate';
import { decompose } from './stages/plan';
import { isNameCandidate, nameOfCandidate, readNames, readNamedSources } from './stages/read';
import { addPaths, searchRound, type SemanticSearch } from './stages/search';
import { writeSections, planSections } from './stages/sections';
import { writeOverview } from './stages/summary';
import { reduceQuestion } from './stages/understand';
import { writeSingle } from './stages/write';
import { createState, materialPages, type ChatState } from './state';

/**
 * Разговор целиком: понять вопрос, найти, проверить, ответить.
 *
 * Обычный чат пишет цельный ответ по исследованному материалу. Разделы
 * включаются только в явно выбранном режиме подробного разбора; объём
 * исходников сам по себе не меняет форму ответа.
 *
 * Круг ограничен, и это свойство, а не недоделка. Проверка достаточности
 * может вечно находить новую нехватку — тогда ответ не придёт никогда.
 * После второго круга пишется то, что есть, и о нехватке сообщается честно:
 * это лучше, чем третий круг в надежде, что следующая проверка скажет «да».
 */

export type ChatParams = {
  question: string;
  history?: ChatMessage[];
  mode?: 'chat' | 'reasoning' | 'full' | 'short';
  source: CorpusSource;
  map: CorpusMap;
  llm: Llm;
  config: RagConfig;
  emit: Emit;
  /** Семантический поиск по индексу; без него работает только отбор по словам. */
  semantic?: SemanticSearch;
  /** Проверка отмены: клиент мог закрыть соединение, и звонки модели не нужны. */
  isAlive?: () => boolean;
  /** Материал уже исследован итеративно, с проверкой исходников и сохранением документов. */
  prepared?: { paths: string[]; rounds: number; calls: number; chars: number; limitation?: string };
};

/** Сколько прошлых реплик брать: диалог помогает, история целиком — только дорожает. */
function historyMessages(history: ChatMessage[] | undefined, turns: number): ChatMessage[] {
  return (history ?? []).filter((message) => message.content.trim().length > 0).slice(-turns);
}

function isCancellation(error: unknown): boolean {
  return error instanceof Error && ['AbortError', 'APIUserAbortError'].includes(error.name);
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
  if (params.prepared?.limitation)
    params = {
      ...params,
      question: `${params.question}\n\nОГРАНИЧЕНИЯ ИССЛЕДОВАНИЯ: ${params.prepared.limitation}`,
    };
  const alive = params.isAlive ?? ((): boolean => true);
  const reasoning = params.mode === 'reasoning' || params.mode === 'full';
  // Исследователь уже сообщил о чтении каждого пути. Повторная передача
  // сохранённого материала ответчику и авторам разделов не читает файл заново.
  const prepared = new Set(params.prepared?.paths);
  const send = (event: ChatEvent): void => {
    if (event.type === 'reading' && prepared.has(event.path)) return;
    if (alive()) params.emit(event);
  };

  const newState = (ask: string, normalised: boolean): ChatState =>
    createState({
      question: params.question,
      ask,
      normalised,
      maxSectionPages: params.prepared
        ? params.source.pages.length
        : params.config.deepUnitsPerSection,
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

    if (params.prepared) {
      questionState.calls += params.prepared.calls;
      questionState.chars += params.prepared.chars;
      questionState.rounds = params.prepared.rounds;
      addPaths({
        paths: params.prepared.paths,
        source: params.source,
        state: questionState,
        emit: send,
      });
    } else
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

    const pages = params.prepared
      ? materialPages(questionState)
      : materialPages(questionState).slice(0, params.config.maxPages);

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
        if (reasoning && functionalNodes.length > 0) {
          const messages = callFlowMessages(
            callTree,
            promptQuestion(questionState),
            params.config,
            params.config.answerModel,
          );
          try {
            if (messages.length)
              explanation = await params.llm.complete({
                model: params.config.answerModel,
                messages,
              });
          } catch (error) {
            if (isCancellation(error)) throw error;
            explanation = '';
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

    if (!reasoning) {
      const result = await writeSingle({
        state: questionState,
        pages,
        source: params.source,
        inventory: renderInventory(params.source.pages),
        history: historyMessages(params.history, params.config.historyTurns),
        llm: params.llm,
        config: params.config,
        mode: params.mode,
        allSelected: !!params.prepared,
        emit: send,
      });

      send({ type: 'answer-done', text: result.text });
      if (!alive()) return;
      if (!result.incomplete) {
        try {
          await writeAnswerSummary({
            question: questionState.ask,
            answer: result.text,
            llm: params.llm,
            config: params.config,
            state: questionState,
            emit: send,
          });
        } catch (error) {
          if (isCancellation(error)) throw error;
          send({ type: 'stage', stage: 'write', note: 'Краткое резюме недоступно; ответ готов' });
        }
      }
      if (!alive()) return;
      send({
        type: 'done',
        sources: pages.map((page) => page.path),
        truncated: result.truncated,
        ...(result.incomplete ? { partial: true } : {}),
        usage: usageOf(questionState, pages.length),
      });

      return;
    }

    send({
      type: 'shape',
      kind: 'sections',
      why: 'Выбран режим подробного разбора по разделам',
    });

    const plan = await planSections({
      state: questionState,
      pages,
      llm: params.llm,
      config: params.config,
      emit: send,
      fallback: true,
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
    if (written.incomplete) {
      send({
        type: 'stage',
        stage: 'write',
        note: 'Сводку пропускаю: один или несколько разделов оборвались на лимите токенов',
      });
    } else {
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
      } catch (error) {
        if (isCancellation(error)) throw error;
        send({ type: 'stage', stage: 'write', note: 'Сводку собрать не удалось' });
      }
    }

    if (!alive()) return;

    send({
      type: 'done',
      sources: written.sources,
      truncated: [],
      ...(written.incomplete ? { partial: true } : {}),
      usage: usageOf(questionState, pages.length),
    });
  } catch (error) {
    if (isCancellation(error)) throw error;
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
