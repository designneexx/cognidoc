import type { Being, EntityNode } from '../../types';
import type { SyncFileReader } from './fileStore';

/**
 * Методы класса — сущности, найденные кодом, а не моделью.
 *
 * Анатом описывает то, к чему обращаются снаружи: функцию, тип, класс,
 * константу. Метод класса в этот список не входит, и документация оставалась
 * на уровне «Bench управляет задачами», хотя вопрос обычно про `Bench.run`.
 * Просить модель перечислить методы заново значило бы получить пропуски и
 * выдумки; объявления уже есть в коде, поэтому здесь они извлекаются
 * детерминированно, а описание роли дописывает Аналитик.
 */

/** Сколько методов брать с одного класса: остальное — уже не описание, а листинг. */
const MAX_METHODS_PER_CLASS = 24;

/** Потолок тела метода при поиске закрывающей скобки. */
const MAX_METHOD_LINES = 200;

const MODIFIERS =
  '(?:(?:public|private|protected|static|readonly|abstract|async|override|get|set)\\s+)*';

/** Имя метода; `#` — приватное поле, тоже метод. */
const NAME = '(#?[A-Za-z_$][\\w$]*)';

const METHOD = new RegExp(
  `^\\s+${MODIFIERS}${NAME}(?:<[^>]*>)?\\s*\\([^;]*\\)\\s*(?::\\s*[^;{]+)?\\{`,
);

const ARROW = new RegExp(
  `^\\s+(?:public|private|protected|static|readonly)?\\s*${NAME}\\s*=\\s*(?:async\\s*)?\\([^)]*\\)\\s*=>`,
);

/** Управляющие конструкции похожи на метод, но им не являются. */
const NOT_METHODS = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'function',
  'return',
  'new',
  'do',
  'else',
  'try',
  'await',
  'typeof',
  'delete',
  'void',
]);

function methodName(line: string): string | undefined {
  for (const pattern of [METHOD, ARROW]) {
    const name = pattern.exec(line)?.[1];
    if (name) return name;
  }

  return undefined;
}

/** Последняя строка тела: баланс скобок от строки объявления. */
function methodEnd(lines: string[], index: number, limit: number): number {
  let depth = 0;
  let opened = false;
  const end = Math.min(lines.length, Math.min(limit, index + MAX_METHOD_LINES));

  for (let line = index; line < end; line++) {
    for (const char of lines[line] ?? '') {
      if (char === '{') {
        depth += 1;
        opened = true;
      } else if (char === '}') {
        depth -= 1;
      }
    }

    if (opened && depth <= 0) return line + 1;
  }

  return index + 1;
}

function nodeOf(
  relPath: string,
  owner: string,
  name: string,
  line: string,
  fromLine: number,
  toLine: number,
): EntityNode {
  const declaration = line
    .trim()
    .replace(/\s*\{.*$/, '')
    .replace(/\s*=>.*$/, '')
    .slice(0, 200);

  return {
    name,
    owner,
    kind: 'метод',
    // Описание факта, а не догадка: тело и роль допишет Аналитик.
    description: `Метод класса ${owner}; объявление: ${declaration}`,
    relPath,
    fromLine,
    toLine,
    declaration,
    selfDescriptveness: 0,
    dependencies: [],
    dependents: [],
    tags: [],
    capabilities: [],
  };
}

/**
 * Методы одного класса по его строкам.
 *
 * Поиск идёт только внутри диапазона класса и перепрыгивает тело найденного
 * метода: локальная функция с отступом иначе стала бы методом класса.
 */
export function methodNodesIn(
  relPath: string,
  owner: string,
  lines: string[],
  fromLine: number,
  toLine: number,
  existing: EntityNode[],
): EntityNode[] {
  const start = Math.max(1, fromLine);
  const end = Math.min(lines.length, toLine);
  const known = new Set(
    existing
      .filter((node) => node.relPath === relPath && node.owner === owner)
      .map((node) => `${node.name}@${node.fromLine}`),
  );
  const result: EntityNode[] = [];

  for (let line = start; line <= end && result.length < MAX_METHODS_PER_CLASS; line++) {
    if (line === start) continue;

    const text = lines[line - 1] ?? '';
    const name = methodName(text);
    if (!name || NOT_METHODS.has(name) || known.has(`${name}@${line}`)) continue;

    const last = methodEnd(lines, line - 1, end);
    result.push(nodeOf(relPath, owner, name, text, line, last));
    line = last;
  }

  return result;
}

/** Методы для всех классов представления: только по уже принятым классам. */
export function methodsOf(nodes: EntityNode[], being: Being, store: SyncFileReader): EntityNode[] {
  const result: EntityNode[] = [];
  const classKinds = new Set(['класс', 'class']);

  for (const node of nodes) {
    if (!classKinds.has(node.kind.trim().toLowerCase())) continue;

    const file = being.files.find((item) => item.relPath === node.relPath);
    const loaded = file ? store.load(file) : undefined;
    if (!loaded) continue;

    const lines = loaded.content.split('\n');
    result.push(...methodNodesIn(node.relPath, node.name, lines, node.fromLine, node.toLine, nodes));
  }

  return result;
}
