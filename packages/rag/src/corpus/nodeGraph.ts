import type { AtomicNode, NodeGraph, NodeHypothesis } from '@cognidoc/contracts';
import type { HypothesisLink, RawDocumentation, RawNode } from './types';

/** Источники сохраняются отдельно от текста для сверки с прочитанным снимком. */
type Note = { text: string; paths: string[]; external: boolean; link?: HypothesisLink };
export type DocumentedNode = {
  node: AtomicNode;
  description: Note;
  searchText: string;
  notes: Note[];
};

function hypothesisText(edge: NodeHypothesis, endpoints: string) {
  const against = edge.evidence.filter((item) => item.direction === 'contradict');
  const support = edge.evidence.filter((item) => item.direction === 'support');
  const signals = [...against, ...support].map(
    (item) =>
      `${item.direction === 'support' ? 'за' : 'против'} ${item.projectId}::${item.relPath}:${item.fromLine}–${item.toLine} (${item.method}, ${item.reliability}) ${item.detail}`,
  );
  return [
    `Гипотеза ${edge.type} [${edge.status}, confidence=${edge.confidence}, противоречий ${against.length}]`,
    endpoints,
    edge.detail,
    edge.verdict ? `${edge.verdict.checkedBy} — ${edge.verdict.reason}` : '',
    ...signals,
    ...edge.reasons,
  ]
    .filter(Boolean)
    .join(' · ');
}

const snapshots = new WeakMap<NodeGraph, Map<string, DocumentedNode>>();

/** Проекция опубликованного слоя знаний. Промежуточные узлы служат только адресами. */
export function documentNodes(doc?: RawDocumentation): Map<string, DocumentedNode> | undefined {
  const graph = doc?.nodeGraph;
  if (!doc?.generation?.nodeGraph || graph?.version !== 1) return;
  const cached = snapshots.get(graph);
  if (cached) return cached;
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const records = new Map<string, DocumentedNode>();
  const local = (node: AtomicNode) => !node.external && node.projectId === graph.projectId;
  const address = (node: AtomicNode) =>
    `${local(node) ? '' : node.projectId + '::'}${node.relPath}:${node.fromLine}–${node.toLine} (${node.owner ? node.owner + '.' : ''}${node.name})`;
  const candidates = (ids?: string[]) => {
    const items = (ids ?? []).slice(0, 6).flatMap((id) => {
      const node = nodes.get(id);
      return node ? [address(node)] : [];
    });
    return items.length ? `, кандидаты: ${items.join(', ')}` : '';
  };
  const note = (text: string, ids: string[], showSources = true): Note => {
    const refs = [...new Set(ids)].map((id) => nodes.get(id));
    const paths = new Set(refs.flatMap((node) => (node && local(node) ? [node.relPath] : [])));
    const external = refs.some((node) => !node || !local(node));
    const origins = showSources
      ? refs.map((node) => (node ? address(node) : 'источник недоступен'))
      : [];
    return {
      text: origins.length ? `${text} [${origins.join(', ')}]` : text,
      paths: [...paths],
      external,
    };
  };
  for (const entry of graph.documentation) {
    const node = nodes.get(entry.id);
    if (!node || !local(node)) continue;
    const notes = (entry.answers ?? []).map((answer) =>
      note(`${answer.question} — ${answer.answer}`, [node.id, ...answer.sources]),
    );
    for (const question of entry.questions)
      notes.push(note(`Открытый вопрос — ${question}`, [node.id]));
    const prefix = [
      entry.source,
      entry.significance,
      node.incomplete && 'неполный узел',
      entry.contextLimited && 'частичный контекст',
      node.test && 'тест',
    ]
      .filter(Boolean)
      .join(', ');
    records.set(entry.id, {
      node,
      searchText: entry.description,
      description: note(`${node.name} (${prefix}) — ${entry.description}`, [
        entry.id,
        ...entry.sources,
      ]),
      notes,
    });
  }
  const target = (id: string | undefined) => id && nodes.get(id);
  const shownTests = new Map<string, number>();
  for (const link of graph.testLinks ?? []) {
    const record = records.get(link.productionId);
    const test = nodes.get(link.testId);
    const count = shownTests.get(link.productionId) ?? 0;
    if (!record || !test || !local(test) || test.relPath !== link.relPath || count >= 3) continue;
    shownTests.set(link.productionId, count + 1);
    const status = link.reliability === 'strong' ? 'обращение в тесте' : 'возможная связь с тестом';
    record.notes.push(
      note(
        `Тест — ${status} (${link.method}, confidence=${link.confidence}) ${link.relPath}:${link.fromLine}–${link.toLine} · ${link.title}`,
        [link.productionId, link.testId],
        false,
      ),
    );
  }
  for (const edge of graph.explicit) {
    if (edge.kind === 'contains') continue;
    const from = nodes.get(edge.from);
    const to = edge.status === 'resolved' && target(edge.to);
    if (!from) continue;
    const detail = to
      ? address(to)
      : `${edge.reference} (цель не подтверждена, ${edge.status}${candidates(edge.candidates)})`;
    const line = note(
      `${address(from)}, строка ${edge.line} — ${edge.kind} → ${detail}`,
      [from.id, ...(to ? [to.id] : [])],
      false,
    );
    records.get(from.id)?.notes.push(line);
    if (to && to.id !== from.id && !from.test) records.get(to.id)?.notes.push(line);
  }
  for (const edge of graph.hypotheses) {
    if (edge.status === 'refuted' || edge.verdict?.status === 'refuted') continue;
    const from = nodes.get(edge.from);
    const to = edge.status !== 'ambiguous' && edge.status !== 'unresolved' && target(edge.to);
    if (!from) continue;
    const detail = to ? address(to) : 'цель не установлена' + candidates(edge.candidates);
    const line = note(
      hypothesisText(edge, `${address(from)} → ${detail}`),
      [from.id, ...(to ? [to.id] : []), ...edge.evidence.map((item) => item.nodeId)],
      false,
    );
    if (to && local(from) && local(to) && from.relPath !== to.relPath)
      line.link = {
        from: from.relPath,
        to: to.relPath,
        via: `Гипотеза ${edge.type} [${edge.status}]: ${edge.detail}`,
        confidence: edge.confidence,
      };
    for (const id of new Set([from.id, ...(to ? [to.id] : [])])) {
      const record = records.get(id);
      if (!record) continue;
      record.notes.push(line);
      record.searchText += '\n' + edge.type + ' ' + edge.detail;
    }
  }
  snapshots.set(graph, records);
  return records;
}

/** Обоим видам поиска доступны статусы и доказательства, но гипотезы не становятся вызовами. */
export function indexedNode(node: RawNode, records: Map<string, DocumentedNode>): RawNode {
  const record = node.id && records.get(node.id);
  if (!record) return node;
  return {
    ...node,
    detail: [node.detail, ...record.notes.map((item) => item.text)].filter(Boolean).join('\n'),
  };
}
