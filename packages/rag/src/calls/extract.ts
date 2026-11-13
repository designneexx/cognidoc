import ts from 'typescript';

/**
 * Извлечение вызовов из исходника.
 *
 * Разбирается настоящим парсером TypeScript, а не регулярками: нужно отличить
 * вызов функции от упоминания имени, понимать `onSubmit={handler}` и видеть
 * `fetch('/api/chat')`. Регулярки на этом путают объявление с вызовом и
 * находят «вызовы» в комментариях.
 *
 * Функции внутри компонентов важны не меньше объявленных сверху: обработчик
 * кнопки `onSubmit` живёт именно там, и с него начинается трасса «что будет
 * при нажатии». Поэтому вложенные функции индексируются отдельно, а их тела
 * не приписываются родителю: иначе трасса шла бы не от обработчика, а от
 * компонента целиком.
 */

/** Объявленная функция файла — верхнего уровня или вложенная. */
export type DeclaredFunction = {
  name: string;
  fromLine: number;
  toLine: number;
  /** Вызовы и подписки, сделанные самой функцией (без вложенных функций). */
  calls: RawCall[];
};

/** Вызов или подписка: имя цели и вид связи. */
export type RawCall = {
  /** Имя вызываемого: `runChat`, `fetch`, `handleSubmit`. */
  name: string;
  /**
   * `calls` — прямой вызов функции по имени, `method-call` — `x.method()`.
   *
   * Метод отличается тем, что его цель принадлежит объекту, а не файлу:
   * разрешать его можно только если имя объявлено в проекте как метод.
   */
  kind: 'calls' | 'method-call' | 'event-handler' | 'http-request';
  line: number;
  /** Для `fetch`: метод и путь, если их видно в литералах. */
  http?: { method: string; path: string };
};

export type FileCalls = {
  functions: DeclaredFunction[];
  /** Запросы вне функций: модульный уровень, обычно настройка клиента. */
  moduleCalls: RawCall[];
  /**
   * Импорты файла: откуда пришло имя.
   *
   * Без них одноимённые функции из разных пакетов неразличимы: `runChat` есть
   * и в клиенте, и в сервисе, и трасса уходила бы не туда. Разрешение по
   * импорту — факт из кода, а не догадка по совпадению имени.
   */
  imports: ImportRef[];
};

/** Откуда пришло имя: `import { runChat } from '../ask/chat'`. */
export type ImportRef = {
  /** Как имя называется в этом файле (может быть переименовано). */
  local: string;
  /** Модуль как записан: `'../ask/chat'` или `'@cognidoc/rag'`. */
  from: string;
  /** Что импортируется: имя, `default` или `*`. */
  imported: string;
};

const SCRIPT_KIND: Record<string, ts.ScriptKind> = {
  '.ts': ts.ScriptKind.TS,
  '.tsx': ts.ScriptKind.TSX,
  '.js': ts.ScriptKind.JS,
  '.jsx': ts.ScriptKind.JSX,
  '.mjs': ts.ScriptKind.JS,
  '.cjs': ts.ScriptKind.JS,
  '.mts': ts.ScriptKind.TS,
  '.cts': ts.ScriptKind.TS,
};

function scriptKindOf(relPath: string): ts.ScriptKind {
  const at = relPath.lastIndexOf('.');
  return SCRIPT_KIND[relPath.slice(at).toLowerCase()] ?? ts.ScriptKind.TS;
}

function lineOf(node: ts.Node, source: ts.SourceFile): number {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

function lastLineOf(node: ts.Node, source: ts.SourceFile): number {
  return source.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
}

/** Метод и путь у `fetch('/api/chat', { method: 'POST' })`. */
function httpOfCall(node: ts.CallExpression, source: ts.SourceFile): RawCall['http'] | undefined {
  const pathArg = node.arguments[0];
  const path =
    pathArg && (ts.isStringLiteral(pathArg) || ts.isNoSubstitutionTemplateLiteral(pathArg))
      ? pathArg.text
      : undefined;
  if (!path) return undefined;

  let method = 'GET';
  const init = node.arguments[1];
  if (init && ts.isObjectLiteralExpression(init)) {
    for (const property of init.properties) {
      if (!ts.isPropertyAssignment(property)) continue;
      if (property.name.getText(source) !== 'method') continue;
      // `method: 'POST'` и `method: \`POST\`` — оба литеральные.
      if (ts.isStringLiteral(property.initializer)) method = property.initializer.text.toUpperCase();
      if (ts.isNoSubstitutionTemplateLiteral(property.initializer)) {
        method = property.initializer.text.toUpperCase();
      }
    }
  }

  return { method, path };
}

/** Вызов внутри выражения: имя цели и вид связи. */
export function callOf(node: ts.CallExpression, source: ts.SourceFile): RawCall | undefined {
  const line = lineOf(node, source);
  const expression = node.expression;

  if (ts.isIdentifier(expression) && expression.text === 'fetch') {
    const http = httpOfCall(node, source);
    return http ? { name: 'fetch', kind: 'http-request', line, http } : undefined;
  }

  // `x.method()` — вызов метода. Ребро ставится только к методам проекта:
  // у `buf.slice(...)` метода `slice` в проекте нет, и разрешать его по имени
  // значило бы тянуть трассу в случайную функцию с тем же названием.
  if (ts.isPropertyAccessExpression(expression)) {
    return { name: expression.name.text, kind: 'method-call', line };
  }

  if (ts.isIdentifier(expression)) return { name: expression.text, kind: 'calls', line };

  return undefined;
}

/** Подписка `onClick={handler}` — ребро «событие → обработчик». */
export function jsxHandlerOf(node: ts.JsxAttribute, source: ts.SourceFile): RawCall | undefined {
  const name = node.name.getText(source);
  if (!name.startsWith('on')) return undefined;

  const value = node.initializer;
  if (!value || !ts.isJsxExpression(value) || !value.expression) return undefined;
  if (!ts.isIdentifier(value.expression)) return undefined;

  return { name: value.expression.text, kind: 'event-handler', line: lineOf(node, source) };
}

/**
 * Имя функции из объявления: `function f`, `const f = () => …`, метод класса.
 * `undefined` — это не объявление функции.
 */
function functionNameOf(node: ts.Node): string | undefined {
  if (ts.isFunctionDeclaration(node) && node.name) return node.name.text;
  if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) return node.name.text;
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
    const init = node.initializer;
    if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) return node.name.text;
  }

  return undefined;
}

