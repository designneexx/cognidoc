import { createHash } from 'node:crypto';
import type { CoreSettings, DeepNodeEvent, DeepNodePlan, NodeGraph } from '@cognidoc/contracts';
import { DEEP_VERSION, readGroup } from '../../authors/deepNode';
import { consultProse } from '../../authors/types';
import { AuthorRole, modelFor } from '../../config';
import { deepSources, selectDeepNodes } from '../nodeGraph/deepSources';
import {
  applicable,
  assembleSystemArticle,
  teachingPlan,
  writeChapter,
  type Section,
} from './deepChapters';
import { evidenceFor, keyPaths, type Observation } from './deepEvidence';
import { deepBatches } from './deepMaterial';
import { createNodeAuthors } from './researchNode';
import { runPool } from './scheduler';
import { readSelection } from './selected';

export type DeepNodeOptions = {
  rootDir: string;
  graph: NodeGraph;
  plan: DeepNodePlan;
  selected: string[];
  fileFingerprints?: Record<string, string>;
  settings?: CoreSettings;
  signal: AbortSignal;
  progress?: (event: Extract<DeepNodeEvent, { type: 'stage' }>) => void;
};

/** Файлы и порядок определяет серверный план. Здесь нет обхода каталогов,
 * запросов по снятым галочкам и автоматического расширения глубины. */
export async function prepareDeepNodeResearch(options: DeepNodeOptions): Promise<{
  fingerprint: string;
  current(): Promise<boolean>;
  run(): Promise<{ markdown: string; tokens: number; stopped: boolean; partial: boolean }>;
}> {
  const { plan, graph, settings, signal, progress } = options;
  signal.throwIfAborted();
  const nodes = selectDeepNodes(graph, plan, options.selected);
  const paths = [...new Set(nodes.map((n) => n.relPath))];
  const read = () => readSelection({ rootDir: options.rootDir, paths, settings, signal });
  progress?.({
    type: 'stage',
    stage: 'sources',
    step: 1,
    total: 10,
    note: 'Читаю выбранные файлы. Узлов — ' + nodes.length + ', файлов — ' + paths.length + '.',
  });
  const data = await read();
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([
        DEEP_VERSION,
        graph.projectId,
        plan.version,
        nodes.map((n) => n.id),
        data.identity,
      ]),
    )
    .digest('hex');
  async function current() {
    const fresh = await read();
    return (
      JSON.stringify(fresh.identity.fingerprints) === JSON.stringify(data.identity.fingerprints)
    );
  }

  async function run() {
    const notes: Observation[] = [];
    const sections: Section[] = [];
    const author = createNodeAuthors({ settings, signal, chapters: true });
    let step = 1,
      total = 10;
    const advance = (stage: string, note: string, retry = false) => {
      signal.throwIfAborted();
      if (!retry) step++;
      progress?.({ type: 'stage', stage, note, step, total, tokens: author.budget.total });
    };
    let partial = () => '';
    try {
      advance(
        'structure',
        'Сверяю объявления, восстанавливаю пути к зависимостям и от потребителей.',
      );
      const {
        sources,
        links,
        paths: routes,
        limits,
      } = await deepSources(data, nodes, plan, signal, options.fileFingerprints);
      const root = sources[0]!;
      const title = '# ' + plan.root.name + ' в системе';
      const question =
        'Что изменится в системе при смене контракта ' +
        plan.root.name +
        '? Где заканчивается ответственность узла и начинается ответственность потребителей?';
      const address = question + '\nЦентр N0 · ' + root.title;
      const heading = title + '\n\n' + question + '\n\n' + root.title;
      const window = author.config.contextTokens;
      const batches = deepBatches(
        sources,
        window,
        author.config.budget,
        modelFor(author.config, AuthorRole.Resolver),
      );
      const chapters = applicable(routes);
      total = 2 + batches.length + 2 + chapters.length * 3 + 1;
      partial = () => {
        if (sections.length) return assembleSystemArticle(heading, routes, limits, sections, true);
        return [
          '## Частичный разбор',
          root.title,
          notes.some(Boolean)
            ? '### Рабочие наблюдения до завершения проверки'
            : 'Исследование остановлено до первых наблюдений.',
          ...notes.map(
            ({ batch, note }, i) =>
              '#### Часть ' + (i + 1) + ' · ' + batch.first + ' … ' + batch.last + '\n\n' + note,
          ),
        ]
          .filter(Boolean)
          .join('\n\n');
      };
      // С фиксированным бюджетом следующую порцию начинаем после учёта предыдущей.
      // Обычная группа выполняется параллельно с общим сигналом отмены.
      const parallel = author.config.tokenBudget > 0 ? 1 : Math.min(4, author.config.concurrency);
      let failed: unknown;
      const reads = await runPool(
        batches,
        parallel,
        async (batch, i) => {
          if (failed) return;
          const names = batch.first === batch.last ? batch.first : batch.first + ' … ' + batch.last;
          const part = 'Часть ' + (i + 1) + ' из ' + batches.length + ' · ' + names;
          advance('read', 'Изучаю исходники. ' + part + '.');
          const through = [...routes.consumers, ...routes.dependencies].filter((p) =>
            p.ids.some((id) => batch.ids.includes(id) && id !== root.node.id),
          );
          try {
            const note = await consultProse(
              author,
              readGroup,
              [
                address,
                part,
                ...keyPaths(through, 2200)
                  .slice(0, 2)
                  .map((p) => p.text),
                batch.text,
              ].join('\n'),
            );
            if (!note) throw new Error('Нет наблюдений по группе ' + (i + 1) + '.');
            notes[i] = { batch, note };
          } catch (error) {
            failed = error;
            throw error;
          }
        },
        signal,
      );
      for (const result of reads) if (!result.ok) throw result.error;
      const instructions = await teachingPlan(author, address, routes, advance);
      limits.push(
        'Групп исходников разобрано — ' +
          notes.length +
          ' из ' +
          batches.length +
          '. Для каждой главы отдельно отобраны пути, наблюдения и строки кода в пределах окна модели.',
      );
      const packet = evidenceFor(
        sources,
        links,
        plan,
        routes,
        notes,
        window,
        author.config.budget,
        modelFor(author.config, AuthorRole.Writer),
      );
      const used = new Set<string>();
      for (const topic of chapters) {
        const chapter = await writeChapter(
          author,
          topic,
          packet(topic),
          instructions,
          used,
          advance,
        );
        sections.push(chapter);
      }
      signal.throwIfAborted();
      const limited = !routes.consumers.length && !routes.dependencies.length;
      if (limited)
        limits.push('Нет достижимых соседей. Для системного разбора выберите связанные узлы.');
      const markdown = assembleSystemArticle(heading, routes, limits, sections);
      return {
        stopped: false,
        partial: limited || sections.some((s) => s.failed),
        tokens: author.budget.total,
        markdown,
      };
    } catch (error) {
      if (!signal.aborted) throw error;
      return { stopped: true, partial: true, markdown: partial(), tokens: author.budget.total };
    }
  }
  return { fingerprint, current, run };
}
