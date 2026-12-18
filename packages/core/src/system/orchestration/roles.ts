import type { RoleAnalystOutput } from '../../authors/roleAnalyst';
import type { Capability, EntityNode, FileRepresentation } from '../../types';
import { acceptCapabilities } from '../emit/capabilities';
import { roleMatches } from './anatomy';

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
