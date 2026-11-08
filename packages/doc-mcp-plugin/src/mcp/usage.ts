import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'pathe';
import { log } from '../logger';

/**
 * Журнал обращений к документации.
 *
 * Две записи об одном и том же, и обе нужны по разным причинам.
 *
 * В stderr — чтобы видеть вызов вживую, в логе сессии. Но stderr MCP-сервера
 * почти никто не смотрит: Claude Code его не показывает, и вопрос «а плагин
 * вообще работает?» остаётся без ответа. Поэтому вторая запись — файл
 * `.cognidoc/mcp-usage.jsonl` в корне проекта: одна строка JSON на вызов,
 * который можно открыть, посчитать и сравнить с ручным поиском.
 *
 * Смысл журнала не в отладке, а в измерении. Инструмент заведён, чтобы
 * экономить токены, и пока не видно, вызывают ли его, инструмента как будто
 * нет. По файлу видно и частоту, и что именно находилось.
 */

export type UsageRecord = {
  /** Время в ISO: по нему видно, попадает ли вызов в рабочую сессию. */
  at: string;
  tool: string;
  /** Чем спрашивали: запрос, путь или имя. Для сравнения с тем, что нашлось. */
  query?: string;
  /** Сколько символов отдано модели: прямая мера стоимости ответа. */
  chars: number;
  /** Сколько заняло: видно, не тормозит ли навигация. */
  ms: number;
  /** Категории, к которым отнесён материал. Это и есть ответ «где смотрели». */
  categories?: string[];
  /** Сколько сущностей нашлось. */
  nodes?: number;
  ok: boolean;
  /** Причина отказа, если вызов не удался. */
  error?: string;
};

const FILE = join('.cognidoc', 'mcp-usage.jsonl');

function filePath(projectDir: string): string {
  return join(projectDir, FILE);
}

/** Дописывает запись в файл. Провал записи не должен ломать вызов инструмента. */
function writeFile(projectDir: string, record: UsageRecord): void {
  try {
    const path = filePath(projectDir);
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${JSON.stringify(record)}\n`, 'utf-8');
  } catch {
    // Журнал — не критичный путь: если диск недоступен, инструмент всё равно
    // должен ответить. Молчание здесь дешевле падения навигации.
  }
}

function describeCategories(record: UsageRecord): string {
  if (!record.categories || record.categories.length === 0) return '';

  const shown = record.categories.slice(0, 3).join(', ');
  const more = record.categories.length > 3 ? ` и ещё ${record.categories.length - 3}` : '';

  return ` · категории: ${shown}${more}`;
}

export type UsageLog = {
  record(entry: Omit<UsageRecord, 'at'>): void;
};

export function createUsageLog(projectDir: string): UsageLog {
  let calls = 0;

  return {
    record(entry: Omit<UsageRecord, 'at'>): void {
      calls++;
      const record: UsageRecord = { at: new Date().toISOString(), ...entry };

      writeFile(projectDir, record);

      const parts = [
        `#${calls}`,
        entry.tool,
        entry.query ? `«${entry.query.slice(0, 60)}»` : '',
        `${entry.chars} симв`,
        `${entry.ms} мс`,
        entry.nodes !== undefined ? `сущностей ${entry.nodes}` : '',
      ].filter(Boolean);

      const line = `${parts.join(' · ')}${describeCategories(record)}`;

      if (entry.ok) log.info(line);
      else log.warn(`${line} · ошибка: ${entry.error ?? 'без причины'}`);
    },
  };
}
