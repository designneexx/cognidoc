import type { RoleAnalystOutput } from '../../authors/roleAnalyst';
import { roleAnalystSpec } from '../../authors/roleAnalyst';
import { consultOrFallback, type AuthorContext } from '../../authors/types';
import type {
  Being,
  Capability,
  DependencyGraph,
  EntityNode,
  EpistemicVerdict,
  FileNode,
  FileRepresentation,
} from '../../types';
import type { SymbolIndex } from '../being/symbolIndex';
import { acceptCapabilities, nodeKey } from '../emit/capabilities';
import { dependenciesOf, dependentsOf, usagesOf } from '../graph/usages';
import { itemDone, itemFailed, itemStarted } from '../io/logger';
import { roleMatches, type AnatomyRolesContext } from './anatomy';
import { runPool } from './scheduler';

/**
 * SystemModel. Прогон Аналитика роли по файлам.
 *
 * Собирает материал — места использования каждого узла и назначения соседей
 * по графу — и раскладывает ответ обратно по узлам. Имена сверяются: автор
 * описывает только те сущности, которые до него прошли проверку Анатома,
 * и выдумать новую в этом шаге нельзя.
 */

export type RolesInput = {
  representations: Map<string, FileRepresentation>;
  verdicts: Map<string, EpistemicVerdict>;
  index: SymbolIndex;
  being: Being;
  graph: DependencyGraph;
  fileById: Map<string, FileNode>;
  usageLimit: number;
  /** Закрытый перечень возможностей проекта. Узел выбирает имя из него. */
  vocabulary: Capability[];
};

export type RolesResult = { described: number; tagged: number };

/**
 * Имя сущности для Аналитика: `Bench.run`, а не `run`.
 *
 * В одной компоненте бывает два метода с одинаковым именем, и карта ответов
 * по голому имени прикрепляла одно описание к обоим. Граф при этом продолжает
 * жить по `name`: связи в документации называют метод без владельца.
 */
function qualified(node: EntityNode): string {
  return node.owner ? `${node.owner}.${node.name}` : node.name;
}

/** Нормализация тега: словарь и так поплывёт, регистр плодить незачем. */
function normaliseTags(tags: string[]): string[] {
  const cleaned = tags
    .map((tag) => tag.trim().toLowerCase())
    .filter((tag) => tag.length > 1 && tag.length <= 40);

  return [...new Set(cleaned)].slice(0, 6);
}

/** Предел подписи: длинная строка ломает навигацию так же, как её отсутствие. */
const LABEL_LIMIT = 70;

/**
 * Смысловое имя сущности.
 *
 * Модель иногда отвечает на «что делает» целым абзацем или, наоборот,
 * повторяет имя из кода. Оба случая бесполезны в навигации: первое не
 * помещается, второе не сообщает ничего нового. Поэтому длинное режется
 * по границе слова, а совпавшее с именем в коде отбрасывается вовсе —
 * читатель и так увидит исходное имя рядом.
 */
function normaliseLabel(label: string | undefined, name: string): string | undefined {
  const text = (label ?? '').trim().replace(/\s+/g, ' ').replace(/[.;]$/, '');
  if (text.length === 0) return undefined;

  const lower = text.toLowerCase();
  if (lower === name.toLowerCase()) return undefined;

  if (text.length <= LABEL_LIMIT) return text;

  const cut = text.slice(0, LABEL_LIMIT);
  const space = cut.lastIndexOf(' ');

  return `${space > LABEL_LIMIT / 2 ? cut.slice(0, space) : cut}…`;
}

