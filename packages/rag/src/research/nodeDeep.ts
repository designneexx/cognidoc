import { createHash } from 'node:crypto';
import { combineAbortSignals, type DeepNodeEvent } from '@cognidoc/contracts';
import { addDeepContext, buildDeepNodePlan, prepareDeepNodeResearch } from '@cognidoc/core';
import { abortable } from '../chat/control';
import { getOrResearchNode } from '../index-store/nodeResearch';
import type { NodeProject, NodeRequest } from './nodeDocument';

type DeepRequest = NodeRequest & { version: string; selected: string[]; runId: string };
type Send = (event: DeepNodeEvent) => void;
type Stage = Extract<DeepNodeEvent, { type: 'stage' }>;

function digest(...items: string[]) {
  return createHash('sha256').update(JSON.stringify(items)).digest('hex');
}

/** Короткая команда остановки может прийти раньше запроса со всем выбором.
 * Помним одноразовые идентификаторы, без содержимого статей и запросов. */
function controls() {
  const active = new Map<string, AbortController>();
  const recent = new Map<string, { early: boolean; until: number }>();
  function remember(id: string, early: boolean) {
    recent.delete(id);
    recent.set(id, { early, until: Date.now() + 60_000 });
    for (const [key, value] of recent) {
      if (value.until > Date.now() && recent.size <= 1024) break;
      recent.delete(key);
    }
  }
  return {
    start(id: string) {
      const previous = recent.get(id);
      if (active.has(id) || (previous && !previous.early))
        throw new Error('Этот идентификатор запуска уже использован.');
      const controller = new AbortController();
      active.set(id, controller);
      if (previous?.early) controller.abort();
      return controller.signal;
    },
    stop(id: string) {
      const controller = active.get(id);
      if (controller) controller.abort();
      else if (recent.has(id)) return recent.get(id)!.early;
      else remember(id, true);
      return true;
    },
    finish(id: string, signal: AbortSignal) {
      if (active.get(id)?.signal === signal && active.delete(id)) remember(id, false);
    },
  };
}

export function createDeepNodeDocuments({ index, open, configure }: NodeProject) {
  const runs = controls();

  async function preview({ nodeId, generatedAt }: NodeRequest, signal?: AbortSignal) {
    const { doc, validate } = await open(generatedAt, signal);
    const plan = await addDeepContext(
      buildDeepNodePlan(doc.nodeGraph, nodeId, ''),
      doc.nodeGraph,
      doc.rootDir,
      signal,
    );
    plan.version = digest(
      doc.digest,
      doc.generationId,
      nodeId,
      JSON.stringify(plan.nodes.map((n) => n.id)),
    );
    if (doc.generation?.complete === false)
      plan.limitations.push('При подготовке общего графа часть проекта осталась неисследованной.');
    return { plan, doc, validate };
  }

  async function deep(request: DeepRequest, send: Send, disconnected?: AbortSignal) {
    const { runId, nodeId, version, selected } = request;
    const control = runs.start(runId);
    const insufficient = new Error('Проверка системного разбора не пройдена.');
    const { signal, dispose } = combineAbortSignals(control, disconnected);
    let tokens = 0;
    let collected = '';
    let total = 10;
    const progress = (event: Stage) => {
      if (signal.aborted) return;
      tokens = event.tokens ?? tokens;
      total = event.total;
      send(event);
    };
    try {
      signal.throwIfAborted();
      // Клиент присылает только id. Пути, связи и состав плана берём из активной публикации.
      const { plan, doc, validate } = await abortable(preview(request, signal), signal);
      if (version !== plan.version)
        throw new Error('План устарел. Обновите граф и выберите узлы заново.');
      const { settings, identity } = await abortable(configure(), signal);
      const focus = await prepareDeepNodeResearch({
        rootDir: doc.rootDir,
        graph: doc.nodeGraph,
        fileFingerprints: doc.generation?.fileFingerprints,
        plan,
        selected,
        settings,
        signal,
        progress,
      });
      const key = {
        projectId: index.config.projectId,
        nodeId,
        fingerprint: digest('deep', version, focus.fingerprint, identity),
      };
      const result = await getOrResearchNode(
        index.pool,
        key,
        async () => {
          // Даём core вернуть уже собранные материалы при остановке.
          const answer = await focus.run();
          collected = answer.markdown;
          tokens = answer.tokens;
          if (answer.stopped) runs.stop(runId);
          signal.throwIfAborted();
          if (answer.partial) {
            await abortable(validate(focus), signal);
            throw insufficient;
          }
          send({
            type: 'stage',
            stage: 'saving',
            note: 'Сверяю исходники перед сохранением разбора.',
            step: total,
            total,
            tokens,
          });
          await abortable(validate(focus), signal);
          signal.throwIfAborted();
          // После передачи проверенного документа на запись остановка запоздала.
          runs.finish(runId, control);
          return answer.markdown;
        },
        () =>
          send({
            type: 'stage',
            stage: 'waiting',
            note: 'Такая выборка уже исследуется. Ожидаю результат.',
            step: 1,
            total,
          }),
        signal,
      );
      if (result.cached) await abortable(validate(focus), signal);
      signal.throwIfAborted();
      send({ type: 'done', nodeId, ...result, tokens });
    } catch (error) {
      if (!signal.aborted && error !== insufficient) throw error;
      send({
        type: signal.aborted ? 'stopped' : 'partial',
        nodeId,
        markdown: collected,
        cached: false,
        tokens,
      });
    } finally {
      dispose();
      runs.finish(runId, control);
    }
  }

  return {
    plan: async (request: NodeRequest) => (await preview(request)).plan,
    deep,
    stop: runs.stop,
  };
}
