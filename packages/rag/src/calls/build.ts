import ts from 'typescript';
import { collectCalls, extractCalls, type RawCall } from './extract';
import type { CallEdge, CallFlow, CallNode, CallRoot } from './types';

/**
 * Сборка дерева вызовов от заданной точки входа.
 *
 * Обход идёт только по исполнению: `calls`, `event-handler`, `http-request`.
 * Импорты и упоминания сюда не попадают — иначе карта файлов выдавала бы
 * себя за трассу выполнения.
 *
 * HTTP-переход склеивается по паре метод-путь: клиентский
 * `fetch('/api/chat', {method:'POST'})` связывается с серверным
 * `app.post('/api/chat', …)` из другого пакета. Это единственный способ
 * показать путь «кнопка → сервер», не запуская приложение.
 */

/** Потолок узлов: больше — уже не трасса, а карта проекта. */
const MAX_NODES = 60;

/** Без имени корня берём не больше стольких функций файла. */
const ROOT_FUNCTIONS = 3;

/** Сколько вызовов одного узла раскрывать: обработчик кнопки зовёт десятки. */
const MAX_CALLS_PER_NODE = 14;

/** Словарь исходников: путь → текст. Читает вызывающий, здесь только разбор. */
export type SourceReader = (relPath: string) => string | undefined;

/** Узел, который можно раскрыть: объявленная функция или тело маршрута. */
type Expandable = {
  name: string;
  relPath: string;
  fromLine: number;
  toLine: number;
  calls: RawCall[];
};

type Scan = {
  /** Имя функции → путь файла → функция. */
  byName: Map<string, Map<string, Expandable>>;
  /** `POST /api/chat` → обработчик из тела `app.post(...)`. */
  routes: Map<string, Expandable>;
  /** Откуда файл импортирует имя: разрешение по импорту, а не по совпадению. */
  imports: Map<string, Map<string, string>>;
};

/**
 * Куда ведёт модуль из импорта: `'../ask/chat'` из `components/AskWiki.tsx`
 * становится `packages/web-docs/src/ask/chat.ts`.
 *
 * Пакетные импорты (`@cognidoc/rag`) не разрешаются: за ними стоит сборка,
 * и гадать о внутреннем пути значит придумывать связь.
 */
function resolveModule(fromRelPath: string, specifier: string, files: Set<string>): string | undefined {
  if (!specifier.startsWith('.')) return undefined;

  const dir = fromRelPath.slice(0, fromRelPath.lastIndexOf('/'));
  const parts = `${dir}/${specifier}`.split('/');
  const stack: string[] = [];

  for (const part of parts) {
    if (part === '..') stack.pop();
    else if (part !== '.' && part !== '') stack.push(part);
  }

  const base = stack.join('/');
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
  ];

  return candidates.find((candidate) => files.has(candidate));
}

const nodeId = (relPath: string, name: string): string => `${relPath}::${name}`;

/** Имя маршрута так, как его узнаёт и клиент, и сервер. */
const routeKey = (method: string, path: string): string => `${method} ${path}`;

const HTTP_METHODS = new Set(['get', 'post', 'put', 'delete', 'patch']);

/**
 * Встроенные методы, которые нельзя разрешать по имени.
 *
 * `buf.slice()`, `list.map()`, `node.trim()` — это методы стандартной
 * библиотеки, а не функции проекта. Если в проекте есть функция `slice`,
 * связывать с ней вызов на массиве значит рисовать несуществующий шаг.
 */
const BUILTIN_METHODS = new Set([
  'at', 'catch', 'concat', 'endsWith', 'entries', 'every', 'filter', 'find',
  'findIndex', 'flat', 'flatMap', 'forEach', 'get', 'has', 'includes', 'indexOf',
  'join', 'keys', 'lastIndexOf', 'map', 'match', 'pop', 'push', 'reduce',
  'reduceRight', 'replace', 'replaceAll', 'reverse', 'set', 'shift', 'slice',
  'some', 'sort', 'splice', 'split', 'startsWith', 'substring', 'test', 'toFixed',
  'toLowerCase', 'toString', 'toUpperCase', 'trim', 'trimEnd', 'trimStart',
  'unshift', 'values', 'then', 'finally', 'catch',
]);

/**
 * Тела обработчиков маршрутов.
 *
 * `app.post('/api/chat', async (req, res) => {…})` — не объявленная функция,
 * поэтому в индекс функций не попадает. Между тем именно в нём и живёт вся
 * работа сервера; без него путь обрывался бы на узле маршрута.
 */
