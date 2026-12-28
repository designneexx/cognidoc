import { walk, type SyntaxNode } from '../../syntax/node';

/** Числа в замкнутом арифметическом выражении. Ни дерево, ни код в кэше не нужны. */
export type NumericFact = {
  caller: string;
  callee: string;
  line: number;
  args: number[];
  amount: number;
  result: number;
  cue: string;
};

const discount = /discount|rebate|скидк/iu;
const amount = /price|amount|total|cost|^base|стоимост|цен[аыу]|сумм/iu;

const children = (node: SyntaxNode) => node.namedChildren.filter((n) => n.type !== 'comment');
const finite = (n: number) => (Number.isFinite(n) ? n : undefined);

/** Не выполняем код проекта. Неизвестный операнд делает неизвестным весь результат. */
function numeric(
  node: SyntaxNode | null,
  scope: Map<string, number>,
  depth = 0,
): number | undefined {
  if (!node || depth > 24) return;
  const read = (child: SyntaxNode | null) => numeric(child, scope, depth + 1);
  if (node.type === 'identifier') return scope.get(node.text);
  if (node.type === 'number') {
    // В старом JS литерал с ведущим нулём может быть восьмеричным.
    if (!/^0\d/.test(node.text)) return finite(Number(node.text.replaceAll('_', '')));
    return;
  }
  if (node.type === 'parenthesized_expression') return read(children(node)[0]);
  const op = node.childForFieldName('operator')?.type;
  if (node.type === 'unary_expression') {
    const value = read(node.childForFieldName('argument'));
    if (value !== undefined && (op === '+' || op === '-')) return op === '-' ? -value : value;
  }
  if (node.type !== 'binary_expression') return;
  const a = read(node.childForFieldName('left'));
  const b = read(node.childForFieldName('right'));
  if (a === undefined || b === undefined) return;
  if (op === '+') return finite(a + b);
  if (op === '-') return finite(a - b);
  if (op === '*') return finite(a * b);
  if (op === '/') return finite(a / b);
}

type Formula = { name: string; params: string[]; body: SyntaxNode };

/** Только именованные функции и const-стрелки верхнего уровня без параметров по умолчанию. */
function formula(node: SyntaxNode | null): Formula | undefined {
  // Вся формула должна уместиться в цитату для повторной проверки.
  if (!node || node.endIndex - node.startIndex > 1500) return;
  if (node.type === 'export_statement') return formula(node.childForFieldName('declaration'));
  let name = node.childForFieldName('name');
  let fn = node;
  if (node.type === 'lexical_declaration' && node.childForFieldName('kind')?.type === 'const') {
    const items = children(node);
    const arrow = items[0]?.childForFieldName('value');
    if (items.length !== 1 || arrow?.type !== 'arrow_function') return;
    name = items[0].childForFieldName('name');
    fn = arrow;
  } else if (node.type !== 'function_declaration') return;
  if (name?.type !== 'identifier' || fn.child(0)?.type === 'async') return;
  const body = fn.childForFieldName('body');
  const parameters = fn.childForFieldName('parameters');
  if (!body || !parameters) return;
  const params: string[] = [];
  for (const item of children(parameters)) {
    const param = item.type === 'required_parameter' ? item.childForFieldName('pattern') : item;
    if (
      param?.type !== 'identifier' ||
      item.childForFieldName('value') ||
      params.includes(param.text)
    )
      return;
    params.push(param.text);
  }
  return { name: name.text, body, params };
}

