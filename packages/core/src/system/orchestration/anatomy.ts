import { anatomyRolesSpec } from '../../authors/anatomyRoles';
import { checkEvidence } from '../../authors/critic';
import { consultOrFallback, type AuthorContext } from '../../authors/types';
import { entitiesOf, filesOf, nodeOf, type SyntaxEntity } from '../../syntax/entities';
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
import type { SymbolIndex } from '../being/symbolIndex';
import { nodeKey } from '../emit/capabilities';
import { dependenciesOf, dependentsOf, usagesOf } from '../graph/usages';
import { itemDone, itemFailed, itemStarted, warn } from '../io/logger';
import { runPool } from './scheduler';

/**
 * SystemModel. Сущности файлов: дерево находит, модель объясняет.
 *
 * Список сущностей приходит из Tree-sitter — имена, виды и диапазоны там,
 * где они объявлены. Модель пишет описание и роль. Объединение этих двух
 * работ в одном вызове не только экономит запрос: два текста об одной
 * сущности пишутся за один заход и не расходятся, а согласованность между
 * ними проверяется кодом (`consistencyProblems`).
 *
 * Проверки остаются раздельными: описание проходит `acceptNodes` (путь,
 * подтверждение строк, имя, отсев пересылок), роль — сверку по именам,
 * словарь и нормализацию в `applyRoles`. Общая схема проверяет форму ответа;
 * смысловую согласованность частей проверяет отдельная функция.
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

/** Ровно та часть ответа, которую применяет Аналитик роли. */
export type RolesPayload = {
  nodes: { name: string; detail: string; tags: string[]; capabilities: string[]; label: string }[];
  whyDepends: string;
  howUsed: string;
  whatPresupposed: string;
};

export type AnatomyResult = {
  accepted: number;
  rejected: number;
  /** Ролевая часть по представлению: применяется отдельной проверкой. */
  roles: Map<FileRepresentation, RolesPayload>;
  /** Сколько узлов модель описала — по ним видно, сработала ли фаза. */
  described: number;
};

/**
 * Таблица стилей: читается, но на сущности не делится.
 *
 * Промпт требует «верхнеуровневые сущности, к которым можно обратиться
 * снаружи». У CSS такого нет: `:root` и `.sidebar__search` — селекторы,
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

/** Исходник с номерами строк: по нему модель читает, а не угадывает. */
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

function neighboursOf(
  representation: FileRepresentation,
  input: AnatomyInput,
  direction: 'dependencies' | 'dependents',
): { relPath: string; purpose: string }[] {
  const ids = representation.relPaths
    .map((relPath) => input.being.files.find((file) => file.relPath === relPath)?.id)
    .filter((id): id is string => id !== undefined);

  const related = new Set(ids.flatMap((id) => [...(input.graph[direction].get(id) ?? [])]));

  return [...related]
    .map((id) => input.fileById.get(id)?.relPath)
    .filter((relPath): relPath is string => relPath !== undefined)
    .map((relPath) => ({
      relPath,
      purpose:
        [...input.representations.values()].find((item) => item.relPaths.includes(relPath))
          ?.purpose ?? '',
    }))
    .filter((item) => item.purpose.length > 0)
    .slice(0, 12);
}

/** Описание, если модель его не дала: факт вместо догадки. */
function fallbackDescription(entity: SyntaxEntity): string {
  const owner = entity.owner ? `${entity.owner}.` : '';

  return `${entity.kind} ${owner}${entity.name}: объявление найдено в коде, описание не получено.`;
}

/**
 * Сущности компоненты вместе с деревом.
 *
 * Собирается один раз: тот же список идёт и в контекст связей, и в проверку,
 * и повторный проход по диску разошёлся бы с первым.
 */
export function entitiesFor(
  representation: FileRepresentation,
  input: AnatomyInput,
): SyntaxEntity[] {
  return entitiesOf({
    files: filesOf(input.being, representation.relPaths),
    store: input.store,
    index: input.syntax,
  });
}

export type Discovered = {
  representation: FileRepresentation;
  entities: SyntaxEntity[];
  what: string;
};

/**
 * Шаг один: что в файле есть.
 *
 * Модель здесь не участвует — только дерево. Отдельным шагом это нужно
 * потому, что между ним и описанием встают фазы 6 и 7: их вход зависит от
 * состава представлений, но не от описаний сущностей.
 */
export function discover(
  representations: Map<string, FileRepresentation>,
  input: AnatomyInput,
): Discovered[] {
  return [...representations.values()].map((representation) => {
    const what = representation.relPaths.join(', ');

    // «Начал» печатается в фазе 8, вместе с «готово»: здесь работа только
    // собирает материал, а засчитывается она там, где заканчивается.
    if (isStyleOnly(representation.relPaths)) {
      representation.nodes = [];

      return { representation, entities: [], what };
    }

    return { representation, entities: entitiesFor(representation, input), what };
  });
}

export type AnatomyRolesContext = {
  key: string;
  usages: { relPath: string; line: number; text: string }[];
  dependencies: EntityNode['dependencies'];
  dependents: EntityNode['dependents'];
};

