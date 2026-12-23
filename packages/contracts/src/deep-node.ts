export { sourceNodes, deepLinks, type DeepLink } from './dependency-links.js';

export type DeepNodeItem = {
  id: string;
  name: string;
  kind: string;
  relPath: string;
  fromLine: number;
  toLine: number;
  /** Строки самого объявления без зависимостей, как в AtomicNode. */
  codeLines?: number;
  description?: string;
  role: 'root' | 'direct' | 'indirect' | 'consumer' | 'context';
  depth: number;
};

export type DeepNodePlan = {
  root: DeepNodeItem;
  nodes: DeepNodeItem[];
  links: { from: string; to: string; kind: string }[];
  version: string;
  limitations: string[];
};

export type DeepNodeEvent =
  | { type: 'stage'; stage: string; note: string; step: number; total: number; tokens?: number }
  | {
      type: 'done' | 'stopped' | 'partial';
      nodeId: string;
      markdown: string;
      cached: boolean;
      tokens: number;
    }
  | { type: 'error'; message: string };

/** Прикидка до чтения кода и обращения к модели. Вход и выход суммируются.
 * Учитываем чтение групп, вопросы и план, анализ, написание и проверку каждой главы. */
export function estimateDeepNodeResearch(plan: DeepNodePlan, selected: ReadonlySet<string>) {
  const items = [plan.root, ...plan.nodes.filter((item) => selected.has(item.id))];
  const files = new Set(items.map((item) => item.relPath)).size;
  const lines = items.reduce((n, item) => n + Math.max(1, item.toLine - item.fromLine + 1), 0);
  // В среднем 16 токенов на строку с номером, ещё 80 на адрес и связи.
  const source = lines * 16 + items.length * 80;
  const batches = Math.ceil(source / 4000);
  const outgoing = items.some((n) => n.role === 'direct');
  const incoming = items.some((n) => n.role === 'consumer' && n.depth === 1);
  const chapters = Number(outgoing) + Number(incoming) * 2 + 2;
  const calls = batches + 2 + chapters * 3;
  const output = batches * 720 + 1200 + chapters * 2050;
  const research = source + batches * 1450;
  const material = Math.min(source + batches * 720, 9600);
  const synthesis = 2 * (Math.min(material, 5400) + 850) + chapters * (material * 3 + 4400);
  return {
    files,
    calls,
    tokens: research + synthesis + output,
    seconds: Math.ceil(output / 30 + calls * 2),
  };
}
