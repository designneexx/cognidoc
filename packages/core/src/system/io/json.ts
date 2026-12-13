/**
 * SystemModel. Превращение текста от LLM в проверенную структуру.
 *
 * Здесь два независимых механизма:
 *   1. extractJson  — достать JSON из ответа, что бы модель вокруг него ни написала;
 *   2. validate     — проверить форму и мягко привести типы.
 *
 * Схема одновременно служит источником скелета для промпта (describeShape),
 * поэтому промпт и валидатор не могут разойтись.
 */

import { jsonrepair } from 'jsonrepair';
import { commentEnd, quoteEnd, repairObjectKeys, urlEnd } from './jsonKeys';

export type Shape =
  | { kind: 'string'; optional?: boolean; hint?: string }
  | { kind: 'number'; optional?: boolean; min?: number; max?: number; hint?: string }
  | { kind: 'boolean'; optional?: boolean; hint?: string }
  | { kind: 'array'; of: Shape; optional?: boolean; hint?: string }
  | { kind: 'object'; fields: Record<string, Shape>; optional?: boolean; hint?: string }
  | { kind: 'any'; optional?: boolean; hint?: string };

export const S = {
  string: (hint?: string): Shape => ({ kind: 'string', ...(hint ? { hint } : {}) }),
  number: (min?: number, max?: number, hint?: string): Shape => ({
    kind: 'number',
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    ...(hint ? { hint } : {}),
  }),
  boolean: (hint?: string): Shape => ({ kind: 'boolean', ...(hint ? { hint } : {}) }),
  array: (of: Shape, hint?: string): Shape => ({ kind: 'array', of, ...(hint ? { hint } : {}) }),
  object: (fields: Record<string, Shape>, hint?: string): Shape => ({
    kind: 'object',
    fields,
    ...(hint ? { hint } : {}),
  }),
  optional: (shape: Shape): Shape => ({ ...shape, optional: true }),
};

// ─────────────────────────────────────────────────────────────── извлечение ──

/**
 * Находит первую сбалансированную структуру верхнего уровня.
 * Учитывает строки и экранирование, поэтому скобка внутри строкового литерала
 * не сбивает счётчик — на этом ломался прежний `raw.match(/\{[\s\S]*\}/)`.
 *
 * Различает два исхода, которые раньше сливались в один: структуры нет вовсе
 * (модель ответила прозой) и структура открылась, но не закрылась (ответ
 * обрезан). Это разные болезни с разным лечением, и сообщать о них надо разное.
 */
function findBalanced(text: string): { balanced: string } | { unterminated: boolean } {
  const start = Math.min(...[text.indexOf('{'), text.indexOf('[')].filter((index) => index >= 0));
  if (!Number.isFinite(start)) return { unterminated: false };
  const stack: string[] = [];
  for (let index = start; index < text.length; index++) {
    const ch = text[index]!;
    const url = urlEnd(text, index);
    if (url !== undefined) {
      index = url - 1;
      continue;
    }
    const comment = commentEnd(text, index);
    if (comment !== undefined) {
      index = comment - 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '“' || ch === '”') {
      const end = quoteEnd(text, index);
      if (end < 0) return { unterminated: true };
      index = end;
    } else if (ch === '{' || ch === '[') stack.push(ch === '{' ? '}' : ']');
    else if (ch === '}' || ch === ']') {
      if (stack.pop() !== ch) return { unterminated: true };
      if (!stack.length) return { balanced: text.slice(start, index + 1) };
    }
  }
  // Нельзя выдавать вложенный объект за целый ответ при незакрытом корне.
  return { unterminated: true };
}

/**
 * Починка того, что LLM ломает чаще всего.
 *
 * Только синтаксис, не смысл. Прежняя своя реализация чинила ровно два
 * случая — висячую запятую и кавычки, — а модель пропускает закрывающую
 * кавычку у ключа, ставит одиночные вместо двойных, обрамляет ключи скобками.
 * Пакет `jsonrepair` покрывает эти поломки, не додумывая содержание: если
 * починить нельзя, возвращается undefined, и исход остаётся прежним — unparsable.
 *
 * Валидный JSON через починку не пропускается: она нормализует текст,
 * который и так верен, и меняла бы то, что менять не нужно.
 */
