import { anatomistSpec, type AnatomistEntity } from '../../authors/anatomist';
import { checkEvidence } from '../../authors/critic';
import { consultOrFallback, type AuthorContext } from '../../authors/types';
import { entitiesOf, filesOf, nodeOf } from '../../syntax/entities';
import type { SyntaxIndex } from '../../syntax/index';
import type {
  Being,
  Claim,
  DependencyGraph,
  EntityNode,
  FileNode,
  FileRepresentation,
} from '../../types';
import { FileStore, type SyncFileReader } from '../being/fileStore';
import { itemDone, itemFailed, itemStarted } from '../io/logger';
import { runPool } from './scheduler';

/**
 * SystemModel. Сущности файлов: дерево находит, модель объясняет.
 *
 * До миграции список сущностей придумывала модель: она же называла строки,
 * и Критик отбрасывал то, что не совпало с кодом. Теперь список приходит из
 * Tree-sitter — имена, виды и диапазоны там, где они объявлены, — а модель
 * пишет только description. Это не косметика: диапазон, названный моделью,
 * ошибался, а выдуманная сущность проходила проверку строк, если имя
 * случайно встречалось рядом.
 *
 * Проверка узлов остаётся: она держит границу «есть в коде / нет в коде»
 * и по-прежнему отбрасывает узел, чьи строки не подтвердились.
 */

export type AnatomyInput = {
  representations: Map<string, FileRepresentation>;
  being: Being;
  store: SyncFileReader;
  graph: DependencyGraph;
  fileById: Map<string, FileNode>;
  /** Разбор прогона: один файл — один раз, для всех потребителей. */
  syntax: SyntaxIndex;
};

export type AnatomyResult = { accepted: number; rejected: number };

/**
 * Таблица стилей: читается, но на сущности не делится.
 *
 * Промпт требует «верхнеуровневые сущности, к которым можно обратиться
 * снаружи». У CSS такого нет: `:root`, `body` и `.sidebar__search` — селекторы,
 * а не то, что вызывают. Поэтому стили описываются как часть целиком.
 */
const STYLE_EXTENSIONS = ['.css', '.scss', '.sass', '.less', '.styl'];

