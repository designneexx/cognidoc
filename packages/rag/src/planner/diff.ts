import { readFileSync } from 'node:fs';
import { applyPatch } from '@cognidoc/apply';
import { join } from 'pathe';

/**
 * Изменения файла в том виде, в каком их ждёт просмотрщик.
 *
 * Раньше сервер считал diff сам и отдавал готовые hunk'и. Это работало,
 * но заставляло держать на бэкенде разбор изменений, языковую разметку
 * и расчёт номеров строк — всё это нужно только показу, а показ происходит
 * в браузере. Теперь сервер отдаёт два полных текста, а diff строит фронт:
 * библиотека `@git-diff-view` умеет и сравнение, и подсветку, и свёртку
 * неизменённых участков лучше, чем самодельная реализация.
 *
 * Тексты берутся с диска, а не из корпуса. Корпус обрезает исходник
 * на 40 000 знаках и дописывает пометку об обрезке: в diff она попала бы
 * как настоящая строка кода и весомо исказила бы сравнение — «удалили»
 * всё, что не поместилось.
 *
 * Правка участком считается здесь же, а не на фронте: применять её будет
 * команда в терминале, и показ обязан идти через тот же код. Иначе человек
 * подтверждает одно, а на диск ложится другое.
 */

export type FileDiff = {
  path: string;
  /** Текущий текст файла. Пустая строка — файл создаётся. */
  before: string;
  /** Предлагаемый текст. */
  after: string;
  /** Файл новый: сравнивать не с чем, но показать его всё равно надо. */
  added: boolean;
};

/** Язык подсветки по расширению: знание о языках живёт рядом с показом. */
export function languageOf(path: string): string {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();

  const known: Record<string, string> = {
    ts: 'typescript',
    tsx: 'tsx',
    js: 'javascript',
    jsx: 'jsx',
    mjs: 'javascript',
    cjs: 'javascript',
    json: 'json',
    css: 'css',
    html: 'xml',
    md: 'markdown',
    py: 'python',
    go: 'go',
    java: 'java',
    rs: 'rust',
    rb: 'ruby',
    php: 'php',
    sh: 'bash',
    yml: 'yaml',
    yaml: 'yaml',
  };

  return known[ext] ?? 'plaintext';
}

/**
 * Снимок файла на диске.
 *
 * Отсутствие файла и пустой файл — разные состояния, и разница не косметическая:
 * по ней решается, что показать как создание. Прежняя реализация ловила любую
 * ошибку чтения и возвращала пустой текст, поэтому файл без прав, каталог
 * вместо файла и битая ссылка выглядели как «файла нет» — план молча показывал
 * создание поверх существующего.
 *
 * Поэтому отсутствием считается только `ENOENT`. Всё остальное — ошибка,
 * и она уходит наверх, а не растворяется в пустой строке.
 */
type Snapshot = { exists: boolean; text: string };

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}

function snapshotOf(projectDir: string, relPath: string): Snapshot {
  try {
    return { exists: true, text: readFileSync(join(projectDir, relPath), 'utf8') };
  } catch (error) {
    if (isMissing(error)) return { exists: false, text: '' };
    throw error;
  }
}

/**
 * Собирает diff-пару для одной операции записи.
 *
 * Текущий текст читается с диска при составлении плана: файл мог измениться
 * после того, как сгенерировали документацию, и сравнение с устаревшим
 * корпусом показало бы правку, которой нет.
 */
export function diffOf(projectDir: string, path: string, newText: string): FileDiff {
  const snapshot = snapshotOf(projectDir, path);

  return {
    path,
    before: snapshot.text,
    after: newText,
    added: !snapshot.exists,
  };
}

/**
 * Diff-пара по всем операциям, меняющим текст файла.
 *
 * Операции одного файла применяются по порядку к растущему тексту — так же,
 * как это сделает выполнение. Прежде каждая правка сравнивалась с исходным
 * файлом на диске: вторая правка того же файла опирается на текст, которого
 * в исходнике ещё нет, и её diff пропадал, хотя применялась она успешно.
 */
export function diffsOf(
  projectDir: string,
  operations: { op: string; path?: string; content?: string; find?: string; replace?: string }[],
): FileDiff[] {
  const snapshots = new Map<string, Snapshot>();
  const current = new Map<string, string>();
  const diffs: FileDiff[] = [];

  /**
   * Состояние файла до всех операций.
   *
   * `added` — свойство файла, а не шага: после `write`, создавшего файл,
   * следующий `patch` не делает его «существовавшим». Снимок берётся один раз
   * при первом обращении и больше не обновляется, а текст для сравнения
   * берётся из `current` — он живёт последовательно.
   */
  const initial = (path: string): Snapshot => {
    if (!snapshots.has(path)) {
      const snapshot = snapshotOf(projectDir, path);
      snapshots.set(path, snapshot);
      current.set(path, snapshot.text);
    }

    return snapshots.get(path)!;
  };

  const textOf = (path: string): string => {
    initial(path);

    return current.get(path) ?? '';
  };

  for (const operation of operations) {
    if (!operation.path) continue;

    if (operation.op === 'write') {
      const before = textOf(operation.path);
      const after = operation.content ?? '';

      current.set(operation.path, after);
      diffs.push({
        path: operation.path,
        before,
        after,
        added: !initial(operation.path).exists,
      });
      continue;
    }

    if (operation.op !== 'patch') continue;

    const before = textOf(operation.path);
    const patched = applyPatch(before, operation.find ?? '', operation.replace ?? '');

    /**
     * Правка участком, который не нашёлся, показывается как отсутствие
     * изменений: рисовать diff по несостоявшейся замене значит показать
     * правку, которой не будет. Причина при этом уже лежит в `missing`.
     */
    if (!patched.ok) continue;

    current.set(operation.path, patched.text);
    diffs.push({
      path: operation.path,
      before,
      after: patched.text,
      added: !initial(operation.path).exists,
    });
  }

  return diffs;
}
