import type { ResearchFinding } from './chat';

/** Старые серверы не ставят kind: техническое сообщение о файле узнаётся по префиксу. */
function isSource(item: ResearchFinding): boolean {
  return (
    item.kind === 'source' ||
    (!item.kind &&
      /^(Материал сохранён|Использую сохранённую документацию|Прочитан фрагмент|Показан фрагмент|Читаю|Анализирую)[: ]/.test(
        item.note,
      ))
  );
}

export function collectResearchProgress(items: readonly ResearchFinding[]): {
  sources: string[];
  findings: ResearchFinding[];
  edges: { from: string; to: string; reason: string }[];
} {
  const sources = new Set<string>();
  const findings = new Map<string, ResearchFinding>();
  const edges = new Map<string, { from: string; to: string; reason: string }>();
  for (const item of items) {
    if (isSource(item)) item.paths.forEach((path) => sources.add(path));
    else {
      const key = item.note.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
      const previous = findings.get(key);
      findings.set(key, {
        ...item,
        paths: [...new Set([...(previous?.paths ?? []), ...item.paths])],
      });
    }
    for (const edge of item.edges ?? [])
      edges.set(`${edge.from}\0${edge.to}\0${edge.reason}`, edge);
  }
  return { sources: [...sources], findings: [...findings.values()], edges: [...edges.values()] };
}
