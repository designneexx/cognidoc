import type { Capability } from '../../types';
import {
  technicalCategoryOf,
  isTechnicalCategory,
  BUILD_CATEGORY,
  TEST_CATEGORY,
} from '../graph/technical';

/**
 * SystemModel. Правила отнесения сущности к категории.
 *
 * Возможность сущности ставит модель, и до сих пор проверялось только одно:
 * есть ли такое имя в словаре. Легальное имя при этом может быть необоснованным —
 * `roleAnalyst` видел файл целиком и присваивал ключам `package.json` продуктовые
 * возможности, потому что файл лежал рядом с исходниками. В замере на этом
 * проекте таких отнесений было достаточно, чтобы `package.json` попал в
 * «предоставление сервиса документации через HTTP».
 *
 * Здесь два независимых основания, и оба проверяются до публикации.
 *
 * Первое — путь и тип файла. Роль служебного файла видна из пути и решается
 * кодом, а не суждением: тест не может одновременно быть механизмом продукта,
 * каким бы ни было описание его функции. Второе — содержание сущности: тип,
 * объявление и описание сравниваются с признаком возможности. Узел без
 * признака категорию не получает — читать его будет в «Прочем», и это честнее
 * отнесения наугад.
 *
 * Правило действует на уровне сущности, а не файла. Файл конфигурации может
 * содержать продуктовый тип, и тогда тип останется продуктовым, а ключи уйдут
 * в служебную группу: разделение идёт по тому, ради чего написана сущность,
 * а не по тому, куда её положили.
 */

export type ClassifiedNode = {
  name: string;
  kind: string;
  description: string;
  declaration?: string;
  tags?: string[];
  relPath: string;
};

export type Assignment = {
  /** Итоговая категория или `undefined`, если оснований не хватило. */
  category?: string;
  /**
   * На чём держится отнесение.
   *
   * `path` — служебный файл, сильнее всего и решается кодом.
   * `content` — содержание сущности совпало с признаком возможности.
   * `model` — названо моделью, которая видела описание и места использования.
   *   Слабее содержания, но это не догадка: `roleAnalyst` разбирал именно эту
   *   сущность и её вызовы. Требовать совпадения слов от всех значило бы
   *   отправить в «Прочее» почти весь корпус — это не строгость, а потеря.
   * `insufficient` — оснований нет вовсе: ни пути, ни названия, ни описания.
   */
  basis: 'path' | 'content' | 'model' | 'insufficient';
  /** Что именно совпало: для пути — признак, для содержания — слова. */
  evidence: string[];
};

/** Служебный файл: возможность продукта на его сущности не переносится. */
export function technicalCategoryFor(relPath: string): string | undefined {
  return technicalCategoryOf([relPath]);
}

/**
 * Признаки возможности для сравнения с содержанием.
 *
 * Слова берутся из названия и обоснования, а не из описания категории:
 * описание пишет Синтетик, оно длинное и общее, и совпадение с ним ничего
 * не доказывает. Короткие слова отбрасываются — «и», «в», «для» совпадут везде.
 */
const MIN_WORD = 4;

const STOP = new Set([
  'через',
  'только',
  'чтобы',
  'между',
  'после',
  'перед',
  'когда',
  'который',
  'которая',
  'которые',
  'этого',
  'этой',
  'этом',
  'также',
  'такого',
]);

function stems(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length >= MIN_WORD && !STOP.has(word))
    .map((word) => word.slice(0, Math.max(MIN_WORD, Math.ceil(word.length * 0.6))));
}

export type CapabilitySignature = {
  name: string;
  stems: Set<string>;
};

/**
 * Подписи возможностей: по ним проверяется содержание сущности.
 *
 * Строятся один раз на прогон. Сравнение идёт по началу слова, а не по слову
 * целиком: «кэширование» и «кэшировать» в этом словаре — одна подпись.
 */
export function signaturesOf(vocabulary: Capability[]): CapabilitySignature[] {
  return vocabulary.map((capability) => ({
    name: capability.name,
    stems: new Set(stems(`${capability.name} ${capability.rationale}`)),
  }));
}