function repair(candidate: string): string | undefined {
  try {
    return jsonrepair(candidate);
  } catch {
    return undefined;
  }
}
/**
 * Почему JSON не достали. Сообщение «JSON не разобран» без этого различения
 * не даёт ни понять причину, ни выбрать лечение: пустой ответ, проза вместо
 * структуры, обрыв на середине и синтаксическая порча — четыре разные вещи.
 */
export type ExtractionFailure = 'empty' | 'no-json' | 'unterminated' | 'unparsable';

const FAILURE_MEANING: Record<ExtractionFailure, string> = {
  empty: 'модель вернула пустой ответ — нечего разбирать',
  'no-json': 'модель ответила прозой: ни одной структуры { } или [ ] в ответе нет',
  unterminated:
    'структура открылась и не закрылась — ответ обрезан на середине ' +
    '(чаще всего упёрся в предел длины ответа модели)',
  unparsable:
    'структура найдена целиком, но JSON в ней битый и не починился ' +
    '(висячая запятая, кавычки, комментарии внутри)',
};

export class JsonExtractionError extends Error {
  constructor(
    readonly reason: ExtractionFailure,
    readonly raw: string,
  ) {
    super(FAILURE_MEANING[reason]);
    this.name = 'JsonExtractionError';
  }

  /** Начало ответа: по нему сразу видно, чем модель ответила вместо JSON. */
  get excerpt(): string {
    const flat = this.raw.replace(/\s+/g, ' ').trim();
    return flat.length > 160 ? `${flat.slice(0, 160)}…` : flat;
  }
}

export function extractJson(raw: string): unknown {
  if (!raw.trim()) throw new JsonExtractionError('empty', raw);

  const withoutFences = raw.replace(/```[a-zA-Z]*\n?/g, '').replace(/```/g, '');
  let unterminated = false;
  let unparsable = false;

  // Ограждения внутри корректного строкового значения принадлежат данным.
  const candidates = [raw, withoutFences];
  // Сначала прежний разбор/починка. Нормализация ключей — только запасной путь.
  for (let index = 0; index < candidates.length; index++) {
    const candidate = candidates[index]!;
    const found = findBalanced(candidate);

    if (!('balanced' in found)) {
      unterminated = unterminated || found.unterminated;
      if (index < 2) addKeyRepair(candidate, candidates);
      continue;
    }

    /**
     * Сначала обычный разбор, и только при его отказе — починка того же
     * извлечённого фрагмента. Обратный порядок испортил бы валидный ответ.
     */
    try {
      return JSON.parse(found.balanced);
    } catch {
      // ниже — восстановление
    }

    const repaired = repair(found.balanced);

    if (repaired !== undefined) {
      try {
        return JSON.parse(repaired);
      } catch {
        // починка не помогла — исход прежний
      }
    }

    unparsable = true;
    if (index < 2) addKeyRepair(candidate, candidates);
  }

  if (unparsable) throw new JsonExtractionError('unparsable', raw);
  throw new JsonExtractionError(unterminated ? 'unterminated' : 'no-json', raw);
}

function addKeyRepair(candidate: string, candidates: string[]): void {
  const start = Math.min(
    ...[candidate.indexOf('{'), candidate.indexOf('[')].filter((index) => index >= 0),
  );
  if (!Number.isFinite(start)) return;
  // Кавычки в прозе до корня (например Here's JSON) не являются строками JSON.
  const structure = candidate.slice(start);
  const repaired = repairObjectKeys(structure);
  if (repaired !== structure && !candidates.includes(repaired)) candidates.push(repaired);
}

// ─────────────────────────────────────────────────────────────── валидация ──

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: string[] };

/**
 * Приведение типов намеренно мягкое: nano-модели регулярно отдают число строкой
 * и одиночный объект там, где просили массив. Это форма ответа, а не его смысл,
 * поэтому чинится кодом, а не повторным вызовом за деньги.
 */
