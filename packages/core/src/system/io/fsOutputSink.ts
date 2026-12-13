import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  DocumentationReceipt,
  FailureDump,
  OutputSink,
  PublishedDocumentation,
  TraceEntry,
} from '@cognidoc/contracts';

/**
 * Файловое хранилище результатов: прежнее поведение core через порт.
 *
 * Документация → `philosophy-represenation/documentation.json`.
 * След прогона → `.cognidoc/run/<phase>.json`.
 * Сбои разбора → `.cognidoc/run/failures/<name>.txt`.
 *
 * Сбой записи документации — ошибка прогона. След и сбои — нет.
 */
export function createFsOutputSink(rootDir: string): OutputSink {
  const docDir = join(rootDir, 'philosophy-represenation');
  const runDir = join(rootDir, '.cognidoc', 'run');

  return {
    async writeDocumentation(documentation: PublishedDocumentation): Promise<DocumentationReceipt> {
      const path = join(docDir, 'documentation.json');
      const updated = existsSync(path);
      mkdirSync(dirname(path), { recursive: true });
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temporary, documentation.content, 'utf-8');
        renameSync(temporary, path);
      } finally {
        rmSync(temporary, { force: true });
      }
      return { location: path, updated };
    },

    async writeTrace(entry: TraceEntry): Promise<void> {
      try {
        const path = join(runDir, `${entry.phase}.json`);
        const payload = JSON.stringify(entry.payload, null, 2);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, payload, 'utf-8');
      } catch {
        // След прогона не критичен: не записался — обойдёмся без него.
      }
    },

    async writeFailure(dump: FailureDump): Promise<string | undefined> {
      try {
        const safe = dump.name.replace(/[^\w.-]+/g, '-');
        const path = join(runDir, 'failures', `${safe}.txt`);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, dump.text, 'utf-8');
        return path;
      } catch {
        return undefined;
      }
    },

    get traceLocation(): string {
      return runDir;
    },
  };
}

/**
 * Хранилище в памяти: для тестов и случаев, когда запись на диск не нужна.
 */
export function createInMemoryOutputSink(): OutputSink & {
  documentation?: PublishedDocumentation;
  trace: TraceEntry[];
  failures: FailureDump[];
} {
  const trace: TraceEntry[] = [];
  const failures: FailureDump[] = [];
  let documentation: PublishedDocumentation | undefined;

  return {
    get documentation() {
      return documentation;
    },
    trace,
    failures,

    async writeDocumentation(doc: PublishedDocumentation): Promise<DocumentationReceipt> {
      documentation = doc;
      return { location: 'memory:documentation', updated: false };
    },

    async writeTrace(entry: TraceEntry): Promise<void> {
      trace.push(entry);
    },

    async writeFailure(dump: FailureDump): Promise<string | undefined> {
      failures.push(dump);
      return `memory:failure-${failures.length - 1}`;
    },

    get traceLocation(): string {
      return 'memory:trace';
    },
  };
}
