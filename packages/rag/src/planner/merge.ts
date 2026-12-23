import type { Operation } from '@cognidoc/apply';
import { truncate } from '../retrieve/budget';

/** Для следующего вызова передаём только изменения, а не ещё одну копию исходников. */
export function editHistory(operations: Operation[], budget: number): string {
  if (!operations.length || !budget) return '';
  const recent = operations
    .slice(-10)
    .reverse()
    .map((op) => {
      if (op.op === 'install') return 'install ' + op.packages.join(', ');
      if (op.op === 'patch') {
        return `${op.path}: ${truncate(op.find, 180)} → ${truncate(op.replace, 350)}`;
      }
      return `${op.path}: ${op.op}`;
    });
  return truncate(
    [
      'Уже предложенные операции (последние сначала). Учитывай их результат при выборе find.',
      'Не повторяй правки. Для уточнения замени ранее предложенный код через patch.',
      ...recent,
    ].join('\n'),
    budget,
  );
}

/**
 * Маркер для ручной проверки, а не правило слияния вызовов. Ищем только
 * соседние самостоятельные вызовы хуков с простыми объектами параметров,
 * чьи наборы ключей совпали или один расширяет другой. Разные функции,
 * присваивания и повторения в разных компонентах не объединяем.
 */
export function repeatedHook(path: string, before: string, after: string): string | undefined {
  if (!/\.[cm]?[jt]sx?$/iu.test(path)) return;
  const pairs = (text: string) => {
    const found = new Map<string, number>();
    let previous: { name: string; keys: Set<string> } | undefined;
    for (const line of text.split(/\r?\n/u)) {
      if (!line.trim()) continue;
      const call = /^\s*(use[A-Z]\w*)\s*\(\s*\{([^{}]*)\}\s*\)\s*;?\s*$/u.exec(line);
      if (!call) {
        previous = undefined;
        continue;
      }
      const name = call[1]!;
      const keys = new Set(
        call[2]!.split(',').flatMap((field) => /^\s*([\w$]+)\s*:/u.exec(field)?.[1] ?? []),
      );
      if (
        previous?.name === name &&
        Math.min(keys.size, previous.keys.size) >= 2 &&
        ([...keys].every((k) => previous!.keys.has(k)) ||
          [...previous.keys].every((k) => keys.has(k)))
      ) {
        found.set(name, (found.get(name) ?? 0) + 1);
      }
      previous = { name, keys };
    }
    return found;
  };
  const added = pairs(after);
  if (!added.size) return;
  const initial = pairs(before);
  for (const [name, count] of added) if (count > (initial.get(name) ?? 0)) return name;
}

/**
 * Склейка ответов по фрагментам одного файла.
 *
 * Когда файл больше контекста, план по нему собирается несколькими вызовами,
 * и каждый видит свой кусок. Склеивать их наивно нельзя: модель, видя только
 * вторую часть, предлагает полное содержимое, начинающееся с этой части, и
 * запись такой операции уничтожит первую половину файла.
 *
 * Поэтому правила разные для разных видов ответа: правка участком терпит
 * склейку — несколько замен в одном файле применяются по порядку; полная
 * запись допустима только от вызова, видевшего файл целиком.
 */

/**
 * Полная запись файла, который показан частями, не применяется.
 *
 * Её содержимое покрывает только видимый кусок: запись из первой части
 * удалила бы конец файла, из любой другой — начало. Такое предложение
 * не применяется, но и не выбрасывается: код в нём может быть верным,
 * и человек увидит его в тексте ответа.
 *
 * Отбрасывается только запись самого нарезанного файла. Раньше здесь
 * отбрасывались все `write` подряд, и запись нового компонента, придуманная
 * при разборе части CSS, пропадала с сообщением про «часть 2 со строки 1185
 * файла CustomSelect.tsx» — чужие строки под чужим именем.
 */
export function demoteWholeWrites(
  operations: Operation[],
  fragment: { index: number; fromLine: number },
  chunkPath: string,
): { operations: Operation[]; notes: string[] } {
  const kept: Operation[] = [];
  const notes: string[] = [];
  const target = normalise(chunkPath);

  for (const operation of operations) {
    if (operation.op !== 'write' || normalise(operation.path) !== target) {
      kept.push(operation);
      continue;
    }

    const where =
      fragment.index === 0
        ? 'в запросе только начало файла — запись удалила бы его конец'
        : `в запросе часть ${fragment.index + 1} со строки ${fragment.fromLine}, ` +
          'запись удалила бы его начало';

    notes.push(`${operation.path}: полное содержимое не применяется — ${where}`);
  }

  return { operations: kept, notes };
}

/** Путь в том же виде, в каком сравнивает планировщик. */
function normalise(path: string): string {
  return path
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '');
}
