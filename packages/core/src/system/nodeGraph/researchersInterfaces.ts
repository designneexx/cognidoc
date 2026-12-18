import type { AtomicNode, NodeEvidence, NodeHypothesis } from '@cognidoc/contracts';
import type { Signal } from './researchers';

const families: readonly NodeHypothesis['type'][] = [
  'http',
  'websocket',
  'event',
  'queue',
  'rpc',
  'registration',
  'di',
  'config',
  'dynamic-import',
  'federation',
  'contract',
  'unknown',
];

export function familyOf(type: string): NodeHypothesis['type'] {
  return families.find((family) => family === type) ?? 'unknown';
}

// Только литерал интерфейса, без строки исходника, тела обработчика, значения
// параметра конфигурации или URL с query. Удалённый снимок проверяем заново.
function publicKey(family: string, key: string): boolean {
  return (
    key.length <= 160 &&
    /^[\p{Letter}\p{Number}_.:@/{}-]+$/u.test(key) &&
    (family !== 'http' || (key.startsWith('/') && !key.startsWith('//')))
  );
}

export function publicSignals(signals: Signal[]): NodeEvidence[] {
  const result = new Map<string, NodeEvidence>();
  for (const { node, family, key, role, evidence } of signals) {
    if (node.external || !publicKey(family, key)) continue;
    const method = family + '.' + role;
    const id = JSON.stringify([node.id, method, evidence.detail]);
    if (!result.has(id)) result.set(id, { ...evidence, method, excerpt: key });
  }
  return [...result.values()];
}

export function importedSignals(
  index: ReadonlyMap<string, AtomicNode>,
  entries: readonly NodeEvidence[],
): Signal[] {
  const result: Signal[] = [];
  for (const raw of entries) {
    const node = index.get(raw?.nodeId);
    if (!node?.external || node.projectId !== raw.projectId || node.relPath !== raw.relPath)
      continue;
    if (
      !Number.isInteger(raw.fromLine) ||
      !Number.isInteger(raw.toLine) ||
      raw.fromLine < node.fromLine ||
      raw.toLine > node.toLine ||
      raw.fromLine > raw.toLine
    )
      continue;
    if (
      typeof raw.method !== 'string' ||
      typeof raw.detail !== 'string' ||
      typeof raw.excerpt !== 'string'
    )
      continue;
    const [kind, role] = raw.method.split('.');
    const family = familyOf(kind);
    if (family === 'unknown' || family === 'dynamic-import' || family === 'contract') continue;
    if (role !== 'handler' && role !== 'contract' && role !== 'call') continue;
    const key = raw.excerpt;
    if (!publicKey(family, key)) continue;
    const method =
      family === 'http'
        ? /^(GET|POST|PUT|DELETE|HEAD|PATCH|OPTIONS) /.exec(raw.detail)?.[1]
        : undefined;
    if ([method, key].filter(Boolean).join(' ') !== raw.detail || raw.direction !== 'support')
      continue;

    const evidence: NodeEvidence = {
      projectId: node.projectId,
      nodeId: node.id,
      relPath: node.relPath,
      fromLine: raw.fromLine,
      toLine: raw.toLine,
      method: 'Снимок ' + family + '.' + role,
      excerpt: key,
      detail: raw.detail,
      direction: 'support',
      // Без исходника проверяется форма объявления в снимке, но не фактическая реализация.
      reliability: 'weak',
      origin: JSON.stringify([node.projectId, node.relPath]),
    };
    const site: Signal = { node, family, key, evidence, role };
    if (family === 'http' || family === 'websocket')
      site.route = {
        path: key,
        method,
        protocol: family,
        line: raw.fromLine,
        relPath: node.relPath,
        text: key,
        kind: role === 'call' ? 'call' : 'handler',
      };
    result.push(site);
  }
  return result;
}