function neighboursOf(
  representation: FileRepresentation,
  input: RolesInput,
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

function entityKey(entity: EntityNode): string {
  return JSON.stringify([entity.relPath, entity.name, entity.fromLine, entity.toLine]);
}

/** Роль из ответа автора — то, что он прислал на одну сущность. */
type RoleNode = RoleAnalystOutput['nodes'][number];

/**
 * Роль для узла: точное имя, голое (если оно единственное) или имя с лишним
 * префиксом.
 *
 * Модель иногда пишет `planner-plan.test.ts.ROOT` — имя файла перед именем
 * сущности. Без третьего правила такая роль не находила адресата: сущность
 * оставалась без detail и тегов, а отчёт заполнялся ложными «роль для
 * неизвестной сущности».
 */
function findRole(nodes: RoleNode[], node: EntityNode, sameName: number): RoleNode | undefined {
  const exact = nodes.find((item) => item.name === qualified(node));
  if (exact) return exact;

  if (sameName === 1) {
    const bare = nodes.find((item) => item.name === node.name);
    if (bare) return bare;
  }

  return nodes.find((item) => roleMatches(item.name, node));
}

/**
 * Прямые связи узла — один шаг, а не всё достижимое.
 *
 * Прежде здесь стоял обход в ширину до исчерпания: собиралось транзитивное
 * замыкание, и «зависимостию» считалось всё, до чего можно дойти по цепочке.
 * На корпусе проекта это давало у `conduct` 169 записей при медиане 1: в
 * графе категории такой узел рисовал 169 линий, и читать его было невозможно.
 *
 * Транзитивное замыкание — не ошибка счёта, а другой факт: «через что связано»
 * вместо «от чего зависит». Смешивать их в одном поле нельзя, потому что
 * читатель не может отличить прямую зависимость от дальней: на экране они
 * выглядят одинаково. Прямые связи остаются здесь; цепочку при нужде можно
 * пройти по ним же, шаг за шагом.
 */
function directRelationsOf(
  node: EntityNode,
  entities: EntityNode[],
  input: RolesInput,
  direction: 'dependencies' | 'dependents',
): { entity: EntityNode; usages: ReturnType<typeof usagesOf> }[] {
  const findRelations = direction === 'dependencies' ? dependenciesOf : dependentsOf;
  const seen = new Set([entityKey(node)]);
  const result: { entity: EntityNode; usages: ReturnType<typeof usagesOf> }[] = [];

  for (const relation of findRelations(node, entities, input.index, input.being, input.graph)) {
    const key = entityKey(relation.entity);
    if (seen.has(key)) continue;

    seen.add(key);
    result.push(relation);
  }

  return result;
}

/**
 * Контекст сущностей для объединённого вызова.
 *
 * Считается до обращения к модели: объединённый автор получает связи вместе
 * с сущностями, а не досчитывает их сам. Побочный результат — те же данные
 * остаются в узлах для следующих фаз, как и прежде.
 */
export function attachContext(
  representations: Map<string, FileRepresentation>,
  input: RolesInput,
): Map<FileRepresentation, AnatomyRolesContext[]> {
  const targets = [...representations.values()].filter(
    (representation) => (representation.nodes ?? []).length > 0,
  );
  const allEntities = targets.flatMap((representation) => representation.nodes ?? []);
  const result = new Map<FileRepresentation, AnatomyRolesContext[]>();

  for (const representation of targets) {
    const nodes = representation.nodes ?? [];
    const contexts: AnatomyRolesContext[] = [];

    for (const node of nodes) {
      const relation = (direction: 'dependencies' | 'dependents') =>
        directRelationsOf(node, allEntities, input, direction).map(({ entity, usages }) => ({
          name: entity.name,
          relPath: entity.relPath,
          fromLine: entity.fromLine,
          toLine: entity.toLine,
          description: allEntities.find(
            (item) =>
              item.name === entity.name &&
              item.fromLine === entity.fromLine &&
              item.toLine === entity.toLine,
          )?.description,
          usages,
          declaration: entity.declaration,
          selfDescriptveness: entity.selfDescriptveness,
        }));

      node.dependencies = relation('dependencies');
      node.dependents = relation('dependents');
      contexts.push({
        key: nodeKey(node),
        usages: usagesOf(node, input.index, input.being, input.graph, input.usageLimit),
        dependencies: node.dependencies,
        dependents: node.dependents,
      });
    }

    result.set(representation, contexts);
  }

  return result;
}

/**
 * Ролевая часть объединённого ответа — та же сверка, что была отдельным прогоном.
 *
 * Ключи по-прежнему строятся по имени (`Bench.run`), а не по `nodeKey`:
 * объединённый автор видит сущности с их ключами, но отвечает по именам,
 * и сверка остаётся прежней. Это сохраняет и прежние правила: голое имя
 * принимается только если оно единственное.
 */
export function applyRoles(
  representations: Map<string, FileRepresentation>,
  vocabulary: Capability[],
  answer: Pick<RoleAnalystOutput, 'nodes' | 'whyDepends' | 'howUsed' | 'whatPresupposed'>,
): RolesResult {
  let described = 0;
  let tagged = 0;

  for (const representation of representations.values()) {
    const nodes = representation.nodes ?? [];
    if (nodes.length === 0) continue;

    // Сверка по именам: автор описывает уже проверенные сущности и не может
    // добавить новую. Несовпавшее имя просто не находит, к чему прикрепиться.
    const plain = new Map<string, number>();
    for (const node of nodes) plain.set(node.name, (plain.get(node.name) ?? 0) + 1);

    for (const node of nodes) {
      const enriched = findRole(answer.nodes ?? [], node, plain.get(node.name) ?? 0);
      if (!enriched) continue;

      node.detail = enriched.detail;
      node.tags = normaliseTags(enriched.tags ?? []);
      /**
       * Имя не из словаря отбрасывается здесь, а не на фронте: сослаться на
       * возможность, которой нет в перечне, некуда — страницы для неё не
       * существует, и читатель увидел бы ярлык без перехода.
       */
      node.capabilities = acceptCapabilities(enriched.capabilities ?? [], vocabulary);
      node.label = normaliseLabel(enriched.label, node.name);

      described++;
      if (node.tags.length > 0) tagged++;
    }

    representation.whyDepends = answer.whyDepends;
    representation.howUsed = answer.howUsed;
    representation.whatPresupposed = answer.whatPresupposed;
  }

  return { described, tagged };
}

export async function runRoleAnalyst(ctx: AuthorContext, input: RolesInput): Promise<RolesResult> {
  const targets = [...input.representations.values()].filter(
    (representation) => (representation.nodes ?? []).length > 0,
  );
  const allEntities = targets.flatMap((representation) => representation.nodes ?? []);

  let described = 0;
  let tagged = 0;

  const results = await runPool(targets, ctx.config.concurrency, async (representation) => {
    const what = representation.relPaths.join(', ');
    itemStarted(what);
    const startedAt = Date.now();

    const nodes = representation.nodes ?? [];
    for (const node of nodes) {
      node.dependencies = directRelationsOf(node, allEntities, input, 'dependencies').map(
        ({ entity, usages }) => ({
          name: entity.name,
          relPath: entity.relPath,
          fromLine: entity.fromLine,
          toLine: entity.toLine,
          description: allEntities.find(
            (item) =>
              item.name === entity.name &&
              item.fromLine === entity.fromLine &&
              item.toLine === entity.toLine,
          )?.description,
          usages,
          declaration: entity.declaration,
          selfDescriptveness: entity.selfDescriptveness,
        }),
      );

      node.dependents = directRelationsOf(node, allEntities, input, 'dependents').map(
        ({ entity, usages }) => ({
          name: entity.name,
          relPath: entity.relPath,
          fromLine: entity.fromLine,
          toLine: entity.toLine,
          description: allEntities.find(
            (item) =>
              item.name === entity.name &&
              item.fromLine === entity.fromLine &&
              item.toLine === entity.toLine,
          )?.description,
          usages,
          declaration: entity.declaration,
          selfDescriptveness: entity.selfDescriptveness,
        }),
      );
    }
    const verdict = input.verdicts.get(representation.componentId);

    const answer = await consultOrFallback(
      ctx,
      roleAnalystSpec,
      {
        relPaths: representation.relPaths,
        purpose: representation.purpose,
        nodes: nodes.map((node) => ({
          name: qualified(node),
          kind: node.kind,
          description: node.description,
          usages: usagesOf(node, input.index, input.being, input.graph, input.usageLimit),
          dependencies: node.dependencies || [],
          dependents: node.dependents,
          selfDescriptveness: node.selfDescriptveness,
          declaration: node.declaration,
        })),
        dependencies: neighboursOf(representation, input, 'dependencies'),
        dependents: neighboursOf(representation, input, 'dependents'),
        presupposes: verdict?.presupposes ?? [],
        placement: verdict?.reason ?? '',
        capabilities: input.vocabulary.map((capability) => ({
          name: capability.name,
          rationale: capability.rationale,
        })),
      },
      { nodes: [], whyDepends: '', howUsed: '', whatPresupposed: '' },
    );

    // Сверка по именам: автор описывает уже проверенные сущности и не может
    // добавить новую. Несовпавшее имя просто не находит, к чему прикрепиться.
    const plain = new Map<string, number>();
    for (const node of nodes) plain.set(node.name, (plain.get(node.name) ?? 0) + 1);

    for (const node of nodes) {
      const enriched = findRole(answer.nodes, node, plain.get(node.name) ?? 0);
      if (!enriched) continue;

      node.detail = enriched.detail;
      node.tags = normaliseTags(enriched.tags ?? []);
      /**
       * Имя не из словаря отбрасывается здесь, а не на фронте: сослаться на
       * возможность, которой нет в перечне, некуда — страницы для неё не
       * существует, и читатель увидел бы ярлык без перехода.
       */
      node.capabilities = acceptCapabilities(enriched.capabilities ?? [], input.vocabulary);
      node.label = normaliseLabel(enriched.label, node.name);

      described++;
      if (node.tags.length > 0) tagged++;
    }

    representation.whyDepends = answer.whyDepends;
    representation.howUsed = answer.howUsed;
    representation.whatPresupposed = answer.whatPresupposed;

    itemDone(what, Date.now() - startedAt, `описано сущностей ${answer.nodes.length}`);

    return answer.nodes.length;
  });

  for (const result of results) {
    if (!result.ok) itemFailed('разбор роли', String(result.error));
  }

  return { described, tagged };
}
