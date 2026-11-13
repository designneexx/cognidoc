import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config';
import { createIndexProvider } from './docs/index-provider';
import { createIndexCache } from './docs/load';
import { log } from './logger';
import { createServer } from './server';

/**
 * Точка входа stdio-сервера MCP.
 *
 * Один процесс на сессию клиента: транспорт читает stdin и пишет stdout, поэтому
 * всё, что не JSON-RPC, обязано идти в stderr — за это отвечает логгер.
 *
 * Подключение к PostgreSQL поднимается здесь, а не в обработчиках: пул общий на
 * процесс, и соединение на каждый вызов инструмента стоило бы рукопожатия на
 * каждый вопрос. Закрывается он при завершении — иначе клиент, убив процесс,
 * оставил бы висящие соединения на сервере базы.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const provider = createIndexProvider(config.projectDir);
  const getIndex = createIndexCache(provider.documents, config.cacheTtlMs);

  log.info(`корень проекта: ${config.projectDir}`);
  log.info('документация: PostgreSQL, активное поколение; поиск по смыслу с откатом на слова');

  const server = createServer(getIndex, config, provider.semantic);
  const transport = new StdioServerTransport();

  const shutdown = async (reason: string): Promise<void> => {
    log.info(`завершение: ${reason}`);
    try {
      await provider.close();
    } catch (error) {
      log.warn(`пул не закрыт: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  // Клиент закрывает stdin, когда сессия закончилась; сигналы приходят при
  // остановке процесса вручную. Оба пути должны освободить соединения.
  process.stdin.on('end', () => void shutdown('stdin закрыт'));
  process.on('SIGINT', () => void shutdown('SIGINT').then(() => process.exit(0)));
  process.on('SIGTERM', () => void shutdown('SIGTERM').then(() => process.exit(0)));

  await server.connect(transport);
  log.info('сервер подключён по stdio');
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
  log.error(`сервер не запустился: ${message}`);
  process.exit(1);
});
