/**
 * Файловый порт ядра.
 *
 * Ядро не знает, откуда берутся файлы: с диска, из архива, из сети или из
 * заранее собранного снимка. Оно знает только этот контракт, поэтому разбор
 * проекта можно запустить и без файловой системы — например, над сохранённым
 * состоянием или над подменой в тестах.
 *
 * Все операции асинхронные. Синхронное чтение было удобнее в коде, но именно
 * оно и привязывало ядро к `node:fs`: любой другой источник пришлось бы
 * подпирать синхронной реализацией, которой у него может не быть.
 */

/** Файл, каким его видит ядро. Совпадает по форме с `FileNode` ядра. */
export type SourceFile = {
  /** Стабильный идентификатор от relPath: переживает перезапуски. */
  id: string;
  /** Путь от корня проекта, всегда через прямой слэш. */
  relPath: string;
  /** Абсолютный путь. Единственное, чем читают файл. */
  absPath: string;
  name: string;
  ext: string;
  sizeBytes: number;
  /** Двоичный файл в LLM не отправляется никогда. */
  isBinary: boolean;
};

/** Результат обхода: то, из чего строится модель проекта. */
export type ScannedProject = {
  rootDir: string;
  files: SourceFile[];
  /** Текстовое дерево — то, что видит Архитектор на первом шаге. */
  tree: string;
  /** Что пропущено и почему: пропуск — факт, о котором нужно уметь сказать. */
  skipped: { relPath: string; reason: string }[];
};

/** Прочитанное содержимое. `null` от `load` означает «прочитать нельзя». */
export type LoadedSource = {
  node: SourceFile;
  content: string;
  lineCount: number;
  /** Хеш содержимого: ключ кэша. Файл не изменился — ответ берётся с диска. */
  contentHash: string;
  truncated: boolean;
};

/** Кусок файла, который влезает в окно модели. */
export type SourceChunk = {
  index: number;
  total: number;
  fromLine: number;
  toLine: number;
  text: string;
};

export type ScanOptions = {
  /** Файл крупнее не читается — но в дереве остаётся: его существование само по себе факт. */
  hardFileCharLimit: number;
};

/**
 * Источник файлов проекта.
 *
 * `load` возвращает `null`, а не бросает: файл могли удалить после сканирования,
 * и это не ошибка источника — это факт, о котором вызывающий решает сам.
 */
export interface FileSource {
  scan(rootDir: string, options: ScanOptions): Promise<ScannedProject>;
  load(file: SourceFile): Promise<LoadedSource | null>;
  /** Нарезка уже прочитанного файла: сети и диска здесь нет. */
  chunk(file: LoadedSource): SourceChunk[];
}
