import { estimateContextMessagesTokens } from '@cognidoc/contracts';
import { resolveContextBudget, contextCharsOf, type RagConfig } from '../../config';
import type { ChatMessage } from '../../llm';

/** Дерево сокращается целыми узлами и рёбрами: обрывок JSON не выдаётся за полный граф. */
export function callFlowMessages(
  tree: {
    nodes: { id: string; name: string; label: string }[];
    edges: { source: string; target: string }[];
    roots: string[];
  },
  question: string,
  config: RagConfig,
  model = config.answerModel,
): ChatMessage[] {
  const system = `Объясни порядок работы по дереву вызовов простым языком. label описывает назначение, name — имя в коде. Отвечай только по показанным связям. partial означает, что дерево сокращено и полнота не гарантируется. Вопрос: ${question}`;
  const input = resolveContextBudget(config, { model }).inputTokens;
  let count = tree.nodes.length;
  while (count > 0) {
    const nodes = tree.nodes.slice(0, count);
    const ids = new Set(nodes.map((node) => node.id));
    const graph = {
      nodes,
      edges: tree.edges.filter((edge) => ids.has(edge.source) && ids.has(edge.target)),
      roots: tree.roots.filter((id) => ids.has(id)),
      partial: count < tree.nodes.length,
    };
    const messages: ChatMessage[] = [
      { role: 'system', content: system },
      { role: 'user', content: JSON.stringify(graph) },
    ];
    if (
      messages.reduce((sum, message) => sum + message.content.length, 0) <=
        contextCharsOf(config, model) &&
      (!Number.isFinite(input) || estimateContextMessagesTokens(messages) <= input)
    )
      return messages;
    count = Math.floor(count / 2);
  }
  return [];
}
