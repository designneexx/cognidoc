import { parse } from 'xtxt-js';
import type { Node } from 'xtxt-js';
import type { Shape } from './json';
import { assembleXtxt, XTXT_TYPES, type XtxtType, type XtxtValue } from './xtxtShape';

export { describeXtxt, serializeXtxt } from './xtxtFormat';

/** A malformed structured-text response; raw is retained for run diagnostics. */
export class XtxtExtractionError extends Error {
  constructor(
    message: string,
    readonly raw: string,
  ) {
    super(message);
    this.name = 'XtxtExtractionError';
  }
}

function valueOf(node: Node, line: string): XtxtValue {
  if (node.kind !== 'block' || node.name !== 'value')
    throw new Error(`Строка ${node.line}: ожидался закрытый блок @value … @endvalue`);
  if (!line.trim().startsWith('@value(') || line.trim().indexOf(')') !== line.trim().length - 1)
    throw new Error(`Строка ${node.line}: аргументы @value должны занимать одну строку`);
  const args = new Map<string, string>();
  for (const arg of node.args) {
    if (!['path', 'type'].includes(arg.key) || args.has(arg.key))
      throw new Error(`Строка ${node.line}: неизвестный или повторный аргумент ${arg.key}`);
    args.set(arg.key, arg.value);
  }
  const path = args.get('path');
  const type = args.get('type') as XtxtType;
  if (!path || !XTXT_TYPES.includes(type))
    throw new Error(`Строка ${node.line}: нужны path и допустимый type`);
  return { path, type, text: node.text };
}

function entriesOf(raw: string): Map<string, XtxtValue> {
  const result = parse(raw);
  if (result.issues.length) throw new Error(result.issues.map((issue) => issue.message).join('; '));
  if (result.doc.version) throw new Error('Пролог не нужен: начни с корневого @value');
  const nodes = result.doc.nodes;
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  if (
    !lines
      .find((line) => line.trim())
      ?.trim()
      .startsWith('@value(')
  )
    throw new Error('Ответ должен начинаться с блока @value');
  const end = nodes.at(-1);
  if (
    !end ||
    end.kind !== 'directive' ||
    end.name !== 'complete' ||
    end.args.length ||
    lines[end.line - 1]?.trim() !== '@complete'
  )
    throw new Error('Ответ не завершён: последней строкой требуется @complete');
  const entries = new Map<string, XtxtValue>();
  for (const node of nodes.slice(0, -1)) {
    const entry = valueOf(node, lines[node.line - 1] ?? '');
    if (entries.has(entry.path)) throw new Error(`${entry.path}: повторный блок`);
    entries.set(entry.path, entry);
  }
  return entries;
}

/** Parse the strict Cognidoc XTXT profile without executing document directives. */
export function extractXtxt(raw: string, shape: Shape): unknown {
  try {
    return assembleXtxt(entriesOf(raw), shape);
  } catch (error) {
    throw new XtxtExtractionError(
      error instanceof Error ? error.message : 'Ответ не разобран',
      raw,
    );
  }
}
