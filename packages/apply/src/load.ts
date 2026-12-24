import { readFile } from 'node:fs/promises';
import { parseInstructionsLenient, type Dropped } from './normalise';
import type { Instructions } from './schema';

/**
 * Загрузка инструкций из файла или по ссылке.
 *
 * Источник не доверенный в обоих случаях: файл мог быть сгенерирован той же
 * моделью, что и ответ по ссылке. Разбор терпим к форме, но не к смыслу:
 * непрошедшая операция отбрасывается с причиной, а не роняет весь план.
 * Прежде одна операция без `content` обнуляла всё, включая верные шаги, —
 * и человек видел «инструкции не соответствуют формату» вместо плана.
 */

const MAX_BYTES = 8 * 1024 * 1024;

function isUrl(source: string): boolean {
  return source.startsWith('http://') || source.startsWith('https://');
}

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url);

  if (!response.ok) {
    throw new Error(`источник ответил ${response.status}: ${url}`);
  }

  const text = await response.text();
  if (text.length > MAX_BYTES) {
    throw new Error(`инструкции слишком велики: ${text.length} байт`);
  }

  return text;
}

/**
 * Загрузка инструкций: терпимо к форме, строго к содержанию.
 *
 * Возвращает и то, что отброшено. Молча проглоченная операция — это правка,
 * которую просили, но не сделали; показать причину важнее, чем сохранить
 * аккуратный вид отчёта.
 */
export async function loadInstructions(
  source: string,
): Promise<{ instructions: Instructions; dropped: Dropped[] }> {
  const text = isUrl(source) ? await fetchText(source) : await readFile(source, 'utf8');

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`источник вернул не JSON: ${source}`);
  }

  const { instructions, dropped } = parseInstructionsLenient(parsed);
  if (isUrl(source)) {
    const query = new URL(source).searchParams;
    if (query.has('projectName')) {
      for (const name of query.getAll('projectName')) query.append('galaxyName', name);
    }
    const keys = ['galaxyName', 'projectId', 'rootId'] as const;
    if (
      (instructions.target ||
        query.has('rootId') ||
        (query.has('galaxyName') && query.has('projectId'))) &&
      keys.some(
        (key) => query.getAll(key).length !== 1 || query.get(key) !== instructions.target?.[key],
      )
    ) {
      throw new Error('Целевая галактика плана не совпадает со ссылкой');
    }
  }

  /**
   * Ни одной применимой операции — это не «план с оговорками», а отказ.
   * Отказ лучше показать явно: применять нечего.
   */
  if (instructions.operations.length === 0 && instructions.steps.length === 0) {
    const why = dropped.map((item) => `${item.where}: ${item.reason}`).join('; ');

    throw new Error(`инструкции не содержат ничего применимого — ${why || 'пустой ответ'}`);
  }

  return { instructions, dropped };
}