export type ContextInput = {
  index: SymbolIndex;
  being: Being;
  graph: DependencyGraph;
  usageLimit: number;
};

/**
 * Скелет узла для расчёта связей.
 *
 * Связи считаются по имени и строкам — описания для этого не нужны, поэтому
 * контекст собирается до обращения к модели. Иначе роли нельзя было бы
 * передать в том же вызове, что и сущности, и объединение потеряло бы смысл.
 *
 * Компромисс, принимаемый осознанно: сосед из другой компоненты приходит без
 * модельного описания — его пишет тот же вызов, но для своего файла. Взамен
 * у автора есть объявление и настоящие места использования, то есть более
 * проверяемое основание, чем чужой пересказ.
 */
function skeletonOf(entity: SyntaxEntity): EntityNode {
  return {
    name: entity.name,
    ...(entity.owner ? { owner: entity.owner } : {}),
    kind: entity.kind,
    description: '',
    relPath: entity.relPath,
    fromLine: entity.fromLine,
    toLine: entity.toLine,
    declaration: entity.declaration,
    selfDescriptveness: 0,
    dependencies: [],
    dependents: [],
    tags: [],
    capabilities: [],
  };
}

function relationOf(
  node: EntityNode,
  all: EntityNode[],
  input: ContextInput,
  direction: 'dependencies' | 'dependents',
): EntityNode['dependencies'] {
  const find = direction === 'dependencies' ? dependenciesOf : dependentsOf;

  return find(node, all, input.index, input.being, input.graph).map(({ entity, usages }) => ({
    name: entity.name,
    relPath: entity.relPath,
    fromLine: entity.fromLine,
    toLine: entity.toLine,
    description: entity.description || undefined,
    usages,
    declaration: entity.declaration,
    selfDescriptveness: entity.selfDescriptveness,
  }));
}

/** Контекст каждой сущности: связи и места использования. */
export function contextsOf(
  discovered: Discovered[],
  input: ContextInput,
): Map<string, AnatomyRolesContext> {
  const all = discovered.flatMap((item) => item.entities.map(skeletonOf));
  const byKey = new Map(all.map((node) => [nodeKey(node), node]));
  const result = new Map<string, AnatomyRolesContext>();

  for (const item of discovered) {
    for (const entity of item.entities) {
      const node = byKey.get(nodeKey(skeletonOf(entity)));
      if (!node) continue;

      /**
       * Ключ — `nodeKey`, а не `entity.key` (`имя@строка`): по нему контекст
       * ищет `applyRelations` после того, как узлы пересобраны из ответа.
       * Разные схемы адресации давали промах на каждом узле, и связи
       * оставались в промпте, но не попадали в документацию.
       */
      result.set(nodeKey(node), {
        key: nodeKey(node),
        usages: usagesOf(node, input.index, input.being, input.graph, input.usageLimit),
        dependencies: relationOf(node, all, input, 'dependencies'),
        dependents: relationOf(node, all, input, 'dependents'),
      });
    }
  }

  return result;
}

/**
 * Согласованность частей одного ответа.
 *
 * Схема проверяет форму, но не смысл: модель может описать сущность как
 * «кэширует ответы» и тут же сказать про неё «только логирует». Обе строки
 * пройдут валидацию, а читатель получит два несовместимых утверждения.
 *
 * Проверка намеренно грубая: она ловит не тонкие противоречия, а расхождение
 * в составе — сущность описана, но роли не получила (и наоборот), либо роль
 * пришла под ключом, которого нет в списке. Тонкие расхождения формулировок
 * код не различает и не должен: это работа модели, а не регулярки.
 */
/**
 * Совпадает ли имя из роли с сущностью.
 *
 * Модель иногда приписывает к имени файл: `planner-plan.test.ts.ROOT` или
 * `путь/файл.ts#page`. Точное сравнение считало такие роли неизвестными,
 * и они пропадали: сущность оставалась без detail и тегов, а отчёт заполнялся
 * ложными «роль для неизвестной сущности».
 *
 * Сравнивается только полное имя — `Owner.name` или голое для верхнего уровня.
 * Голый хвост без владельца не принимается: `other.run` не должен прилипнуть
 * к `Bench.run` просто потому, что совпало последнее слово.
 */
export function roleMatches(name: string, entity: { name: string; owner?: string }): boolean {
  const full = entity.owner ? `${entity.owner}.${entity.name}` : entity.name;

  if (name === full) return true;

  return name.endsWith(`.${full}`) || name.endsWith(`/${full}`) || name.endsWith(`#${full}`);
}

export function consistencyProblems(params: {
  entities: { key: string; name: string; owner?: string }[];
  descriptions: { key: string }[];
  roles: { name: string }[];
}): string[] {
  const problems: string[] = [];
  const keys = new Set(params.entities.map((entity) => entity.key));
  const described = new Set(params.descriptions.map((item) => item.key));

  for (const entity of params.entities) {
    if (!described.has(entity.key)) problems.push(`сущность ${entity.key} не описана`);
  }

  for (const item of params.descriptions) {
    if (!keys.has(item.key)) problems.push(`описание для неизвестного ключа ${item.key}`);
  }

  for (const role of params.roles) {
    // Роль по имени, а не по ключу: объединённый автор отвечает по именам.
    const known = params.entities.some((entity) => roleMatches(role.name, entity));

    if (!known) {
      problems.push(`роль для неизвестной сущности ${role.name}`);
    }
  }

  return problems;
}

