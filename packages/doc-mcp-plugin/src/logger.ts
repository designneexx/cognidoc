import { createLogger, format, transports } from 'winston';

/**
 * Логгер пишет только в stderr, и это не стилистическое предпочтение.
 *
 * stdout у stdio-сервера MCP целиком занят протоколом JSON-RPC. Любая строка,
 * попавшая туда помимо сообщения, ломает разбор кадра, и клиент отключается без
 * внятной причины. Поэтому все уровни уведены на stderr: диагностика видна в
 * логе сессии, а протокол остаётся чистым.
 */
export const log = createLogger({
  level: process.env.COGNIDOC_LOG_LEVEL ?? 'info',
  format: format.combine(
    format.timestamp({ format: 'HH:mm:ss' }),
    format.printf((info) => `${info.timestamp} ${info.level}: ${String(info.message)}`),
  ),
  transports: [
    new transports.Console({
      stderrLevels: ['error', 'warn', 'info', 'verbose', 'debug', 'silly'],
    }),
  ],
});