function routeHandlers(relPath: string, text: string): Expandable[] {
  const source = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const handlers: Expandable[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text.toLowerCase();
      const receiver = node.expression.expression.getText(source);
      const path = node.arguments[0];
      const handler = node.arguments[1];

      if (
        receiver === 'app' &&
        HTTP_METHODS.has(method) &&
        path &&
        ts.isStringLiteral(path) &&
        handler &&
        (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler))
      ) {
        const { own } = collectCalls(handler.body, source);
        const start = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        const end = source.getLineAndCharacterOfPosition(node.getEnd()).line + 1;

        handlers.push({
          name: routeKey(method.toUpperCase(), path.text),
          relPath,
          fromLine: start,
          toLine: end,
          calls: own,
        });
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(source);
  return handlers;
}

/** Индекс: функции по имени, маршруты по паре метод-путь, импорты по файлу. */
function scan(files: string[], read: SourceReader): Scan {
  const byName = new Map<string, Map<string, Expandable>>();
  const routes = new Map<string, Expandable>();
  const imports = new Map<string, Map<string, string>>();
  const known = new Set(files);

  for (const relPath of files) {
    const text = read(relPath);
    if (!text) continue;

    const parsed = extractCalls(relPath, text);

    for (const fn of parsed.functions) {
      const bucket = byName.get(fn.name) ?? new Map();
      // Первое объявление выигрывает: при совпадении имён в одном файле
      // (частый случай у обработчиков) трасса шла бы по случайному.
      if (!bucket.has(relPath)) {
        bucket.set(relPath, { name: fn.name, relPath, fromLine: fn.fromLine, toLine: fn.toLine, calls: fn.calls });
      }
      byName.set(fn.name, bucket);
    }

    const own = new Map<string, string>();
    for (const ref of parsed.imports) {
      const target = resolveModule(relPath, ref.from, known);
      if (target) own.set(ref.local, target);
    }
    imports.set(relPath, own);

    for (const handler of routeHandlers(relPath, text)) routes.set(handler.name, handler);
  }

  return { byName, routes, imports };
}

/** Куда ведёт вызов: функция, маршрут или никуда. */
function targetOf(call: RawCall, fromRelPath: string, index: Scan): Expandable | undefined {
  if (call.http) return index.routes.get(routeKey(call.http.method, call.http.path));

  // Импорт — самый точный ответ: имя пришло из известного файла, и одноимённая
  // функция в другом пакете к делу не относится.
  const importedFrom = index.imports.get(fromRelPath)?.get(call.name);
  if (importedFrom) {
    const imported = index.byName.get(call.name)?.get(importedFrom);
    if (imported) return imported;
  }

  // Метод объекта: `wiki.chat(...)`. Разрешается только при двух условиях —
  // имя не встроенное и объявлено ровно в одном файле проекта. Оба условия
  // отсекают главный класс ложных связей: методы массивов и строк.
  if (call.kind === 'method-call') {
    if (BUILTIN_METHODS.has(call.name)) return undefined;

    const bucket = index.byName.get(call.name);
    if (!bucket || bucket.size !== 1) return undefined;

    return [...bucket.values()][0];
  }

  const bucket = index.byName.get(call.name);
  if (!bucket) return undefined;

  // Свой файл первым: локальная функция важнее одноимённой в другом пакете.
  const same = bucket.get(fromRelPath);
  if (same) return same;

  const [first] = [...bucket.keys()].sort();
  return first ? bucket.get(first) : undefined;
}

function nodeOf(entry: Expandable): CallNode {
  return {
    id: nodeId(entry.relPath, entry.name),
    name: entry.name,
    kind: /^(GET|POST|PUT|DELETE|PATCH) \//.test(entry.name) ? 'http' : 'function',
    relPath: entry.relPath,
    fromLine: entry.fromLine,
    toLine: entry.toLine,
  };
}

/**
 * Дерево от корней.
 *
 * Обход в ширину: при обрыве по лимиту видно больше уровней, а не одна
 * длинная ветка. Повторно узлы не раскрываются — так же отсекаются циклы.
 */
export function buildCallFlow(input: {
  roots: CallRoot[];
  files: string[];
  read: SourceReader;
}): CallFlow {
  const index = scan(input.files, input.read);
  const nodes = new Map<string, CallNode>();
  const edges: CallEdge[] = [];
  const unresolved: CallFlow['unresolved'] = [];
  const queue: Expandable[] = [];

  for (const root of input.roots) {
    const entries = root.name
      ? [index.byName.get(root.name)?.get(root.relPath)]
      : [...index.byName.values()]
          .map((bucket) => bucket.get(root.relPath))
          .filter((entry): entry is Expandable => entry !== undefined)
          .slice(0, ROOT_FUNCTIONS);

    for (const entry of entries) {
      if (!entry) continue;
      const id = nodeId(entry.relPath, entry.name);
      if (nodes.has(id)) continue;

      nodes.set(id, nodeOf(entry));
      queue.push(entry);
    }
  }

  const seenEdges = new Set<string>();

  while (queue.length > 0 && nodes.size < MAX_NODES) {
    const current = queue.shift()!;
    const sourceId = nodeId(current.relPath, current.name);

    for (const call of current.calls.slice(0, MAX_CALLS_PER_NODE)) {
      if (nodes.size >= MAX_NODES) break;

      const target = targetOf(call, current.relPath, index);
      if (!target) {
        unresolved.push({ from: sourceId, name: call.name, line: call.line });
        continue;
      }

      const targetId = nodeId(target.relPath, target.name);
      if (targetId === sourceId) continue;

      if (!nodes.has(targetId)) {
        nodes.set(targetId, nodeOf(target));
        queue.push(target);
      }

      const edgeId = `${sourceId}->${targetId}:${call.kind}`;
      if (seenEdges.has(edgeId)) continue;
      seenEdges.add(edgeId);

      edges.push({ id: edgeId, source: sourceId, target: targetId, kind: call.kind, line: call.line });
    }
  }

  const roots = [...nodes.keys()].filter((id) => !edges.some((edge) => edge.target === id));

  return { nodes: [...nodes.values()], edges, roots, unresolved };
}
