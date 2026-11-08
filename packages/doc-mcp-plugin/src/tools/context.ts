import type { DocIndex } from '../docs/load';
import type { DocPage } from '../docs/types';

/**
 * Ключевой инструмент плагина: контекст вокруг файла или сущности.
 *
 * Он отвечает на вопрос, который не решают ни чтение файла, ни поиск по коду:
 * что сломается, если это тронуть. Ответ уже посчитан генератором — в графе
 * `dependents`, — и его достаточно достать, не читая исходники.
 */

export type FileContext = {
  page: DocPage;
  /** Страницы, которые на неё опираются (уровень файла). */
  usedBy: DocPage[];
  /** Страницы, на которые она опирается. */
  dependsOn: DocPage[];
  /** Сущности этой страницы, от которых зависят другие файлы. */
  hotEntities: {
    name: string;
    relPath: string;
    fromLine: number;
    toLine: number;
    dependents: number;
  }[];
  /** Предупреждения: связи, которых в документации нет. */
  warnings: string[];
};

/**
 * Собирает контекст файла.
 *
 * Связи ищутся в двух местах, потому что генератор пишет их в двух: на уровне
 * страницы (`dependsOn`/`usedBy`, заполнены у 68 страниц из 112) и на уровне
 * сущностей (`nodes[].dependencies`/`dependents`, заполнены почти всегда).
 * Брать только первое значило бы молча терять связи у 44 страниц — ровно тот
 * дефект, на который уже жаловались в ответах.
 */
export function buildFileContext(index: DocIndex, relPath: string): FileContext | undefined {
  const page = index.pageByPath.get(relPath);
  if (!page) return undefined;

  const dependentsOf = new Set<string>();
  const dependenciesOf = new Set<string>();

  for (const node of page.nodes ?? []) {
    for (const relation of node.dependents ?? []) {
      if (relation.relPath !== relPath) dependentsOf.add(relation.relPath);
    }
    for (const relation of node.dependencies ?? []) {
      if (relation.relPath !== relPath) dependenciesOf.add(relation.relPath);
    }
  }

  for (const neighbour of page.usedBy ?? []) dependentsOf.add(neighbour.relPath);
  for (const neighbour of page.dependsOn ?? []) dependenciesOf.add(neighbour.relPath);

  const pick = (paths: Set<string>): DocPage[] =>
    [...paths]
      .map((path) => index.pageByPath.get(path))
      .filter((item): item is DocPage => item !== undefined);

  const hotEntities = (page.nodes ?? [])
    .filter((node) => (node.dependents ?? []).filter((r) => r.relPath !== relPath).length > 0)
    .map((node) => ({
      name: node.name,
      relPath: node.relPath,
      fromLine: node.fromLine,
      toLine: node.toLine,
      dependents: new Set(
        (node.dependents ?? []).filter((r) => r.relPath !== relPath).map((r) => r.relPath),
      ).size,
    }))
    .sort((left, right) => right.dependents - left.dependents);

  const warnings: string[] = [];
  const withoutDependents = dependentsOf.size === 0;
  if (withoutDependents && !(page.usedBy ?? []).length) {
    warnings.push(
      'В документации нет ни одной связи «от этого файла зависят». Это может быть правдой, а может быть потерей связи генератором — не считай отсутствие зависимостей доказанным.',
    );
  }

  return {
    page,
    usedBy: pick(dependentsOf).sort((left, right) => left.relPath.localeCompare(right.relPath)),
    dependsOn: pick(dependenciesOf).sort((left, right) =>
      left.relPath.localeCompare(right.relPath),
    ),
    hotEntities,
    warnings,
  };
}

export function renderFileContext(context: FileContext): string {
  const { page } = context;
  const parts: string[] = [`# ${page.relPath}`, '', page.purpose];

  if (page.responsibilities?.length) {
    parts.push('', 'Что делает:', ...page.responsibilities.map((item) => `- ${item}`));
  }

  if (context.hotEntities.length > 0) {
    parts.push('', 'От каких сущностей зависят другие файлы (ломать осторожно):');
    for (const entity of context.hotEntities) {
      parts.push(
        `- ${entity.name} (${entity.relPath}:${entity.fromLine}-${entity.toLine}) — зависимых файлов: ${entity.dependents}`,
      );
    }
  }

  if (context.usedBy.length > 0) {
    parts.push('', `Зависят от этого файла (${context.usedBy.length}):`);
    for (const item of context.usedBy) parts.push(`- ${item.relPath} — ${item.purpose}`);
  }

  if (context.dependsOn.length > 0) {
    parts.push('', `Опирается на (${context.dependsOn.length}):`);
    for (const item of context.dependsOn) parts.push(`- ${item.relPath} — ${item.purpose}`);
  }

  const claims = page.claims ?? [];
  if (claims.length > 0) {
    parts.push('', 'Проверено против кода:');
    for (const claim of claims) {
      const evidence = claim.evidence
        .map((item) => `${item.relPath}:${item.fromLine}-${item.toLine}`)
        .join(', ');
      parts.push(`- ${claim.statement} [${evidence}]`);
    }
  }

  const connections = page.connections ?? [];
  if (connections.length > 0) {
    parts.push('', 'Как это работает в связке:');
    for (const item of connections) parts.push(`- ${item.question} — ${item.answer}`);
  }

  if (context.warnings.length > 0) {
    parts.push('', 'Предупреждения:', ...context.warnings.map((warning) => `- ${warning}`));
  }

  return parts.join('\n');
}
