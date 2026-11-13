import type {
  FileSource,
  LoadedSource,
  ScanOptions,
  ScannedProject,
  SourceChunk,
  SourceFile,
} from '@cognidoc/contracts';
import type { Being, FileNode } from '../../types';
import { FileStore, type Chunk, type SyncFileReader, type LoadedFile } from './fileStore';
import { scanBeing } from './fsScanner';

/**
 * Файловый источник по умолчанию: диск через node:fs.
 *
 * Здесь нет новой логики — сканер и чтение остались прежними и лишь
 * подключены через порт. Это и есть условие среза: другой источник файлов
 * становится возможным, а прогон над диском не меняется ни в одном байте.
 */
export function createFsFileSource(maxFileChars: number, chunkChars: number): FileSource {
  const store = new FileStore(maxFileChars, chunkChars);

  return {
    async scan(rootDir: string, options: ScanOptions): Promise<ScannedProject> {
      return scanBeing(rootDir, { hardFileCharLimit: options.hardFileCharLimit });
    },
    async load(file: SourceFile): Promise<LoadedSource | null> {
      return store.load(file);
    },
    chunk(file: LoadedSource): SourceChunk[] {
      return store.chunk(file);
    },
  };
}

/** Результат обхода в терминах ядра: форма `Being` совпадает со `ScannedProject`. */
export function beingOf(scanned: ScannedProject): Being {
  return {
    rootDir: scanned.rootDir,
    files: scanned.files.map((file) => ({ ...file })),
    tree: scanned.tree,
    skipped: scanned.skipped.map((item) => ({ ...item })),
  };
}

/**
 * Читает все текстовые файлы один раз и отдаёт синхронный читатель.
 *
 * Читаются только небинарные: бинарный файл `FileStore` и прежде не читал,
 * и лишний вызов к внешнему источнику ради `null` не нужен. Нарезка
 * делегируется источнику — правила кусков принадлежат ему, а не ядру.
 */
export async function preloadReader(source: FileSource, being: Being): Promise<SyncFileReader> {
  const loaded = new Map<string, LoadedFile | null>();

  for (const file of being.files) {
    loaded.set(file.id, file.isBinary ? null : await source.load(file));
  }

  return {
    load(node: FileNode): LoadedFile | null {
      return loaded.get(node.id) ?? null;
    },
    chunk(file: LoadedFile): Chunk[] {
      return source.chunk(file);
    },
  };
}
