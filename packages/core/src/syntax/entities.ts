import type { SyncFileReader } from '../system/being/fileStore';
import type { Being, EntityNode, FileNode } from '../types';
import type { SyntaxDecl, SyntaxKind } from './types';
import type { SyntaxIndex } from './index';

/**
 * SyntaxModel. Сущности файла из синтаксического результата.
 *
 * Что считать сущностью — решает код, и правило здесь одно: верхнеуровневое
 * объявление или член верхнеуровневого контейнера. Функция внутри функции
 * сущностью не является: снаружи к ней не обратиться. Методы класса — являются,
 * и именно их прежняя документация теряла.
 */

/** Виды, чьё содержимое — часть сущности, а не отдельные единицы. */
const CONTAINER_KINDS = new Set<SyntaxKind>([
  'класс',
  'интерфейс',
  'структура',
  'запись',
  'пространство имён',
  'перечисление',
]);

export type SyntaxEntity = {
  relPath: string;
  key: string;
  name: string;
  kind: SyntaxKind;
  owner?: string;
  fromLine: number;
  toLine: number;
  declaration: string;
  snippet: string;
  incomplete: boolean;
};

/** Ключ сопоставления с ответом модели: имя и строка, а не одно имя. */
export function keyOf(relPath: string, decl: SyntaxDecl): string {
  return `${decl.name}@${decl.fromLine}`;
}

function keep(decls: SyntaxDecl[]): SyntaxDecl[] {
  const containers = new Set(
    decls.filter((decl) => !decl.nested && CONTAINER_KINDS.has(decl.kind)).map((decl) => decl.name),
  );

  return decls.filter(
    (decl) => !decl.nested || (decl.owner !== undefined && containers.has(decl.owner)),
  );
}

export function entitiesOf(params: {
  files: FileNode[];
  store: SyncFileReader;
  index: SyntaxIndex;
}): SyntaxEntity[] {
  const found: SyntaxEntity[] = [];

  for (const file of params.files) {
    const loaded = params.store.load(file);
    if (!loaded) continue;

    // Разбор берётся из индекса прогона: тот же файл не разбирается второй раз.
    const parsed = params.index.get(file, loaded.content);

    for (const decl of keep(parsed.decls)) {
      found.push({
        relPath: file.relPath,
        key: keyOf(file.relPath, decl),
        name: decl.name,
        kind: decl.kind,
        ...(decl.owner ? { owner: decl.owner } : {}),
        fromLine: decl.fromLine,
        toLine: decl.toLine,
        declaration: decl.declaration,
        snippet: decl.snippet,
        incomplete: decl.incomplete,
      });
    }
  }

  return found;
}

/** Совместимость с прежними потребителями: узел документации без описания. */
export function nodeOf(entity: SyntaxEntity, description: string): EntityNode {
  return {
    name: entity.name,
    ...(entity.owner ? { owner: entity.owner } : {}),
    kind: entity.kind,
    description,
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

/** Файлы компоненты: по ним Анатом и методы берут один и тот же разбор. */
export function filesOf(being: Being, relPaths: string[]): FileNode[] {
  const known = new Set(relPaths);

  return being.files.filter((file) => known.has(file.relPath));
}
