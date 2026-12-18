import { inspectNodeGraphConfig } from '@cognidoc/core';
import { documentNodes, type DocumentedNode } from '../corpus/nodeGraph';
import type { CorpusPage, CorpusSource, HypothesisLink } from '../corpus/types';
import { truncate } from '../retrieve/budget';
import { lexicalScores } from '../retrieve/lexical';
import { exactTermsOf } from '../retrieve/lexical-tokens';
import { SOURCE_PENDING_PURPOSE } from './files';
import type { Exploration, ExploreOptions } from './types';

/** Граф помогает выбрать исходники, но не заменяет их чтение и не попадает в файловый кэш. */
export function createNodeResearch({ initial, settings }: ExploreOptions) {
  const records = documentNodes(initial);
  const generation = initial?.generation;
  if (!initial || !records?.size || !generation?.nodeGraph || generation.dryRun) return;
  const identity = inspectNodeGraphConfig(settings, generation.mode);
  if (
    identity.configFingerprint !== generation.configFingerprint ||
    identity.rulesVersion !== generation.rulesVersion
  )
    return;
  const indexed = new Map<CorpusPage, DocumentedNode>();
  const byPath = new Map<string, DocumentedNode[]>();
  for (const record of records.values()) {
    const { node } = record;
    const group = byPath.get(node.relPath) ?? [];
    group.push(record);
    byPath.set(node.relPath, group);
    indexed.set(
      {
        path: node.relPath,
        title: node.name,
        // Подробные доказательства уже есть в основном индексе. Здесь нужны только
        // метки для начального выбора и приоритета узлов внутри найденного файла.
        summary: '',
        text: record.searchText,
        brief: '',
        nodes: [],
        capabilities: [],
        kind: 'page',
      },
      record,
    );
  }
  const snapshot = [
    `Снимок документации узлов ${initial.generatedAt ?? ''}`,
    !generation.complete && 'неполная генерация',
    generation.customProvider && 'пользовательская модель, идентичность не проверена',
    initial.nodeGraph?.limitations
      .slice(0, 2)
      .map((item) => truncate(item, 200))
      .join(', '),
  ]
    .filter(Boolean)
    .join(' · ');

  // Один порядок на вопрос и его текущий фокус. Состояние разных чатов не разделяется.
  return (state: Exploration) => {
    let focus: string | undefined;
    let ranked: DocumentedNode[] = [];
    const current = (path: string) => {
      const file = state.files.get(path);
      return !!file && file.fingerprint === generation.fileFingerprints?.[path];
    };
    const lines = (record: DocumentedNode, hints: boolean, links?: Set<HypothesisLink>) => {
      const items = [record.description, ...record.notes];
      return items.flatMap((item) => {
        if (item.paths.some((path) => state.files.has(path) && !current(path))) return [];
        const unread = item.paths.filter((path) => !state.files.has(path));
        if (!hints && unread.length) {
          if (item !== record.description) return [];
          return [
            `Историческое описание, не цитируй как факт. Не проверен контекст: ${unread.join(', ')}. ${item.text}`,
          ];
        }
        if (item.link) links?.add(item.link);
        return [
          (item.external ? 'Внешний или недоступный источник, актуальность не проверена. ' : '') +
            item.text,
        ];
      });
    };
    return {
      hints(question: string) {
        if (focus !== question) {
          focus = question;
          const terms = exactTermsOf(question);
          const units = [...indexed.keys()];
          const named = units.filter((item) => terms.has(item.title.toLowerCase()));
          ranked = lexicalScores(question, named.length ? named : units).map((hit) =>
            indexed.get(hit.page)!,
          );
        }
        const selected = new Set([...state.files.keys(), ...state.discoveries]);
        const nearby = [...selected].flatMap((path) => byPath.get(path) ?? []);
        const candidates = new Set([
          ...ranked.filter((record) => selected.has(record.node.relPath)),
          ...ranked.slice(0, 12),
          ...nearby,
        ]);
        const routes: string[] = [];
        for (const record of candidates) {
          const notes = lines(record, true);
          if (notes.length) routes.push(truncate(notes.join('\n'), 1000));
          if (routes.length === 12) break;
        }
        return routes.length
          ? [`${snapshot}. Проверь нужные узлы и гипотезы по исходникам.`, ...routes]
          : [];
      },
      answer(source: CorpusSource): CorpusSource {
        const relevant = new Set(ranked);
        const pages = source.pages.map((page) => {
          const group = byPath.get(page.path);
          if (!group || !current(page.path)) return page;
          const entries = new Set<string>();
          const links = new Set<HypothesisLink>();
          const visible = new Set<string>();
          const ordered = [
            ...ranked.filter((record) => record.node.relPath === page.path),
            ...group.filter((record) => !relevant.has(record)),
          ];
          for (const record of ordered) {
            for (const line of lines(record, false, links)) entries.add(line);
            if (!record.description.external && record.description.paths.every(current))
              visible.add(record.node.id);
          }
          if (!entries.size) return page;
          const nodes = page.nodes.length
            ? page.nodes
            : (initial.pages[page.path]?.nodes ?? []).flatMap((node) =>
                node.id && visible.has(node.id)
                  ? [
                      {
                        ...node,
                        dependencies: node.dependencies?.filter((item) => current(item.relPath)),
                        dependents: node.dependents?.filter((item) => current(item.relPath)),
                      },
                    ]
                  : [],
              );
          const pending = page.summary === SOURCE_PENDING_PURPOSE;
          const text = [
            snapshot,
            'Сверены отпечатки местных источников. Гипотезы требуют проверки, учитывай противоречия.',
            ...entries,
            pending ? '' : page.text,
          ]
            .filter(Boolean)
            .join('\n');
          const summary = pending
            ? nodes.length
              ? 'Узлы снимка: ' +
                nodes
                  .slice(0, 8)
                  .map((item) => item.name)
                  .join(', ')
              : 'Сведения узлового снимка с ограничениями'
            : page.summary;
          return {
            ...page,
            text,
            summary,
            brief: pending ? summary : page.brief,
            nodes,
            nodeEvidence: true as const,
            hypotheses: [...links],
          };
        });
        return { ...source, pages };
      },
    };
  };
}
