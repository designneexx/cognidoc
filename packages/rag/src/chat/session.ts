import { buildCallFlow } from '../calls/fromDocs';
import { resolveCallRoots } from '../calls/roots';
import type { RagConfig } from '../config';
import { renderCatalog, renderInventory, type CorpusSource } from '../corpus/load';
import { describeFailure, IncompleteResponseError, type ChatMessage, type Llm } from '../llm';
import type { CorpusMap } from '../retrieve/map';
import { Citations } from './citations';
import { diagnosticClaim } from './diagnosis';
import type { ChatEvent, Emit } from './events';
import { buildPipeline, wantsCallFlow, wantsPipeline } from './pipeline';
import { writeAnswerSummary } from './stages/answerSummary';
import { historyMessages, promptQuestion } from './stages/budget';
import { callFlowMessages } from './stages/callFlow';
import { checkSufficiency, isCancellation } from './stages/gate';
import { decompose } from './stages/plan';
import { isNameCandidate, nameOfCandidate, readNames, readNamedSources } from './stages/read';
import { addPaths, searchRound, type SemanticSearch } from './stages/search';
import { writeSections, planSections } from './stages/sections';
import { writeOverview } from './stages/summary';
import { reduceQuestion } from './stages/understand';
import { writeSingle } from './stages/write';
import { createState, materialPages, type ChatState } from './state';
import { limitationOf, type Sufficiency } from './sufficiency';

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
  /** Исходная реплика без истории и служебных инструкций. */
  topic?: string;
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
  prepared?: {
    paths: string[];
    rounds: number;
    calls: number;
    chars: number;
    limitation?: string;
    continuationLimit?: string;
    sufficiency?: Sufficiency;
  };
};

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
}): Promise<Sufficiency | undefined> {
  let previous: string | undefined;
  const gaps = new Set<string>();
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

    // На последнем круге нет бюджета следующего шага. Повторять Gate по тому же
    // набору кратких описаний тоже бессмысленно, даже если изменились веса.
    if (!params.alive()) return;
    const signature = JSON.stringify(
      materialPages(params.state)
        .slice(0, params.config.gateBriefs)
        .map((page) => page.path)
        .sort(),
    );
    if (signature === previous)
      return { status: 'insufficient', reason: 'no_new_material', gaps: [...gaps] };
    if (round === params.config.maxRounds) break;
    previous = signature;

    let gate: Awaited<ReturnType<typeof checkSufficiency>>;
    try {
      gate = await checkSufficiency({
        state: params.state,
        source: params.source,
        inventory: params.inventory,
        llm: params.llm,
        config: params.config,
        round,
        emit: params.emit,
      });
    } catch (error) {
      if (!(error instanceof IncompleteResponseError)) throw error;
      return { status: 'unknown', reason: 'gate_truncated', gaps: [...gaps] };
    }

    if (!params.alive()) return;
    if (gate.status === 'sufficient') return { status: gate.status, reason: gate.reason, gaps: [] };
    for (const gap of gate.gaps) gaps.add(gap);
    if (!gate.missing.length) return { status: gate.status, reason: gate.reason, gaps: [...gaps] };

    const candidates = gate.missing.flatMap((item) => item.candidates);
    const queries = [...new Set(gate.missing.flatMap((item) => item.queries))];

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
  return { status: 'unknown', reason: 'round_limit', gaps: [...gaps] };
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
  // При совпадении с индексом «index.ts» — реальный путь, а не метод класса.
  const known = new Set(params.source.pages.map((page) => page.path));
  const paths = params.candidates.filter((value) => known.has(value));
  const names = params.candidates
    .filter((value) => !known.has(value) && isNameCandidate(value))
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
  const topic = params.topic ?? params.question;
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
  const citations = new Citations();
  if (params.prepared?.continuationLimit) citations.gap(params.prepared.continuationLimit);
  let summaryRejected = false;
  const published: string[] = [];
  const send = (event: ChatEvent): void => {
    if (event.type === 'reading' && prepared.has(event.path)) return;
    if (!alive()) return;
    if (event.type === 'answer-done') published.push(event.text);
    if (event.type === 'section-done') published.push(event.body);
    if (event.type === 'done') {
      const verification = citations.report(published.join('\n'), topic);
      const sources = [...new Set([...event.sources, ...citations.extraPaths])];
      params.emit({
        ...event,
        ...(params.prepared?.continuationLimit && { partial: true }),
        sources,
        usage: { ...event.usage, pages: event.usage.pages + sources.length - event.sources.length },
        ...(verification && { verification }),
      });
    } else if (event.type === 'answer-summary') {
      const checked = citations.check(event.summary);
      if (diagnosticClaim(checked.text) && !published.some((text) => text.includes(checked.text))) {
        summaryRejected = true;
        citations.gap(
          'Сводка содержала новый вывод о дефекте, который не проходил проверку в ответе. Сводка скрыта.',
        );
        return;
      }
      summaryRejected = checked.rejected;
      if (!summaryRejected) params.emit({ ...event, summary: checked.text });
    } else params.emit(event);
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
      citations.verification.assessment =
        params.prepared.sufficiency ??
        (params.prepared.limitation
          ? { status: 'unknown', reason: 'research_incomplete', gaps: [] }
          : { status: 'sufficient', reason: 'research_sufficient', gaps: [] });
    } else {
      citations.verification.assessment = await gather({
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
      const assessment = citations.verification.assessment;
      if (assessment) assessment.questions = assessment.gaps;
    }

    if (!alive() || !citations.verification.assessment) return;
    const limited = citations.verification.limited;
    if (limited) {
      send({
        type: 'stage',
        stage: 'gate',
        note: limitationOf(citations.verification.assessment),
        verification: true,
      });
    }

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
        citations,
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

      if (!alive()) return;
      if (!result.incomplete && !limited) {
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
        ...(limited || result.incomplete || summaryRejected ? { partial: true } : {}),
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
      citations,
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
    if (limited || written.incomplete) {
      send({
        type: 'stage',
        stage: 'write',
        note: limited
          ? 'Сводку пропускаю до подтверждения достаточности источников.'
          : 'Сводку пропускаю, поскольку один или несколько разделов неполны.',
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
      ...(limited || written.incomplete || summaryRejected ? { partial: true } : {}),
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