function coerce(value: unknown, shape: Shape, path: string, errors: string[]): unknown {
  if (value === undefined || value === null) {
    if (shape.optional) return undefined;
    errors.push(`${path}: отсутствует обязательное поле`);
    return undefined;
  }

  switch (shape.kind) {
    case 'any':
      return value;

    case 'string':
      if (typeof value === 'string') return value;
      if (typeof value === 'number' || typeof value === 'boolean') return String(value);
      errors.push(`${path}: ожидалась строка, пришло ${typeof value}`);
      return undefined;

    case 'number': {
      const num = typeof value === 'string' ? Number(value) : value;
      if (typeof num !== 'number' || !Number.isFinite(num)) {
        errors.push(`${path}: ожидалось число, пришло ${JSON.stringify(value)}`);
        return undefined;
      }
      const clampedLow = shape.min !== undefined ? Math.max(shape.min, num) : num;
      return shape.max !== undefined ? Math.min(shape.max, clampedLow) : clampedLow;
    }

    case 'boolean':
      if (typeof value === 'boolean') return value;
      if (value === 'true') return true;
      if (value === 'false') return false;
      errors.push(`${path}: ожидался boolean, пришло ${JSON.stringify(value)}`);
      return undefined;

    case 'array': {
      const items = Array.isArray(value) ? value : [value];
      const result: unknown[] = [];
      items.forEach((item, index) => {
        const before = errors.length;
        const coerced = coerce(item, shape.of, `${path}[${index}]`, errors);
        // Битый элемент выбрасываем, но весь массив из-за него не теряем.
        if (errors.length === before) result.push(coerced);
        else errors.length = before;
      });
      return result;
    }

    case 'object': {
      if (typeof value !== 'object' || Array.isArray(value)) {
        errors.push(`${path}: ожидался объект`);
        return undefined;
      }
      const source = value as Record<string, unknown>;
      const result: Record<string, unknown> = {};
      for (const [key, fieldShape] of Object.entries(shape.fields)) {
        const fieldPath = path ? `${path}.${key}` : key;
        const coerced = coerce(source[key], fieldShape, fieldPath, errors);
        if (coerced !== undefined) result[key] = coerced;
      }
      return result;
    }
  }
}

export function validate<T>(value: unknown, shape: Shape): ValidationResult<T> {
  const errors: string[] = [];
  const coerced = coerce(value, shape, '', errors);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: coerced as T };
}

// ────────────────────────────────────────────────── скелет ответа в промпт ──

/**
 * Валидная заглушка по схеме — для режима --dry, где весь пайплайн
 * прогоняется без обращения к модели. Проверяет каркас, а не содержание.
 */
export function stubFromShape(shape: Shape, label = 'dry-run'): unknown {
  switch (shape.kind) {
    case 'string':
      return `${label}: ${shape.hint ?? 'заглушка'}`;
    case 'number':
      return shape.min ?? 0;
    case 'boolean':
      return true;
    case 'any':
      return null;
    case 'array':
      return [stubFromShape(shape.of, label)];
    case 'object': {
      const result: Record<string, unknown> = {};
      for (const [key, field] of Object.entries(shape.fields)) {
        result[key] = stubFromShape(field, label);
      }
      return result;
    }
  }
}

/** Строит из схемы образец JSON, который вставляется в промпт. */
export function describeShape(shape: Shape, indent = ''): string {
  const next = indent + '  ';

  switch (shape.kind) {
    case 'string':
      return `"${shape.hint ?? 'строка'}"`;
    case 'number':
      return shape.hint ? `0 /* ${shape.hint} */` : '0';
    case 'boolean':
      return shape.hint ? `true /* ${shape.hint} */` : 'true';
    case 'any':
      return `null /* ${shape.hint ?? 'любое значение'} */`;
    case 'array':
      return `[\n${next}${describeShape(shape.of, next)}\n${indent}]`;
    case 'object': {
      const entries = Object.entries(shape.fields).map(
        ([key, field]) => `${next}"${key}": ${describeShape(field, next)}`,
      );
      return `{\n${entries.join(',\n')}\n${indent}}`;
    }
  }
}
