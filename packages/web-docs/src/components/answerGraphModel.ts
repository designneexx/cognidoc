import { marked } from 'marked';
import type { AnswerResearchGraph } from '../ask/researchGraph';
import { answerNodeDescription, answerNodeStage } from './answerGraphPresentation';
import { volumeColor } from './graphAppearance';
import { dependencyVolumes, volumeLabel, volumeRatio } from './graphVolume';

export type AnswerSceneNode = AnswerResearchGraph['nodes'][number] & {
  color: string;
  size: number;
  lines: number;
  ownLines?: number;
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
export function answerSceneData(
  graph: AnswerResearchGraph,
  fileLines?: ReadonlyMap<string, number>,
): AnswerSceneData {
  const files = new Map(
    graph.nodes.map(({ id, path, codeLines }) => {
      const measured = codeLines !== undefined && Number.isSafeInteger(codeLines) && codeLines >= 0;
      const ownLines = measured ? codeLines : fileLines?.get(path);
      return [id, { id, ownLines, lines: ownLines ?? 0, dependencies: new Set<string>() }];
    }),
  );
  const links = graph.edges
    .filter(({ source, target }) => files.has(source) && files.has(target))
    .map((edge) => ({ ...edge }));
  // Порядок чтения показан стрелками, но не определяет объём файла.
  for (const edge of links) {
    if (edge.kind === 'dependency') files.get(edge.source)!.dependencies.add(edge.target);
  }
  const totals = dependencyVolumes(files.values());
  const maximum = graph.nodes.reduce((max, node) => Math.max(max, totals.get(node.id)!.lines), 0);
  const nodes = [...graph.nodes]
    .sort((a, b) => a.order - b.order)
    .map((node) => {
      const position = node.order - 1;
      const angle = position * 0.85;
      const { lines } = totals.get(node.id)!;
      const volume = volumeRatio(lines, maximum);
      return {
        ...node,
        lines,
        ownLines: files.get(node.id)!.ownLines,
        color: volumeColor(volume),
        size: 3 + volume * 5,
        fx: Math.cos(angle) * 75,
        fy: -position * 16,
        fz: Math.sin(angle) * 75,
      };
    });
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
  const volume =
    node.ownLines !== undefined
      ? volumeLabel(node.ownLines, node.lines, true)
      : node.lines
        ? 'Строк в зависимостях ≈ ' +
          node.lines.toLocaleString('ru-RU') +
          ' · объём файла неизвестен'
        : 'Объём кода неизвестен';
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
    `<p>${escapeHtml(volume)}</p>` +
    `<div class="scene-tooltip__description">${safe}</div>`
  );
}
