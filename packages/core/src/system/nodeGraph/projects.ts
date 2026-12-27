import { readFile, stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import type { AtomicNode, NodeEvidence, NodeGraph } from '@cognidoc/contracts';
import { isReadableSelectedPath } from '../being/fsScanner';
import { createFingerprint } from '../io/snapshots';
import { fileFingerprint } from '../orchestration/generation';
import type { RunContext } from '../orchestration/run/context';

type Sources = { nodes: AtomicNode[]; snippets: Map<string, string> };

/** Снимок даёт только сведения о самом соседе. Не обходим ссылки транзитивно. */
function importGraph(
  text: string,
  projectId: string,
  ids: Set<string>,
): { nodes: AtomicNode[]; interfaces: NodeEvidence[]; partial: boolean } {
  const parsed = JSON.parse(text);
  const graph: NodeGraph = parsed?.nodeGraph ?? parsed;
  if (
    graph?.version !== 1 ||
    graph.projectId !== projectId ||
    !Array.isArray(graph.nodes) ||
    parsed.generation?.dryRun
  )
    throw new Error('Несовместимый снимок');
  const local = new Set<string>();
  const nodes: AtomicNode[] = [];
  for (const item of graph.nodes) {
    if (item.external) continue;
    const { id, relPath, name, kind, fromLine, toLine, declaration, hash, incomplete } = item;
    if (
      item.projectId !== projectId ||
      [id, relPath, name, kind, declaration, hash].some((field) => typeof field !== 'string') ||
      !id ||
      !relPath ||
      !Number.isSafeInteger(fromLine) ||
      !Number.isSafeInteger(toLine) ||
      fromLine < 1 ||
      toLine < fromLine ||
      ids.has(id) ||
      local.has(id)
    )
      throw new Error('Некорректный узел');
    local.add(id);
    nodes.push({
      id,
      projectId,
      relPath,
      name,
      kind,
      fromLine,
      toLine,
      declaration,
      hash,
      incomplete: Boolean(incomplete),
      external: true,
    });
  }
  const interfaces = (graph.interfaces ?? []).filter(
    (e) =>
      e &&
      local.has(e.nodeId) &&
      e.projectId === projectId &&
      [e.detail, e.method, e.excerpt, e.relPath].every((field) => typeof field === 'string') &&
      Number.isSafeInteger(e.fromLine) &&
      Number.isSafeInteger(e.toLine),
  );
  const exposed = new Set(interfaces.map((entry) => entry.nodeId));
  return {
    nodes: nodes.filter((node) => exposed.has(node.id)),
    interfaces,
    partial: parsed.generation?.complete === false,
  };
}

export async function loadProjects(
  run: Pick<RunContext, 'config' | 'generation' | 'being' | 'failures'>,
  projectId: string,
  sources: Sources,
  limitations: string[],
): Promise<NodeEvidence[]> {
  const projects = run.config.nodeOptions?.projects ?? [];
  if (!projects.length) return [];
  const ids = new Set(sources.nodes.map((n) => n.id));
  const system = new Set([projectId]);
  const external: NodeEvidence[] = [];
  const fingerprints: string[] = [];
  for (const peer of projects) {
    if (system.has(peer.projectId))
      throw new Error('Повтор projectId в core.nodeGraph: ' + peer.projectId);
    system.add(peer.projectId);
    const inputs = [
      ...(peer.graph ? [{ path: peer.graph, graph: true }] : []),
      ...new Set(peer.contracts ?? []),
    ].map((value) => (typeof value === 'string' ? { path: value, graph: false } : value));
    if (!inputs.length) {
      limitations.push(peer.projectId + ' — нет доступного снимка или контракта.');
      run.failures.push('node: missing project inputs');
    }
    for (const input of inputs) {
      const path = resolve(run.being.rootDir, input.path);
      const relPath = basename(path);
      try {
        if (!isReadableSelectedPath(relPath)) throw new Error('Неподходящий источник');
        const meta = await stat(path);
        if (
          !meta.isFile() ||
          (!input.graph &&
            run.config.hardFileCharLimit > 0 &&
            meta.size > run.config.hardFileCharLimit * 4)
        )
          throw new Error('Недоступный источник');
        const text = await readFile(path, 'utf8');
        if (input.graph) {
          const related = importGraph(text, peer.projectId, ids);
          if (related.partial) {
            limitations.push(peer.projectId + ' — доступен только неполный снимок интерфейсов.');
            run.failures.push('node: partial project snapshot');
          }
          for (const node of related.nodes) {
            ids.add(node.id);
            sources.nodes.push(node);
          }
          external.push(...related.interfaces);
          fingerprints.push(fileFingerprint(JSON.stringify(related)));
        } else {
          if (
            !text.trim() ||
            text.includes('\0') ||
            (run.config.hardFileCharLimit > 0 && text.length > run.config.hardFileCharLimit)
          )
            throw new Error('Контракт недоступен');
          const id = createFingerprint(
            [peer.projectId, input.path],
            'external-contract.v1',
          ).inputHash;
          if (ids.has(id)) throw new Error('Повтор контракта');
          ids.add(id);
          sources.nodes.push({
            id,
            projectId: peer.projectId,
            name: relPath,
            relPath,
            kind: 'контракт',
            external: true,
            fromLine: 1,
            toLine: text.split('\n').length,
            declaration: relPath,
            hash: fileFingerprint(text),
            incomplete: false,
          });
          sources.snippets.set(id, text);
          fingerprints.push(fileFingerprint(text));
        }
      } catch {
        const message =
          peer.projectId +
          ' / ' +
          relPath +
          ' — источник отсутствует или несовместим с текущим графом.';
        limitations.push(message);
        run.failures.push(message);
        fingerprints.push('unavailable');
      }
    }
  }
  run.generation.sourceFingerprint = fileFingerprint(
    JSON.stringify([run.generation.sourceFingerprint, ...fingerprints]),
  );
  return external;
}
