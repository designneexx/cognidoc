import { anatomistSpec } from '../../authors/anatomist';
import { checkEvidence } from '../../authors/critic';
import { consultOrFallback, type AuthorContext } from '../../authors/types';
import type {
  Being,
  Claim,
  DependencyGraph,
  EntityNode,
  FileNode,
  FileRepresentation,
} from '../../types';
import { FileStore, type SyncFileReader } from '../being/fileStore';
import { methodsOf } from '../being/methods';
import { itemDone, itemFailed, itemStarted } from '../io/logger';
import { runPool } from './scheduler';

/**
 * SystemModel. Разбор файлов на сущности и отсев непроверенных.
 *
 * Проверка здесь не вторая реализация, а та же самая: узел превращается в
 * утверждение со ссылкой на строки, и его смотрит checkEvidence Критика —
 * тот же код, что проверяет все прочие утверждения о коде. Узел, чьи строки
 * не существуют или не содержат названного имени, отбрасывается вместе со
 * своим описанием: красивое описание несуществующей сущности хуже её
 * отсутствия, потому что неотличимо от знания.
 */

export type AnatomyInput = {
  representations: Map<string, FileRepresentation>;
  being: Being;
  store: SyncFileReader;
  graph: DependencyGraph;
  fileById: Map<string, FileNode>;
};

export type AnatomyResult = { accepted: number; rejected: number };

/**
 * Таблица стилей: читается, но на сущности не делится.
 *
 * Промпт требует «верхнеуровневые сущности, к которым можно обратиться
 * снаружи». У CSS такого нет: `:root`, `body` и `.sidebar__search` — селекторы,
 * а не то, что вызывают. Модель же применяла правило TS и к стилям, потому что
 * другого у неё не было: на корпусе проекта это дало 46 узлов из 72 в категории
 * «просмотр документации в веб-интерфейсе» — правила CSS вперемешку с хуками
 * и компонентами. Формально не выдумка (селектор в файле есть, проверка строк
 * проходит), но сущностями они не являются.
 *
 * Поэтому стили описываются как часть целиком: Инженер пишет назначение файла,
 * Анатом к ним не ходит. Читать файл стилей по-прежнему полезно — теряется
 * только разбиение, которое ничего не сообщало.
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

/**
 * Строка ничего не объявляет, а только пересылает имя из другого файла.
 *
 * `export type { MissingItem } from './chat/events'` — это не объявление типа,
 * а точка входа в пакет. Модель, увидев имя в строке, заводила узел, и в корпусе
 * набралось 48 таких: у `index.ts` каждого пакета по десятку. Хуже того, они
 * заводили ДУБЛИ: у `MissingItem` три узла — настоящее объявление в `events.ts`
 * и два пересылающих, — и на графе три одинаковые подписи, из которых связи
 * есть только у одной. Читатель кликал наугад и решал, что граф сломан.
 */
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
 * Вынесено наружу и проверяется тестами отдельно от похода к модели —
 * это единственное место, отделяющее разбор на сущности от правдоподобной
 * прозы о несуществующем.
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

    /**
     * Стили не разбираются на сущности — см. `isStyleSheet`. Файл остаётся
     * частью с описанием от Инженера, но без узлов: у таблицы стилей нет
     * того, к чему обращаются снаружи.
     */
    if (isStyleOnly(representation.relPaths)) {
      representation.nodes = [];
      itemDone(what, Date.now() - startedAt, 'стили: без сущностей');

      return 0;
    }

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
      },
      // Провал разбора на сущности не должен ронять прогон: страница части
      // останется без узлов, но остальное о ней уже известно.
      { nodes: [] },
    );

    const proposed = answer?.nodes ?? [];
    const survived = acceptNodes(proposed, input.being, input.store, representation.relPaths);
    rejected += proposed.length - survived.length;

    /**
     * Методы добавляются после проверки классов и не проходят через модель
     * обнаружения: их строки уже в коде. Проверке они не нужны — в отличие
     * от описания, которое модель могла выдумать, здесь выдумки нет.
     */
    const methods = methodsOf(survived, input.being, input.store);
    representation.nodes = [...survived, ...methods];
    itemDone(
      what,
      Date.now() - startedAt,
      `сущностей ${survived.length}, методов ${methods.length}`,
    );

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
