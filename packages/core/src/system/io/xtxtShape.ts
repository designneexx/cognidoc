import type { Shape } from './json';

export type XtxtType = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null';
export type XtxtValue = { path: string; type: XtxtType; text: string };
export const XTXT_TYPES: readonly XtxtType[] = [
  'object',
  'array',
  'string',
  'number',
  'boolean',
  'null',
];
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

/** Paths name explicit containers and their immediate children. */
export function pathParts(path: string): string[] {
  const parts = path.split('.');
  if (parts.shift() !== '$' || parts.length > 64) throw new Error(`Недопустимый путь: ${path}`);
  for (const part of parts) {
    if (!part || UNSAFE_KEYS.has(part) || !/^[\w$]+$/.test(part))
      throw new Error(`Недопустимая часть пути: ${path}`);
  }
  return parts;
}

function childrenOf(entries: Map<string, XtxtValue>): Map<string, string[]> {
  const children = new Map<string, string[]>();
  for (const path of entries.keys()) {
    const parts = pathParts(path);
    if (!parts.length) continue;
    const key = parts.pop()!;
    const parent = ['$', ...parts].join('.');
    if (!entries.has(parent)) throw new Error(`${path}: отсутствует контейнер ${parent}`);
    children.set(parent, [...(children.get(parent) ?? []), key]);
  }
  return children;
}

function scalar(entry: XtxtValue): unknown {
  if (entry.type === 'string') return entry.text;
  const text = entry.text.trim();
  if (entry.type === 'null' && text === '') return null;
  if (entry.type === 'boolean' && (text === 'true' || text === 'false')) return text === 'true';
  if (entry.type === 'number') {
    try {
      const value: unknown = JSON.parse(text);
      if (typeof value === 'number' && Number.isFinite(value)) return value;
    } catch {
      // Only a finite decimal literal is accepted, never an inferred value.
    }
  }
  throw new Error(`${entry.path}: некорректное значение типа ${entry.type}`);
}

function objectShape(shape: Shape, key: string, path: string): Shape {
  if (shape.kind === 'any') return shape;
  if (shape.kind !== 'object' || !Object.hasOwn(shape.fields, key))
    throw new Error(`${path}.${key}: неизвестное поле`);
  return shape.fields[key]!;
}

function requireFields(shape: Shape, keys: string[], path: string): void {
  if (shape.kind !== 'object') return;
  for (const [key, child] of Object.entries(shape.fields)) {
    if (!child.optional && !keys.includes(key)) throw new Error(`${path}.${key}: отсутствует поле`);
  }
}

function arrayKeys(keys: string[], path: string): string[] {
  const sorted = keys.sort((a, b) => Number(a) - Number(b));
  if (sorted.some((key, index) => key !== String(index)))
    throw new Error(`${path}: индексы массива должны идти от 0 без пропусков`);
  return sorted;
}

/** Build and strictly check every node before the legacy coercing validator runs. */
export function assembleXtxt(entries: Map<string, XtxtValue>, shape: Shape): unknown {
  if (!entries.has('$')) throw new Error('Отсутствует корневой блок path=$');
  const children = childrenOf(entries);
  function read(path: string, expected: Shape): unknown {
    const entry = entries.get(path)!;
    const keys = children.get(path) ?? [];
    if (expected.kind !== 'any' && entry.type !== expected.kind)
      throw new Error(`${path}: ожидался тип ${expected.kind}, получен ${entry.type}`);
    if (entry.type !== 'object' && entry.type !== 'array') {
      if (keys.length) throw new Error(`${path}: у скалярного поля есть дочерние блоки`);
      return scalar(entry);
    }
    if (entry.text.trim()) throw new Error(`${path}: контейнер должен иметь пустое содержимое`);
    if (entry.type === 'array') {
      const child = expected.kind === 'array' ? expected.of : expected;
      return arrayKeys(keys, path).map((key) => read(`${path}.${key}`, child));
    }
    requireFields(expected, keys, path);
    const value: Record<string, unknown> = Object.create(null);
    for (const key of keys) value[key] = read(`${path}.${key}`, objectShape(expected, key, path));
    return value;
  }
  return read('$', shape);
}
