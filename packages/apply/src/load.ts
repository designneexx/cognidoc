import { readFile } from 'node:fs/promises';
import { instructionsSchema, type Instructions } from './schema';

/**
 * Загрузка инструкций из файла или по ссылке.
 *
 * Источник не доверенный в обоих случаях: файл мог быть сгенерирован той же
 * моделью, что и ответ по ссылке. Разбор строгий — схема не прощает лишних
 * полей формы и обрывов, потому что частично понятая инструкция применяется
 * частично, а это худший из исходов.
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

export async function loadInstructions(source: string): Promise<Instructions> {
  const text = isUrl(source) ? await fetchText(source) : await readFile(source, 'utf8');

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`источник вернул не JSON: ${source}`);
  }

  const result = instructionsSchema.safeParse(parsed);

  if (!result.success) {
    const where = result.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');

    throw new Error(`инструкции не соответствуют формату — ${where}`);
  }

  return result.data;
}
