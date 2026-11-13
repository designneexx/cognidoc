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
  /** Дата последнего изменения (ISO 8601). Не гарантируется (может быть undefined в старых снимках). */
  lastModified?: string;
  /**
   * Грубая классификация: к чему относится файл.
   * Детерминированная (по пути/расширению) + гипотеза Архитектора.
   */
  classification?: FileClassification;
};

/**
 * Категория файла: что это и зачем оно в проекте.
 *
 * `source` — детерминировано по пути/расширению (высокая уверенность).
 * `inferred` — гипотеза Архитектора (может быть пересмотрена).
 */
export type FileClassification = {
  category: FileCategory;
  /** Откуда взялась классификация. */
  source: 'deterministic' | 'inferred';
  /** Уверенность (0..1). Детерминированная = 1, инференция зависит от Архитектора. */
  confidence: number;
  /** Почему отнесли к этой категории (для отладки и объяснения). */
  reason?: string;
};

export type FileCategory =
  | 'source' // Исходный код: .ts, .js, .py, .go, .rs, ...
  | 'test' // Тесты: __tests__/, *.test.*, *.spec.*, test/
  | 'config' // Конфигурация: package.json, tsconfig.json, .env, *.config.*
  | 'build' // Сборка и инструментарий: webpack, esbuild, scripts/
  | 'docs' // Документация: README, CHANGELOG, docs/, *.md
  | 'assets' // Статичные ресурсы: изображения, шрифты, стили (если не CSS-in-JS)
  | 'generated' // Сгенерированный код: dist/, build/, .next/, types из proto
  | 'other'; // Не подходит ни под одну категорию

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
