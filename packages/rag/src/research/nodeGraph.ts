import type { AtomicNode } from '@cognidoc/contracts';
import { inspectNodeGraphConfig } from '@cognidoc/core';
import { documentNodes, type DocumentedNode } from '../corpus/nodeGraph';
import type { CorpusPage, CorpusSource, HypothesisLink } from '../corpus/types';
import { truncate } from '../retrieve/budget';
import { lexicalScores } from '../retrieve/lexical';
import { exactTermsOf } from '../retrieve/lexical-tokens';
import { researchPath, SOURCE_PENDING_PURPOSE } from './files';
import { inspectLines } from './inspect';
import type { Exploration, ExploreOptions, ExploreRequest } from './types';

/** Граф помогает выбрать исходники, но не заменяет их чтение и не попадает в файловый кэш. */
export function createNodeResearch({ initial, settings }: ExploreOptions) {
  const generation = initial?.generation;
  if (!initial || !generation?.nodeGraph) return;
  const identity = inspectNodeGraphConfig(settings, generation.mode);
  // Режим выбирает публикация. Несовместимые адреса и карточки отбрасываем,
  // но не запускаем вместо них конвейер файловой генерации.
  const graph =
    !generation.dryRun &&
    identity.configFingerprint === generation.configFingerprint &&
    identity.rulesVersion === generation.rulesVersion &&
    initial.nodeGraph?.version === 1
      ? initial.nodeGraph
      : undefined;
  const records = graph && documentNodes(initial);
  const indexed = new Map<CorpusPage, DocumentedNode>();
  const byPath = new Map<string, DocumentedNode[]>();
  const declarations = new Map<string, AtomicNode[]>();
  for (const node of graph?.nodes ?? []) {
    if (
      node.external ||
      node.projectId !== graph?.projectId ||
      node.kind === 'файл' ||
      node.kind === 'file' ||
      !Number.isSafeInteger(node.fromLine) ||
      !Number.isSafeInteger(node.toLine) ||
      node.fromLine < 1 ||
      node.toLine < node.fromLine
    )
      continue;
    const group = declarations.get(node.relPath) ?? [];
    group.push(node);
    declarations.set(node.relPath, group);
  }
  for (const record of records?.values() ?? []) {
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
    const analysed = (state.nodeAnalyses = new Map<string, string>());
    let focus: string | undefined;
    let ranked: DocumentedNode[] = [];
    const current = (path: string) => {
      const file = state.files.get(path);
      return !!file && file.fingerprint === generation.fileFingerprints?.[path];
    };
    const lines = (record: DocumentedNode, hints: boolean, links?: Set<HypothesisLink>) => {
      const items = [record.description, ...record.notes];
      return items.flatMap((item) => {
        if (
          item.paths.some(
            (path) => state.unavailable?.has(path) || (state.files.has(path) && !current(path)),
          )
        )
          return [];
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
      /** Подсказки для проверки ответа. Соседний узел ещё предстоит прочитать и сверить. */
      neighbours(): Set<string> {
        const paths = new Set<string>();
        if (!graph) return paths;
        const local = new Map<string, string>();
        for (const node of graph.nodes)
          if (!node.external && node.projectId === graph.projectId)
            local.set(node.id, node.relPath);
        for (const edge of graph.explicit) {
          if (edge.status !== 'resolved' || !edge.to) continue;
          const from = local.get(edge.from);
          const to = local.get(edge.to);
          if (!from || !to || from === to) continue;
          if (current(from)) paths.add(to);
          if (current(to)) paths.add(from);
        }
        return paths;
      },
      analyse(input: string, request: ExploreRequest): boolean {
        let path: string;
        try {
          path = researchPath(input);
        } catch {
          // Ошибку недоступного пути уже обработало чтение.
          return false;
        }
        if (!state.files.has(path)) return false;
        const key = JSON.stringify(['nodes', path, focus]);
        if (state.attempts.has(key)) return false;
        state.attempts.add(key);
        const group = current(path) ? declarations.get(path) : undefined;
        if (!group?.length) {
          const note = `Для ${path} нет актуальных адресов узлов. Использую исходник, нужные строки доступны через inspect.`;
          analysed.set(path, note);
          request.emit({ type: 'stage', stage: 'gate', note });
          return true;
        }
        // Даже в fast и при неполной публикации имя может указывать на
        // декларацию без авторской карточки. Текст всегда берём из снимка read.
        const names = new Set((focus ?? '').toLowerCase().match(/[\p{L}\p{N}_$]+/gu) ?? []);
        const named = group.filter((node) => names.has(node.name.toLowerCase()));
        const matches = ranked
          .filter((item) => item.node.relPath === path && group.includes(item.node))
          .map((item) => item.node);
        const candidates = [
          ...new Set([...named, ...matches, ...group.filter((node) => node.role === 'primary')]),
        ];
        const chosen = (candidates.length ? candidates : group).slice(0, 3);
        const addresses = chosen
          .map((node) => `${node.name}:${node.fromLine}–${node.toLine}`)
          .join(', ');
        const note = `Узлы ${path} — ${addresses}. Для других строк используй inspect.`;
        analysed.set(path, note);
        request.emit({ type: 'stage', stage: 'search', note });
        for (const { fromLine, toLine } of chosen) {
          // Показываем вход и выход крупной реализации. Середину можно
          // проверить по точному адресу, не повторяя чтение или анализ.
          if (toLine - fromLine >= 200) {
            inspectLines({ path, fromLine, toLine: fromLine + 99 }, state, request);
            inspectLines({ path, fromLine: toLine - 99, toLine }, state, request);
          } else inspectLines({ path, fromLine, toLine }, state, request);
        }
        return true;
      },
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