/** Прямолинейный блок const … return. Условные переходы или побочные эффекты пропускаем. */
function resultOf(fn: Formula, args: number[]) {
  if (args.length !== fn.params.length) return;
  const scope = new Map(fn.params.map((name, i) => [name, args[i]]));
  if (fn.body.type !== 'statement_block') return { expression: fn.body, scope };
  const statements = children(fn.body);
  const last = statements.pop();
  if (last?.type !== 'return_statement') return;
  const expression = children(last)[0];
  if (!expression) return;
  for (const declaration of statements) {
    if (
      declaration.type !== 'lexical_declaration' ||
      declaration.childForFieldName('kind')?.type !== 'const'
    )
      return;
    for (const binding of children(declaration)) {
      const name = binding.childForFieldName('name');
      if (name?.type !== 'identifier' || scope.has(name.text)) return;
      const rhs = binding.childForFieldName('value');
      // const total = calculate(...); return total;
      if (
        rhs?.type === 'call_expression' &&
        expression.type === 'identifier' &&
        name.text === expression.text
      ) {
        if (declaration !== statements.at(-1) || children(declaration).length !== 1) return;
        return { expression: rhs, scope };
      }
      const value = numeric(rhs, scope);
      if (value === undefined) return;
      scope.set(name.text, value);
    }
  }
  return { expression, scope };
}

function observe(wrapper: Formula, functions: Map<string, Formula>): NumericFact | undefined {
  const source = resultOf(wrapper, []);
  if (!source) return;
  let call = source.expression;
  while (call?.type === 'parenthesized_expression') call = children(call)[0];
  if (call?.type !== 'call_expression') return;
  const target = call.childForFieldName('function');
  const inputs = call.childForFieldName('arguments');
  if (
    target?.type !== 'identifier' ||
    source.scope.has(target.text) ||
    inputs?.type !== 'arguments'
  )
    return;
  const fn = functions.get(target.text);
  if (!fn || fn.params.length !== 2) return;
  const operands = children(inputs);
  if (operands.length !== fn.params.length) return;
  const args: number[] = [];
  for (const item of operands) {
    const value = numeric(item, source.scope);
    if (value === undefined) return;
    args.push(value);
  }
  const locals = operands.map((operand) => (operand.type === 'identifier' ? operand.text : ''));
  const cue = [fn.name, ...fn.params, ...locals].find((s) => discount.test(s));
  if (!cue) return;
  const rates = fn.params.map((param, i) => discount.test(param) || discount.test(locals[i]));
  const bases = fn.params.map((param, i) => amount.test(param) || amount.test(locals[i]));
  // Порядок аргументов не фиксирован. Нужна однозначная подсказка, где сумма.
  const base =
    bases[0] !== bases[1] ? bases.indexOf(true) : rates[0] !== rates[1] ? rates.indexOf(false) : -1;
  if (base < 0 || args[base] <= 0) return;
  const out = resultOf(fn, args);
  if (!out) return;
  const result = numeric(out.expression, out.scope);
  if (result === undefined) return;
  return {
    caller: wrapper.name,
    callee: fn.name,
    line: target.startPosition.row + 1,
    args,
    amount: args[base],
    result,
    cue,
  };
}

/** Статические примеры в одном JS/TS-модуле. Повторный разбор исходника не требуется. */
export function numericFacts(root: SyntaxNode, content: string): NumericFact[] {
  if (!discount.test(content)) return [];
  const functions = new Map<string, Formula>();
  const blocked = new Set<string>();
  for (const item of root.namedChildren) {
    const fn = formula(item);
    if (!fn) continue;
    if (functions.has(fn.name)) blocked.add(fn.name);
    functions.set(fn.name, fn);
  }
  if (functions.size < 2) return [];
  walk(root, (node) => {
    if (
      [
        'assignment_expression',
        'augmented_assignment_expression',
        'update_expression',
        'for_in_statement',
      ].includes(node.type)
    ) {
      const write = node.childForFieldName(node.type === 'update_expression' ? 'argument' : 'left');
      if (write)
        walk(write, (n) => {
          if (n.type === 'identifier' || n.type === 'shorthand_property_identifier_pattern')
            blocked.add(n.text);
        });
    }
  });
  for (const name of blocked) functions.delete(name);
  const examples: NumericFact[] = [];
  for (const fn of functions.values()) {
    const example = observe(fn, functions);
    if (example) examples.push(example);
    if (examples.length >= 128) break;
  }
  return examples;
}
