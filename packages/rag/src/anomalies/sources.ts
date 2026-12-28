import { createHash } from 'node:crypto';
import type {
  AnomalyEvidence,
  AnomalyReport,
  AnomalySignal,
  AtomicNode,
  NodeGraph,
} from '@cognidoc/contracts';
import { readResearchFile, type ReadFile } from '../research/files';

export class StaleSignal extends Error {
  constructor() {
    super('Версия графа или исходников изменилась. Обновите публикацию и выберите сигнал заново.');
  }
}
export type Checked = AnomalyReport['evidence'][number];

export function manualSignal(graph: NodeGraph, id: string): AnomalySignal | undefined {
  const n = graph.nodes.find(
    (node) => node.id === id && node.projectId === graph.projectId && !node.external,
  );
  if (!n || n.kind === 'настройка') return;
  return {
    id: 'node:' + id,
    kind: 'manual',
    basis: 'usage',
    title: 'Проверка гипотезы · ' + n.name,
    observation: 'Опишите проверяемое поведение узла и условия, при которых оно проявляется.',
    expectation: 'Для вывода о дефекте укажите действующее требование для этого случая.',
    alternatives: [],
    missing: [],
    evidence: [
      {
        id: createHash('sha256')
          .update(JSON.stringify([n.projectId, n.id, n.hash]))
          .digest('hex')
          .slice(0, 32),
        projectId: n.projectId,
        nodeId: n.id,
        relPath: n.relPath,
        fromLine: n.fromLine,
        toLine: n.toLine,
        fingerprint: n.hash,
        excerpt: '',
        role: 'observation',
      },
    ],
  };
}

export function investigationSources(
  root: string,
  graph: NodeGraph,
  hashes: Record<string, string>,
  candidate: AnomalySignal,
  signal: AbortSignal,
) {
  const nodes = new Map(graph.nodes.map((n) => [n.id, n]));
  const focus = new Set(candidate.evidence.map((e) => e.nodeId));
  const files = new Map<string, ReadFile | undefined>();
  const evidence: Checked[] = [];
  let shortened = candidate.limited ?? false;
  async function read(path: string) {
    signal.throwIfAborted();
    if (files.has(path)) return files.get(path);
    const file = await readResearchFile(root, path, signal).catch(() => undefined);
    signal.throwIfAborted();
    if (file && (file.changedDuring || (hashes[path] && hashes[path] !== file.fingerprint)))
      throw new StaleSignal();
    files.set(path, file);
    return file;
  }

  async function check(item: AnomalyEvidence) {
    const { nodeId, relPath, fromLine, toLine, fingerprint, projectId } = item;
    const node = nodes.get(nodeId);
    if (
      !node ||
      node.relPath !== relPath ||
      node.projectId !== projectId ||
      node.hash !== fingerprint ||
      !Number.isInteger(fromLine) ||
      !Number.isInteger(toLine) ||
      fromLine < node.fromLine ||
      toLine > node.toLine ||
      fromLine > toLine ||
      fromLine < 1
    )
      throw new StaleSignal();
    // Внешний снимок не даёт права открывать одноимённый локальный путь.
    if (node.external || projectId !== graph.projectId || !hashes[relPath])
      return { ...item, freshness: 'unknown' as const };
    const source = await read(relPath);
    if (!source) return { ...item, freshness: 'unavailable' as const };
    const lines = source.text.split('\n');
    const actual = lines.slice(fromLine - 1, toLine).join('\n');
    if (toLine > lines.length || !actual.trim() || (item.excerpt && !actual.includes(item.excerpt)))
      throw new StaleSignal();
    const limit = focus.has(nodeId) ? 12000 : 2500;
    if (node.incomplete || actual.length > limit) shortened = true;
    return {
      ...item,
      // В графе хранится только превью. Для расследования возвращаем сам диапазон.
      excerpt: actual.slice(0, limit),
      freshness: 'current' as const,
    };
  }

  // Тест — подсказка о намерении. Наличие теста в графе не доказывает его запуск.
  const adjacent = new Map<string, AtomicNode>();
  const add = (id: string, range?: { fromLine: number; toLine: number; relPath: string }) => {
    const n = nodes.get(id);
    const key = range ? JSON.stringify([id, range.fromLine, range.toLine]) : id;
    if (
      n &&
      !n.external &&
      n.projectId === graph.projectId &&
      !focus.has(id) &&
      !n.incomplete &&
      (range
        ? n.relPath === range.relPath && range.fromLine >= n.fromLine && range.toLine <= n.toLine
        : n.kind !== 'файл' && !n.test) &&
      !adjacent.has(key) &&
      adjacent.size < 12
    )
      adjacent.set(
        key,
        range ? { ...n, fromLine: range.fromLine, toLine: range.toLine, test: true } : n,
      );
  };
  for (const link of graph.testLinks ?? [])
    if (focus.has(link.productionId)) add(link.testId, link);
  for (const edge of graph.explicit) {
    if (edge.kind !== 'calls' || !edge.to || edge.status !== 'resolved') continue;
    if (focus.has(edge.to)) add(edge.from);
    if (focus.has(edge.from)) add(edge.to);
  }
  const options = [...adjacent.values()];
  const catalog = options.map((n, i) => ({
    id: 'N' + (i + 1),
    path: n.relPath,
    name: n.name,
    test: !!n.test,
  }));
  const tried = new Set<string>();
  return {
    get shortened() {
      return shortened;
    },
    evidence,
    get catalog() {
      return catalog.filter((n) => !tried.has(n.id));
    },
    async initial() {
      for (const item of candidate.evidence) evidence.push(await check(item));
    },
    async extend(ids: string[]) {
      let added = 0;
      for (const id of ids) {
        if (tried.has(id) || tried.size >= 6) continue;
        const n = options[catalog.findIndex((x) => x.id === id)];
        if (!n || !hashes[n.relPath]) continue;
        tried.add(id);
        const extra = await check({
          id: createHash('sha256')
            .update(JSON.stringify([n.projectId, n.id, n.hash, n.fromLine, n.toLine]))
            .digest('hex')
            .slice(0, 32),
          nodeId: n.id,
          relPath: n.relPath,
          projectId: n.projectId,
          fingerprint: n.hash,
          fromLine: n.fromLine,
          toLine: n.toLine,
          role: n.test ? 'expectation' : 'context',
          excerpt: '',
        });
        evidence.push(extra);
        if (extra.freshness === 'current') added++;
      }
      return added;
    },
    async recheck() {
      for (const [path, initial] of files) {
        const current = await readResearchFile(root, path, signal).catch(() => undefined);
        signal.throwIfAborted();
        if (current?.changedDuring || current?.fingerprint !== initial?.fingerprint)
          throw new StaleSignal();
      }
    },
  };
}
