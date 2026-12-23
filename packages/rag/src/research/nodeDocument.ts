import { createHash, randomUUID } from 'node:crypto';
import { loadProjectConfig } from '@cognidoc/config';
import type { CoreSettings } from '@cognidoc/contracts';
import { NODE_RESEARCH_VERSION, prepareNodeFocus, researchNode } from '@cognidoc/core';
import { abortable } from '../chat/control';
import { parseDocumentation } from '../corpus/load';
import { resolveSourceRoot } from '../corpus/root';
import type { DocIndex } from '../index-store';
import { getOrResearchNode } from '../index-store/nodeResearch';
import { createDeepNodeDocuments } from './nodeDeep';

export type NodeRequest = { nodeId: string; generatedAt: string };
type Step = { type: 'stage'; stage: string; note: string; step: number; total: number };
export type NodeEvent =
  | Step
  | { type: 'done'; nodeId: string; markdown: string; cached: boolean }
  | { type: 'error'; message: string };
type Send = (event: NodeEvent) => void;
type Flight = {
  history: Step[];
  listeners: Set<Send>;
  result: Promise<{ markdown: string; cached: boolean }>;
};
const total = 10;
const status = (stage: string, note: string, step: number): Step => ({
  type: 'stage',
  stage,
  note,
  step,
  total,
});

/** В одном снимке десятки мегабайт. Между выборами храним только нужную часть,
 * при смене строки публикации перечитываем её вместе со всеми связями. */
function projectSnapshot(index: DocIndex, projectDir: string) {
  async function read() {
    const stored = await index.documentation();
    if (!stored) throw new Error('В базе пока нет документации проекта.');
    const doc = parseDocumentation(stored.content);
    if (!doc.nodeGraph || doc.nodeGraph.version !== 1 || doc.generation?.dryRun)
      throw new Error('Для исследования нужен опубликованный граф проекта с --node-graph.');
    return {
      generationId: stored.generation,
      digest: createHash('sha256').update(stored.content).digest('hex'),
      generatedAt: doc.generatedAt,
      rootDir: resolveSourceRoot(projectDir, doc).root,
      generation: doc.generation,
      nodeGraph: doc.nodeGraph,
    };
  }
  let snapshot: { revision: string; data: ReturnType<typeof read> } | undefined;
  return async () => {
    const revision = await index.documentationRevision?.();
    if (!revision) return read();
    if (revision === snapshot?.revision) return snapshot.data;
    const data = read();
    snapshot = { revision, data };
    try {
      return await data;
    } catch (error) {
      if (snapshot?.data === data) snapshot = undefined;
      throw error;
    }
  };
}

function nodeProject(index: DocIndex, projectDir: string, provided?: CoreSettings) {
  const namespace = randomUUID();
  const snapshot = projectSnapshot(index, projectDir);

  async function open(generatedAt: string, signal?: AbortSignal) {
    const doc = await snapshot();
    signal?.throwIfAborted();
    if (doc.generatedAt !== generatedAt)
      throw new Error('Граф проекта изменился. Обновите документацию и выберите узел заново.');
    async function validate(focus: { current(): Promise<boolean> }) {
      const current = await snapshot();
      if (
        current.generationId !== doc.generationId ||
        current.digest !== doc.digest ||
        !(await focus.current())
      )
        throw new Error(
          'Во время исследования изменились исходники или граф. Обновите данные и повторите выбор.',
        );
    }
    return { doc, validate };
  }

  async function configure() {
    const settings =
      provided ?? (await loadProjectConfig({ start: projectDir })).settings.core ?? {};
    const transport = settings.customLlm ?? settings.llm;
    const providerKey = transport?.nodeResearchKey;
    return {
      settings,
      identity: transport
        ? (typeof providerKey === 'string' && providerKey.trim()) || namespace
        : '',
    };
  }
  return { index, open, configure };
}

export type NodeProject = ReturnType<typeof nodeProject>;

/** Обычное исследование принадлежит узлу. Переподключение получает
 * уже пройденные шаги, а уход со страницы не отменяет запись для других читателей. */
export function createNodeDocuments(index: DocIndex, projectDir: string, provided?: CoreSettings) {
  const active = new Map<string, Flight>();
  const project = nodeProject(index, projectDir, provided);
  async function documentNode(
    { nodeId, generatedAt }: NodeRequest,
    send: Send,
    disconnected?: AbortSignal,
  ): Promise<void> {
    send(status('start', 'Проверяю актуальность графа проекта.', 1));
    const { doc, validate } = await project.open(generatedAt, disconnected);
    const { settings, identity } = await project.configure();
    send(status('sources', 'Сверяю исходники узла, его потребителей, зависимостей и тестов.', 2));
    const focus = await prepareNodeFocus({
      rootDir: doc.rootDir,
      graph: doc.nodeGraph,
      nodeId,
      settings,
      fileFingerprints: doc.generation?.fileFingerprints,
    });
    disconnected?.throwIfAborted();
    // Включаем и граф, и публикацию. Перезапись с тем же generatedAt может менять связи.
    const fingerprint = createHash('sha256')
      .update(doc.digest)
      .update(
        JSON.stringify([
          NODE_RESEARCH_VERSION,
          doc.generationId,
          nodeId,
          focus.fingerprint,
          identity,
        ]),
      )
      .digest('hex');
    const key = { projectId: index.config.projectId, nodeId, fingerprint };
    let flight = active.get(fingerprint);
    if (!flight) {
      const history: Step[] = [];
      const listeners = new Set<Send>();
      const emit = (event: Step) => {
        history.push(event);
        for (const subscriber of listeners) subscriber(event);
      };
      const result = Promise.resolve().then(() =>
        getOrResearchNode(
          index.pool,
          key,
          async () => {
            emit(
              status(
                'context',
                'Восстанавливаю связи по коду. Файлов в выборке — ' + focus.fileCount + '.',
                3,
              ),
            );
            const { node, context, limits, contract } = focus.materialize();
            const signal = AbortSignal.timeout(30 * 60_000);
            const article = await abortable(
              researchNode({
                node,
                context,
                contract,
                settings,
                signal,
                progress: (stage, note, step) => emit(status(stage, note, step + 3)),
              }),
              signal,
            );
            emit(status('saving', 'Проверяю версию исходников перед записью в PostgreSQL.', 10));
            await validate(focus);
            const bounds = [...limits];
            const selected = doc.nodeGraph.nodes.find((n) => n.id === nodeId);
            if (
              selected &&
              (selected.fromLine !== node.fromLine || selected.toLine !== node.toLine)
            )
              bounds.unshift(
                'Строки в графе устарели. Актуальный диапазон — ' +
                  node.fromLine +
                  '–' +
                  node.toLine +
                  '.',
              );
            if (doc.generation?.complete === false)
              bounds.push('При подготовке общего графа часть проекта осталась неисследованной.');
            return article + '\n\n> ' + bounds.join(' ');
          },
          () =>
            emit(status('waiting', 'Этот узел уже исследуется на сервере. Ожидаю документ.', 3)),
        ),
      );
      flight = { history, listeners, result };
      active.set(fingerprint, flight);
      const remove = () => active.delete(fingerprint);
      void result.then(remove, remove);
    }
    for (const previous of flight.history) send(previous);
    flight.listeners.add(send);
    try {
      const answer = await abortable(flight.result, disconnected);
      if (answer.cached) await validate(focus);
      disconnected?.throwIfAborted();
      send({ type: 'done', nodeId, ...answer });
    } finally {
      flight.listeners.delete(send);
    }
  }
  return Object.assign(documentNode, createDeepNodeDocuments(project));
}
