import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config';
import { createIndexCache } from './docs/load';
import { log } from './logger';
import { createServer } from './server';

/**
 * Точка входа stdio-сервера MCP.
 *
 * Один процесс на сессию клиента: транспорт читает stdin и пишет stdout, поэтому
 * всё, что не JSON-RPC, обязано идти в stderr — за это отвечает логгер.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const getIndex = createIndexCache(config.docPath, config.cacheTtlMs);

  log.info(`документация: ${config.docPath}`);
  log.info(`корень проекта: ${config.projectDir}`);

  const server = createServer(getIndex, config);
  const transport = new StdioServerTransport();

  await server.connect(transport);
  log.info('сервер подключён по stdio');
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
  log.error(`сервер не запустился: ${message}`);
  process.exit(1);
});
