import type { DocPage } from '../docs/types';

/**
 * Категории найденного — для журнала.
 *
 * По ним видно не только «вызвали поиск», но и в какой области искали:
 * без этого журнал говорит лишь о частоте, а не о том, куда навигация
 * на самом деле ведёт.
 */
export function categoryNames(
  hits: { entry?: { node: { capabilities?: string[] } }; page?: DocPage }[],
): string[] {
  const names = new Set<string>();

  for (const hit of hits) {
    for (const name of hit.entry?.node.capabilities ?? []) names.add(name);
    for (const name of hit.page?.groups ?? []) names.add(name);
  }

  return [...names];
}