function contentMatches(node: ClassifiedNode, signature: CapabilitySignature): string[] {
  const haystack = stems(
    `${node.name} ${node.kind} ${node.description} ${node.declaration ?? ''} ${(node.tags ?? []).join(' ')}`,
  );

  const hits = haystack.filter((word) =>
    [...signature.stems].some((needle) => word.startsWith(needle) || needle.startsWith(word)),
  );

  return [...new Set(hits)];
}

/**
 * Сколько слов должно совпасть.
 *
 * Одно слово — шум: «проверка» встречается в описании половины сущностей
 * проекта. Порог растёт вместе с длиной названия: у возможности из пяти слов
 * два совпадения случайны, у возможности из двух — уже нет.
 */
function thresholdOf(name: string): number {
  const size = stems(name).length;

  return size <= 2 ? 1 : 2;
}

/**
 * Отнесение сущности к категории.
 *
 * Порядок проверок задан и определяет, что важнее.
 *
 * Сначала путь: служебный файл не может быть частью возможности продукта,
 * каким бы ни было описание её функции. Это единственная проверка, которая
 * решает точно, — она и стоит первой.
 *
 * Потом содержание: если слова возможности действительно встречаются в типе,
 * объявлении и описании сущности, отнесение подтверждено кодом, а не доверием.
 *
 * Последним — имя, названное моделью. Оно принимается, но с явной пометкой,
 * что это слабее: читатель и проверяющий видят разницу между «подтверждено
 * содержанием» и «названо автором разбора».
 */
export function classifyNode(params: {
  node: ClassifiedNode;
  proposed?: string[];
  signatures: CapabilitySignature[];
}): Assignment {
  const technical = technicalCategoryFor(params.node.relPath);

  if (technical) {
    return {
      category: technical,
      basis: 'path',
      evidence: [
        `путь служебный: ${technical === TEST_CATEGORY ? 'тесты' : 'конфигурация и сборка'}`,
      ],
    };
  }

  const proposed = params.proposed ?? [];
  const allowed = new Map(params.signatures.map((item) => [item.name, item]));

  for (const name of proposed) {
    if (isTechnicalCategory(name)) continue;

    const signature = allowed.get(name);
    if (!signature) continue;

    const hits = contentMatches(params.node, signature);
    if (hits.length >= thresholdOf(name)) {
      return { category: name, basis: 'content', evidence: hits.slice(0, 6) };
    }
  }

  const named = proposed.find((name) => allowed.has(name) && !isTechnicalCategory(name));
  if (named) {
    return { category: named, basis: 'model', evidence: ['названо при разборе роли'] };
  }

  return {
    category: undefined,
    basis: 'insufficient',
    evidence: proposed.length > 0 ? ['названная возможность не подтвердилась содержанием'] : [],
  };
}

/** Служебная группа для остатка: сущности, которым оснований не хватило. */
export const UNGROUPED = 'Прочее';

export function fallbackCategory(assignment: Assignment): string {
  return assignment.category ?? UNGROUPED;
}

/** Узел с проставленной категорией. Поля те же, что публикуются на странице. */
export type Categorized<T extends ClassifiedNode & { capabilities?: string[] }> = T & {
  category?: string;
  categoryBasis?: Assignment['basis'];
  categoryEvidence?: string[];
};

/**
 * Проставляет категорию каждому узлу корпуса.
 *
 * Одна точка, потому что потребителей двое: страница части и навигация по
 * возможностям. Пока классификация была размазана по обоим, страница и
 * каталог могли показать разные категории для одного узла — и расхождение
 * заметил бы читатель, а не тест.
 */
export function applyClassification<T extends ClassifiedNode & { capabilities?: string[] }>(
  nodes: T[],
  vocabulary: Capability[],
): Categorized<T>[] {
  const signatures = signaturesOf(vocabulary);

  return nodes.map((node) => {
    const assignment = classifyNode({
      node,
      proposed: node.capabilities ?? [],
      signatures,
    });

    return {
      ...node,
      ...(assignment.category ? { category: assignment.category } : {}),
      categoryBasis: assignment.basis,
      ...(assignment.evidence.length > 0 ? { categoryEvidence: assignment.evidence } : {}),
    };
  });
}

export { BUILD_CATEGORY, TEST_CATEGORY };
