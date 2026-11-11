import { parseStepLenient, type PlanStep } from '@cognidoc/apply';

/**
 * Разбор шага из потока, пока JSON ещё не дописан.
 *
 * Модель отвечает одним объектом, и целиком он готов только в конце — но шаги
 * идут массивом, и каждый следующий объект закрывается раньше общего. Ждать
 * конца значит держать читателя перед пустым экраном ровно столько, сколько
 * пишется весь план; показывать шаг сразу — дать ему читать, пока пишется
 * остальное.
 *
 * Полный JSON.parse здесь неприменим: он падает на незакрытом массиве.
 * Поэтому нужен только один приём — найти в массиве `steps` объекты, у которых
 * закрылась фигурная скобка. Это не разбор JSON, а счёт скобок вне строк:
 * внутри строки скобки — текст, и учитывать их значило бы ломать шаг
 * с кодом вроде `if (!raw) { return }`.
 */

/** Где в потоке находится массив `steps`. */
type Scan = {
  /** Позиция после `"steps": [`, с которой ищем объекты. -1 — ключа ещё нет. */
  from: number;
  /** Сколько символов уже разобрано: повторно шаг не показывается. */
  cursor: number;
  /** Сколько шагов уже отдано — номер для `order`, если модель его не дала. */
  emitted: number;
};

export type StepScanner = {
  /** Забирает новые шаги из накопленного текста. Возвращает только новые. */
  push(text: string): PlanStep[];
  /** Все отданные шаги: нужны, когда поток закончился, а разбор — нет. */
  steps(): PlanStep[];
};

const STEPS_KEY = /"steps"\s*:\s*\[/;

function skipString(text: string, start: number): number {
  let index = start + 1;

  while (index < text.length) {
    const char = text[index];

    if (char === '\\') {
      index += 2;
      continue;
    }

    if (char === '"') return index + 1;
    index += 1;
  }

  return text.length;
}

/**
 * Находит конец объекта, начатого в `start`, или -1, если он ещё не закрыт.
 *
 * Глубина ведётся по `{` и `}`, строки пропускаются целиком. Экранирование
 * внутри строки учтено: `\"` — это кавычка в тексте, а не конец строки.
 */
function closeOf(text: string, start: number): number {
  let depth = 0;
  let index = start;

  while (index < text.length) {
    const char = text[index];

    if (char === '"') {
      index = skipString(text, index);
      continue;
    }

    if (char === '{') depth += 1;
    if (char === '}') {
      depth -= 1;
      if (depth === 0) return index + 1;
    }

    index += 1;
  }

  return -1;
}

export function createStepScanner(): StepScanner {
  const scan: Scan = { from: -1, cursor: 0, emitted: 0 };
  const found: PlanStep[] = [];

  return {
    push(text: string): PlanStep[] {
      const fresh: PlanStep[] = [];

      if (scan.from === -1) {
        const match = STEPS_KEY.exec(text);
        if (!match) return fresh;

        scan.from = match.index + match[0].length;
        scan.cursor = scan.from;
      }

      while (scan.cursor < text.length) {
        const open = text.indexOf('{', scan.cursor);
        // `]` раньше `{` — массив закрыт, шагов больше не будет.
        const closeBracket = text.indexOf(']', scan.cursor);

        if (open === -1) break;
        if (closeBracket !== -1 && closeBracket < open) break;

        const end = closeOf(text, open);
        if (end === -1) break;

        scan.cursor = end;

        let raw: unknown;
        try {
          raw = JSON.parse(text.slice(open, end));
        } catch {
          // Битый объект пропускаем молча: следующий шаг важнее разбора этого.
          continue;
        }

        const parsed = parseStepLenient(raw, scan.emitted);
        if (!parsed.ok) continue;

        scan.emitted += 1;
        fresh.push(parsed.step);
        found.push(parsed.step);
      }

      return fresh;
    },

    steps: () => found,
  };
}

/**
 * Сводка из недописанного ответа.
 *
 * `summary` идёт в JSON раньше `steps`, но строкой: её видно, как только
 * закрылась кавычка. Пока не закрылась — показывать половину фразы незачем,
 * поэтому ждём закрывающую кавычку.
 */
export function readSummary(text: string): string | undefined {
  const match = /"summary"\s*:\s*"/.exec(text);
  if (!match) return undefined;

  let index = match.index + match[0].length;
  let value = '';

  while (index < text.length) {
    const char = text[index];

    if (char === '\\') {
      const next = text[index + 1];
      if (next === undefined) return undefined;

      value += next === 'n' ? '\n' : next === 't' ? '\t' : next;
      index += 2;
      continue;
    }

    if (char === '"') return value;
    value += char;
    index += 1;
  }

  return undefined;
}