function bodyOf(node: ts.Node): ts.Node | undefined {
  if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isFunctionExpression(node)) {
    return node.body;
  }
  if (ts.isArrowFunction(node)) return node.body;
  if (ts.isVariableDeclaration(node) && node.initializer) {
    return bodyOf(node.initializer);
  }

  return undefined;
}

/**
 * Обход тела функции: свои вызовы отдельно, вложенные функции — отдельно.
 *
 * Граница важна для трассы: `onSubmit` внутри компонента — это самостоятельный
 * шаг, и его вызовы не принадлежат компоненту. Иначе «что будет при нажатии»
 * начиналось бы с рендера, а не с обработчика.
 */
function walkBody(
  body: ts.Node,
  source: ts.SourceFile,
  own: RawCall[],
  nested: DeclaredFunction[],
): void {
  const visit = (node: ts.Node): void => {
    const name = functionNameOf(node);

    if (name && node !== body) {
      const nestedBody = bodyOf(node);
      const calls: RawCall[] = [];
      const deeper: DeclaredFunction[] = [];

      if (nestedBody) walkBody(nestedBody, source, calls, deeper);

      nested.push({ name, fromLine: lineOf(node, source), toLine: lastLineOf(node, source), calls });
      nested.push(...deeper);
      return;
    }

    if (ts.isCallExpression(node)) {
      const call = callOf(node, source);
      if (call) own.push(call);
    } else if (ts.isJsxAttribute(node)) {
      const handler = jsxHandlerOf(node, source);
      if (handler) own.push(handler);
    }

    ts.forEachChild(node, visit);
  };

  visit(body);
}

/** Собирает вызовы тела: наружу отдаёт и свои, и вложенные функции. */
export function collectCalls(body: ts.Node, source: ts.SourceFile): { own: RawCall[]; nested: DeclaredFunction[] } {
  const own: RawCall[] = [];
  const nested: DeclaredFunction[] = [];
  walkBody(body, source, own, nested);

  return { own, nested };
}

/** Импорты файла: что откуда пришло. */
function importsOf(source: ts.SourceFile): ImportRef[] {
  const imports: ImportRef[] = [];

  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    if (!ts.isStringLiteral(statement.moduleSpecifier)) continue;

    const from = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    if (!clause) continue;

    if (clause.name) imports.push({ local: clause.name.text, from, imported: 'default' });

    const bindings = clause.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;

    for (const element of bindings.elements) {
      imports.push({
        local: element.name.text,
        from,
        imported: element.propertyName?.text ?? element.name.text,
      });
    }
  }

  return imports;
}

/** Разбирает один файл: функции (включая вложенные), импорты и их связи. */
export function extractCalls(relPath: string, text: string): FileCalls {
  const source = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, scriptKindOf(relPath));
  const functions: DeclaredFunction[] = [];
  const moduleCalls: RawCall[] = [];

  const visitTop = (node: ts.Node): void => {
    const name = functionNameOf(node);
    const body = name ? bodyOf(node) : undefined;

    if (name && body) {
      const { own, nested } = collectCalls(body, source);
      functions.push({ name, fromLine: lineOf(node, source), toLine: lastLineOf(node, source), calls: own });
      functions.push(...nested);
      return;
    }

    // Верхний уровень вне функций: настройка клиента, регистрация маршрутов.
    if (ts.isExpressionStatement(node) || ts.isVariableStatement(node)) {
      const { own, nested } = collectCalls(node, source);
      moduleCalls.push(...own);
      functions.push(...nested);
      return;
    }

    ts.forEachChild(node, visitTop);
  };

  for (const statement of source.statements) visitTop(statement);

  return { functions, moduleCalls, imports: importsOf(source) };
}
