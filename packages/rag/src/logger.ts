import winston from 'winston';

/** Один логгер на пакет: человекочитаемо в терминале, уровень — через LOG_LEVEL. */
export const log = winston.createLogger({
  level: process.env.LOG_LEVEL ?? 'info',
  format: winston.format.combine(
    winston.format.colorize(),
    winston.format.printf(({ level, message }) => `[вики] ${level} ${String(message)}`),
  ),
  transports: [new winston.transports.Console()],
});
