import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { log } from '../logger';
import type { UsageLog } from './usage';

/**
 * Результат инструмента в формате MCP.
 *
 * Модель читает `content[].text`, поэтому в текст кладётся готовый markdown, а
 * не JSON: сериализовать структуру ради структуры значит платить за кавычки и
 * ключи, ничего не выигрывая. `structuredContent` не заполняется — потребитель
 * здесь один и он текстовый.
 */
export function ok(text: string): CallToolResult {
  return { content: [{ type: 'text', text }] };
}

/**
 * Ошибка доезжает до модели как текст, а не как падение процесса.
 *
 * Сервер живёт всю сессию: исключение, вылетевшее наружу, отключило бы его до
 * перезапуска. Пусть лучше один инструмент ответит «документации нет», чем все
 * перестанут работать.
 */
export function fail(error: unknown): CallToolResult {
  const message = error instanceof Error ? error.message : String(error);

  return { content: [{ type: 'text', text: `Ошибка: ${message}` }], isError: true };
}

/**
 * Что инструмент знает о собственном результате сверх текста.
 *
 * Нужно только журналу: по этим полям видно, что именно нашлось, а не только
 * сколько символов отдано. Инструмент, которому сообщать нечего, возвращает
 * строку, как раньше.
 */
export type ToolMeta = {
  /** Чем спрашивали: запрос, путь или имя. */
  query?: string;
  /** Категории, к которым отнесён материал. */
  categories?: string[];
  /** Сколько сущностей нашлось. */
  nodes?: number;
};

export type ToolOutput = { text: string; meta?: ToolMeta };

export type GuardOptions = {
  tool: string;
  usage?: UsageLog;
};

function normalise(value: string | ToolOutput): ToolOutput {
  return typeof value === 'string' ? { text: value } : value;
}

/**
 * Обёртка, снимающая try/catch с каждого обработчика и ведущая журнал.
 *
 * Журнал стоит здесь, а не в каждом инструменте: обёртка — единственное место,
 * через которое проходят все вызовы, и логирование в семи местах разъехалось бы
 * на первом же новом инструменте. Здесь же считается время и объём ответа —
 * ровно то, по чему судят, есть ли от навигации смысл.
 */
export function guard<T>(
  run: (args: T) => string | ToolOutput | Promise<string | ToolOutput>,
  options?: GuardOptions,
) {
  return async (args: T): Promise<CallToolResult> => {
    const startedAt = Date.now();

    try {
      const raw = await run(args);
      const output = normalise(raw);

      options?.usage?.record({
        tool: options.tool,
        chars: output.text.length,
        ms: Date.now() - startedAt,
        ok: true,
        ...(output.meta?.query !== undefined ? { query: output.meta.query } : {}),
        ...(output.meta?.categories !== undefined ? { categories: output.meta.categories } : {}),
        ...(output.meta?.nodes !== undefined ? { nodes: output.meta.nodes } : {}),
      });

      return ok(output.text);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn(`инструмент ${options?.tool ?? ''} не отработал: ${message}`);

      options?.usage?.record({
        tool: options?.tool ?? 'unknown',
        chars: 0,
        ms: Date.now() - startedAt,
        ok: false,
        error: message,
      });

      return fail(error);
    }
  };
}