export async function runAnatomist(
  ctx: AuthorContext,
  input: AnatomyInput & EnrichInput,
): Promise<AnatomyResult> {
  let rejected = 0;
  let described = 0;
  const roles = new Map<FileRepresentation, RolesPayload>();

  const results = await runPool(input.discovered, ctx.config.concurrency, async (item) => {
    const { representation, entities, what } = item;
    const startedAt = Date.now();
    itemStarted(what);

    if (entities.length === 0) {
      representation.nodes = [];
      itemDone(what, Date.now() - startedAt, 'сущностей нет');

      return 0;
    }

    const verdict = input.presupposesOf(representation);

    const answer = await consultOrFallback(
      ctx,
      anatomyRolesSpec,
      {
        relPaths: representation.relPaths,
        purpose: representation.purpose,
        source: sourceOf(representation.relPaths, input),
        entities: entities.map((entity) => ({
          key: entity.key,
          name: entity.name,
          kind: entity.kind,
          ...(entity.owner ? { owner: entity.owner } : {}),
          fromLine: entity.fromLine,
          toLine: entity.toLine,
          declaration: entity.declaration,
        })),
        contexts: entities.flatMap((entity) => {
          // Тот же ключ, что в `contextsOf`: иначе контекст не найдётся.
          const context = input.contexts.get(nodeKey(entity));

          return context ? [context] : [];
        }),
        dependencies: neighboursOf(representation, input, 'dependencies'),
        dependents: neighboursOf(representation, input, 'dependents'),
        connections: (representation.resolved ?? [])
          .filter((entry) => entry.answered)
          .map((entry) => ({ question: entry.question, answer: entry.answer })),
        presupposes: verdict.presupposes,
        placement: verdict.placement,
        capabilities: input.capabilities,
      },
      // Обе части погашены: работа не сделана, и это видно по пустому ответу.
      {},
    );

    const descriptions = answer.descriptions ?? [];
    const roleNodes = answer.nodes ?? [];

    const problems = consistencyProblems({
      entities: entities.map((entity) => ({
        key: entity.key,
        name: entity.name,
        ...(entity.owner ? { owner: entity.owner } : {}),
      })),
      descriptions,
      roles: roleNodes,
    });

    if (problems.length > 0) {
      // Не отбрасываем: обе части по отдельности прошли форму. Но расхождение
      // должно быть видно в отчёте, а не тонуть в «ответ получен».
      //
      // Именно warn, а не itemDone: работа засчитывается один раз, ниже.
      // Второй itemDone на ту же единицу давал счётчик больше общего числа
      // работ — в журнале это выглядело как «128% фазы».
      warn(`${what}: расхождение частей — ${problems.slice(0, 2).join('; ')}`);
    }

    const byKey = new Map(descriptions.map((entry) => [entry.key, entry]));
    const nodes = entities.map((entity) => {
      const found = byKey.get(entity.key);

      return {
        ...nodeOf(entity, found?.description ?? fallbackDescription(entity)),
        ...(found ? { selfDescriptveness: found.selfDescriptveness } : {}),
      };
    });

    const survived = acceptNodes(nodes, input.being, input.store, representation.relPaths);
    rejected += nodes.length - survived.length;
    representation.nodes = survived;
    described += descriptions.length;

    /**
     * Ролевая часть сохраняется рядом с ответом, а не применяется здесь:
     * её сверка — отдельная проверка, и смешивать её с проверкой описаний
     * значит потерять границу между «сущность есть в коде» и «роль сошлась
     * с сущностью».
     */
    roles.set(representation, {
      nodes: roleNodes,
      whyDepends: answer.whyDepends ?? '',
      howUsed: answer.howUsed ?? '',
      whatPresupposed: answer.whatPresupposed ?? '',
    });

    itemDone(
      what,
      Date.now() - startedAt,
      `сущностей ${survived.length}, описаний ${descriptions.length}, ролей ${roleNodes.length}`,
    );

    return representation.nodes.length;
  });

  for (const result of results) {
    if (!result.ok) itemFailed('разбор на сущности', String(result.error));
  }

  return {
    accepted: input.discovered.reduce(
      (total, item) => total + (item.representation.nodes?.length ?? 0),
      0,
    ),
    rejected,
    roles,
    described,
  };
}

export type EnrichInput = {
  /** Материал, собранный шагом `discover`. */
  discovered: Discovered[];
  /** Что надо понимать до части: вердикт Эпистемолога. */
  presupposesOf: (representation: FileRepresentation) => {
    presupposes: string[];
    placement: string;
  };
  /** Закрытый перечень возможностей: имя выбирается из него. */
  capabilities: { name: string; rationale: string }[];
  /** Связи и места использования по ключу сущности. */
  contexts: Map<string, AnatomyRolesContext>;
};
