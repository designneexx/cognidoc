import type { SyntaxIndex } from '../../syntax/index';
import { languageForExt, parseContent } from '../../syntax/parse';
import type { SyntaxDecl } from '../../syntax/types';
import type { Being, EntityNode, FileNode } from '../../types';
import type { SyncFileReader } from './fileStore';

/**
 * Методы класса — сущности, найденные кодом, а не моделью.
 *
 * Прежде метод искался регулярным выражением по строке и закрывающая скобка
 * считалась балансом `{`/`}`. Это ошибалось там, где ошибка дороже всего:
 * объектный литерал внутри метода принимался за конец тела, а строка вроде
 * `def` в комментарии — за объявление. Теперь метод берётся из дерева:
 * границы точные, вызовы и управляющие конструкции методом не считаются
 * по построению, а не потому, что попали в список исключений.
 *
 * Потолок на число методов сохранён осознанно: он введён не из-за регулярки,
 * а из-за размера документации — тридцать методов одного класса превращают
 * страницу в листинг. К тому же он ограничивает объём работы Аналитика роли.
 */

/** Сколько методов брать с одного класса: остальное — уже не описание, а листинг. */
const MAX_METHODS_PER_CLASS = 24;

/** Виды объявлений, которые считаются методами класса. */
const METHOD_KINDS = new Set(['метод', 'конструктор']);

function extOf(relPath: string): string {
  const dot = relPath.lastIndexOf('.');

  return dot === -1 ? '' : relPath.slice(dot);
}

/** Поле со стрелочной функцией — по сути метод: так его и называем. */
function isMethodDecl(decl: SyntaxDecl): boolean {
  if (METHOD_KINDS.has(decl.kind)) return true;

  return decl.kind === 'свойство' && decl.declaration.includes('=>');
}

function nodeOf(relPath: string, owner: string, decl: SyntaxDecl): EntityNode {
  return {
    name: decl.name,
    owner,
    kind: 'метод',
    // Описание факта, а не догадка: тело и роль допишет Аналитик.
    description: `Метод класса ${owner}; объявление: ${decl.declaration}`,
    relPath,
    fromLine: decl.fromLine,
    toLine: decl.toLine,
    declaration: decl.declaration,
    selfDescriptveness: 0,
    dependencies: [],
    dependents: [],
    tags: [],
    capabilities: [],
  };
}

function methodsFromDecls(params: {
  relPath: string;
  owner: string;
  decls: SyntaxDecl[];
  fromLine: number;
  toLine: number;
  existing: EntityNode[];
}): EntityNode[] {
  const known = new Set(
    params.existing
      .filter((node) => node.relPath === params.relPath && node.owner === params.owner)
      .map((node) => `${node.name}@${node.fromLine}`),
  );

  return params.decls
    .filter(
      (decl) =>
        decl.owner === params.owner &&
        isMethodDecl(decl) &&
        decl.fromLine > params.fromLine &&
        decl.toLine <= params.toLine + 1 &&
        !known.has(`${decl.name}@${decl.fromLine}`),
    )
    .slice(0, MAX_METHODS_PER_CLASS)
    .map((decl) => nodeOf(params.relPath, params.owner, decl));
}

/**
 * Методы одного класса по его строкам.
 *
 * Контракт сохранён: потребители передают строки и диапазон класса. Разбор
 * идёт по расширению пути; если грамматики нет, методов не будет — но это
 * «не поддерживается», а не «методов нет», и видно по пустому результату
 * вместе со статусом разбора у вызывающего.
 */
export function methodNodesIn(
  relPath: string,
  owner: string,
  lines: string[],
  fromLine: number,
  toLine: number,
  existing: EntityNode[],
): EntityNode[] {
  if (!languageForExt(extOf(relPath))) return [];

  const parsed = parseContent({ relPath, ext: extOf(relPath), content: lines.join('\n') });

  return methodsFromDecls({
    relPath,
    owner,
    decls: parsed.decls,
    fromLine: Math.max(1, fromLine),
    toLine,
    existing,
  });
}

/**
 * Методы для всех классов представления.
 *
 * Берутся только по уже принятым классам, и берутся из общего разбора прогона:
 * тот же файл не разбирается второй раз и не расходится с Анатомом в трактовке.
 */
export function methodsOf(
  nodes: EntityNode[],
  being: Being,
  store: SyncFileReader,
  index?: SyntaxIndex,
): EntityNode[] {
  const result: EntityNode[] = [];
  const classKinds = new Set(['класс', 'class']);

  for (const node of nodes) {
    if (!classKinds.has(node.kind.trim().toLowerCase())) continue;

    const file: FileNode | undefined = being.files.find((item) => item.relPath === node.relPath);
    if (!file) continue;

    const loaded = store.load(file);
    if (!loaded) continue;

    const parsed = index
      ? index.get(file, loaded.content)
      : parseContent({ relPath: file.relPath, ext: file.ext, content: loaded.content });

    result.push(
      ...methodsFromDecls({
        relPath: node.relPath,
        owner: node.name,
        decls: parsed.decls,
        fromLine: node.fromLine,
        toLine: node.toLine,
        existing: [...nodes, ...result],
      }),
    );
  }

  return result;
}