export function isStyleSheet(relPath: string): boolean {
  const lower = relPath.toLowerCase();

  return STYLE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/** Часть состоит из одних стилей: разбирать на сущности нечего. */
function isStyleOnly(relPaths: string[]): boolean {
  return relPaths.length > 0 && relPaths.every(isStyleSheet);
}

/** Узел как утверждение: ровно то, что умеет проверять Критик. */
function asClaim(node: EntityNode): Claim {
  return {
    statement: `«${node.name}» — ${node.description}`,
    confidence: 1,
    evidence: [{ relPath: node.relPath, fromLine: node.fromLine, toLine: node.toLine }],
  };
}

/** Имя сущности обязано встречаться в процитированных строках. */
function nameIsThere(node: EntityNode, being: Being, store: SyncFileReader): boolean {
  const file = being.files.find((item) => item.relPath === node.relPath);
  if (!file) return false;

  const loaded = store.load(file);
  if (!loaded) return false;

  const lines = loaded.content.split('\n').slice(node.fromLine - 1, node.toLine);

  return lines.join('\n').includes(node.name);
}

/** Строка ничего не объявляет, а только пересылает имя из другого файла. */
function isForwardingLine(line: string): boolean {
  const text = line.trim();
  if (text.length === 0) return false;
  if (text.startsWith('import ')) return true;

  return /^export\s+(type\s+)?(\{[^}]*\}|\*)/.test(text) && /\bfrom\s*['"]/.test(text);
}

/** Все процитированные строки — пересылка: объявления тут нет. */
function citesOnlyForwarding(node: EntityNode, being: Being, store: SyncFileReader): boolean {
  const file = being.files.find((item) => item.relPath === node.relPath);
  if (!file) return false;

  const loaded = store.load(file);
  if (!loaded) return false;

  const lines = loaded.content
    .split('\n')
    .slice(node.fromLine - 1, node.toLine)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  return lines.length > 0 && lines.every(isForwardingLine);
}

/**
 * Отсев: узел остаётся, только если он действительно есть в коде.
 *
 * Вынесено наружу и проверяется тестами отдельно: это граница между разбором
 * и правдоподобной прозой о несуществующем.
 */
export function acceptNodes(
  nodes: EntityNode[],
  being: Being,
  store: SyncFileReader,
  relPaths: string[],
): EntityNode[] {
  const known = new Set(relPaths);

  return nodes.filter((node) => {
    if (!known.has(node.relPath)) return false;
    if (!checkEvidence(asClaim(node), being, store).ok) return false;
    // Пересылка имени объявлением не является: узел завёл бы дубль.
    if (citesOnlyForwarding(node, being, store)) return false;

    return nameIsThere(node, being, store);
  });
}

function sourceOf(relPaths: string[], input: AnatomyInput): string {
  return relPaths
    .map((relPath) => {
      const file = input.being.files.find((item) => item.relPath === relPath);
      const loaded = file ? input.store.load(file) : undefined;

      return loaded ? `=== ${relPath} ===\n${FileStore.withLineNumbers(loaded.content)}` : '';
    })
    .filter(Boolean)
    .join('\n\n');
}

function dependenciesOf(
  representation: FileRepresentation,
  input: AnatomyInput,
): { relPath: string; purpose: string }[] {
  const ids = representation.relPaths
    .map((relPath) => input.being.files.find((file) => file.relPath === relPath)?.id)
    .filter((id): id is string => id !== undefined);

  const neighbours = new Set(ids.flatMap((id) => [...(input.graph.dependencies.get(id) ?? [])]));

  return [...neighbours]
    .map((id) => input.fileById.get(id)?.relPath)
    .filter((relPath): relPath is string => relPath !== undefined)
    .map((relPath) => {
      const other = [...input.representations.values()].find((item) =>
        item.relPaths.includes(relPath),
      );

      return { relPath, purpose: other?.purpose ?? '' };
    })
    .filter((item) => item.purpose.length > 0)
    .slice(0, 12);
}

/** Описание, если модель его не дала: факт вместо догадки. */
function fallbackDescription(entity: { kind: string; owner?: string; name: string }): string {
  const owner = entity.owner ? `${entity.owner}.` : '';

  return `${entity.kind} ${owner}${entity.name}: объявление найдено в коде, описание не получено.`;
}

export async function runAnatomist(
  ctx: AuthorContext,
  input: AnatomyInput,
): Promise<AnatomyResult> {
  const targets = [...input.representations.values()];
  let rejected = 0;

  const results = await runPool(targets, ctx.config.concurrency, async (representation) => {
    const what = representation.relPaths.join(', ');
    itemStarted(what);
    const startedAt = Date.now();

    if (isStyleOnly(representation.relPaths)) {
      representation.nodes = [];
      itemDone(what, Date.now() - startedAt, 'стили: без сущностей');

      return 0;
    }

    const entities = entitiesOf({
      files: filesOf(input.being, representation.relPaths),
      store: input.store,
      index: input.syntax,
    });

    if (entities.length === 0) {
      representation.nodes = [];
      itemDone(what, Date.now() - startedAt, 'сущностей нет');

      return 0;
    }

    const proposed: AnatomistEntity[] = entities.map((entity) => ({
      key: entity.key,
      name: entity.name,
      kind: entity.kind,
      ...(entity.owner ? { owner: entity.owner } : {}),
      fromLine: entity.fromLine,
      toLine: entity.toLine,
      declaration: entity.declaration,
    }));

    const answer = await consultOrFallback(
      ctx,
      anatomistSpec,
      {
        relPaths: representation.relPaths,
        source: sourceOf(representation.relPaths, input),
        dependencies: dependenciesOf(representation, input),
        connections: (representation.resolved ?? [])
          .filter((item) => item.answered)
          .map((item) => ({ question: item.question, answer: item.answer })),
        entities: proposed,
      },
      // Провал описаний не должен ронять прогон: сущности уже есть, и они
      // остаются в документации с честным «описание не получено».
      { descriptions: [] },
    );

    const described = new Map(answer.descriptions.map((item) => [item.key, item]));
    const nodes = entities.map((entity) => {
      const found = described.get(entity.key);

      return {
        ...nodeOf(entity, found?.description ?? fallbackDescription(entity)),
        ...(found ? { selfDescriptveness: found.selfDescriptveness } : {}),
      };
    });

    const survived = acceptNodes(nodes, input.being, input.store, representation.relPaths);
    rejected += nodes.length - survived.length;
    representation.nodes = survived;

    itemDone(what, Date.now() - startedAt, `сущностей ${survived.length}`);

    return representation.nodes.length;
  });

  for (const result of results) {
    if (!result.ok) itemFailed('разбор на сущности', String(result.error));
  }

  return {
    accepted: targets.reduce((total, item) => total + (item.nodes?.length ?? 0), 0),
    rejected,
  };
}
