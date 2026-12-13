import { marked } from 'marked';
import type { AnswerResearchGraph } from '../ask/researchGraph';
import { answerNodeDescription, answerNodeStage } from './answerGraphPresentation';

export type AnswerSceneNode = AnswerResearchGraph['nodes'][number] & {
  color: string;
  fx: number;
  fy: number;
  fz: number;
};
export type AnswerSceneLink = Omit<AnswerResearchGraph['edges'][number], 'source' | 'target'> & {
  source: string | AnswerSceneNode;
  target: string | AnswerSceneNode;
};
export type AnswerSceneData = { nodes: AnswerSceneNode[]; links: AnswerSceneLink[] };

/** ForceGraph mutates its input; the stored conversation must remain immutable. */
export function answerSceneData(graph: AnswerResearchGraph): AnswerSceneData {
  const nodes = [...graph.nodes]
    .sort((a, b) => a.order - b.order)
    .map((node) => {
      const position = node.order - 1;
      const angle = position * 0.85;
      return {
        ...node,
        color:
          node.stage === 'cache'
            ? '#a371f7'
            : node.stage === 'documentation'
              ? '#3fb950'
              : '#58a6ff',
        fx: Math.cos(angle) * 75,
        fy: -position * 16,
        fz: Math.sin(angle) * 75,
      };
    });
  const ids = new Set(nodes.map((node) => node.id));
  const links = graph.edges
    .filter((edge) => ids.has(edge.source) && ids.has(edge.target))
    .map((edge) => ({ ...edge }));
  return { nodes, links };
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!,
  );
}

/** Tooltip text is generated material, so raw HTML and active URL schemes are excluded. */
export function answerNodeLabel(node: AnswerSceneNode): string {
  const text = answerNodeDescription(node);
  const description = marked.parse(escapeHtml(text), { async: false }) as string;
  const safe = description
    .replace(
      /\bhref="([^"]*)"/gi,
      (_match: string, href: string) =>
        `href="${/^(https?:\/\/|mailto:|\/|#|\.\.?\/)/i.test(href) ? href : '#'}"`,
    )
    .replace(/<img\b[^>]*>/gi, '');
  return (
    `<strong class="scene-tooltip__title">${escapeHtml(node.path)}</strong>` +
    `<p>${escapeHtml(answerNodeStage(node))}</p>` +
    `<div class="scene-tooltip__description">${safe}</div>`
  );
}
