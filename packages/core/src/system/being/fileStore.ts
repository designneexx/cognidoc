import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { FileNode } from '../../types';

/**
 * SystemModel. Чтение содержимого.
 *
 * Работает только с absPath из Бытия. Прежняя версия принимала путь
 * относительно сканируемой папки и резолвила его от process.cwd() — при разборе
 * чужого проекта все чтения молча возвращали null, и модель уверенно
 * рассуждала о пустоте.
 */

export type LoadedFile = {
  node: FileNode;
  content: string;
  lineCount: number;
  /** Хеш содержимого: ключ кэша. Файл не изменился — ответ автора берётся с диска. */
  contentHash: string;
  truncated: boolean;
};

export type Chunk = {
  index: number;
  total: number;
  fromLine: number;
  toLine: number;
  text: string;
};

/**
 * Синхронное чтение уже доступных файлов — то, что видят системные модули.
 *
 * Внешний мир ядро видит через асинхронный порт `FileSource`, но граф, индекс
 * имён, Критик и Анатом работают синхронно: они вызываются сотни раз на
 * прогон, и протаскивать `await` через каждый из них значило бы менять
 * публичные сигнатуры ради одного места, где действительно ждут диск.
 * Поэтому асинхронность живёт на границе — в фазе 0 файлы читаются один раз,
 * а дальше читатель отдаёт их из памяти.
 */
export type SyncFileReader = {
  load(node: FileNode): LoadedFile | null;
  chunk(file: LoadedFile): Chunk[];
};

export class FileStore implements SyncFileReader {
  private readonly cache = new Map<string, LoadedFile | null>();

  constructor(
    private readonly maxFileChars: number,
    private readonly chunkChars: number,
  ) {}

  load(node: FileNode): LoadedFile | null {
    const cached = this.cache.get(node.id);
    if (cached !== undefined) return cached;

    const loaded = this.read(node);
    this.cache.set(node.id, loaded);
    return loaded;
  }

  private read(node: FileNode): LoadedFile | null {
    if (node.isBinary) return null;

    let raw: string;
    try {
      raw = readFileSync(node.absPath, 'utf-8');
    } catch {
      return null;
    }

    // Расширение может врать. Нулевой байт — не врёт.
    if (raw.includes('\0')) return null;

    return {
      node,
      content: raw,
      lineCount: raw.split('\n').length,
      contentHash: createHash('sha256').update(raw).digest('hex').slice(0, 16),
      truncated: false,
    };
  }

  /**
   * Режет файл на куски по границам объявлений верхнего уровня.
   * Файл, который влезает целиком, возвращается одним куском — самый частый случай.
   */
  chunk(file: LoadedFile): Chunk[] {
    if (file.content.length <= this.maxFileChars) {
      return [
        {
          index: 0,
          total: 1,
          fromLine: 1,
          toLine: file.lineCount,
          text: file.content,
        },
      ];
    }

    const lines = file.content.split('\n');
    const chunks: Chunk[] = [];

    let buffer: string[] = [];
    let bufferChars = 0;
    let startLine = 1;

    const flush = (endLine: number): void => {
      if (buffer.length === 0) return;
      chunks.push({
        index: chunks.length,
        total: 0, // проставим после
        fromLine: startLine,
        toLine: endLine,
        text: buffer.join('\n'),
      });
      buffer = [];
      bufferChars = 0;
      startLine = endLine + 1;
    };

    lines.forEach((line, i) => {
      buffer.push(line);
      bufferChars += line.length + 1;

      // Режем только на границе верхнего уровня: разрыв посреди функции
      // даёт модели бессмысленный фрагмент.
      const nextLine = lines[i + 1];
      const atBoundary = nextLine !== undefined && isTopLevelBoundary(nextLine);

      if (bufferChars >= this.chunkChars && atBoundary) flush(i + 1);
      // Аварийный сброс: границы может не быть вовсе (минифицированный код).
      else if (bufferChars >= this.chunkChars * 2) flush(i + 1);
    });

    flush(lines.length);

    return chunks.map((chunk) => ({ ...chunk, total: chunks.length }));
  }

  /** Содержимое с номерами строк — чтобы автор мог сослаться на строку, а Критик проверить. */
  static withLineNumbers(text: string, startLine = 1): string {
    return text
      .split('\n')
      .map((line, i) => `${String(startLine + i).padStart(4, ' ')}| ${line}`)
      .join('\n');
  }
}

/**
 * Строка начинает объявление верхнего уровня? Намеренно грубая эвристика
 * поверх всех языков сразу: нулевой отступ и непустое начало.
 */
function isTopLevelBoundary(line: string): boolean {
  if (line.length === 0) return false;
  if (/^\s/.test(line)) return false;
  if (/^[})\];]/.test(line)) return false;
  return true;
}
