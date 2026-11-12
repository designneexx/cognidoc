/**
 * Диагностика индекса — только в stderr.
 *
 * Это не стилистика. Тот же модуль импортирует MCP-сервер, у которого stdout
 * целиком занят протоколом JSON-RPC: одна строка лога, попавшая туда, ломает
 * кадр и клиент отключается без внятной причины. Логгер пакета rag пишет в
 * stdout, поэтому здесь свой, минимальный.
 */
export function warn(message: string): void {
  process.stderr.write(`[индекс] ${message}\n`);
}

export function info(message: string): void {
  process.stderr.write(`[индекс] ${message}\n`);
}
