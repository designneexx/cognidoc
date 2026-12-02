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

function readCurrent(projectDir: string, relPath: string): string {
  try {
    return readFileSync(join(projectDir, relPath), 'utf8');
  } catch {
    // Файла нет: операция его создаёт. Пустой текст — правильный ответ.
    return '';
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
  const before = readCurrent(projectDir, path);

  return {
    path,
    before,
    after: newText,
    added: before.length === 0,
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
  const current = new Map<string, string>();
  const diffs: FileDiff[] = [];

  const textOf = (path: string): string => {
    if (!current.has(path)) current.set(path, readCurrent(projectDir, path));

    return current.get(path) ?? '';
  };

  for (const operation of operations) {
    if (!operation.path) continue;

    if (operation.op === 'write') {
      const before = textOf(operation.path);
      const after = operation.content ?? '';

      current.set(operation.path, after);
      diffs.push({ path: operation.path, before, after, added: before.length === 0 });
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
    diffs.push({ path: operation.path, before, after: patched.text, added: false });
  }

  return diffs;
}
