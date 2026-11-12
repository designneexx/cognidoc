import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config';
import { createIndexProvider, startupArtifact } from './docs/index-provider';
import { createIndexCache } from './docs/load';
import { log } from './logger';
import { createServer } from './server';

/**
 * Точка входа stdio-сервера MCP.
 *
 * Один процесс на сессию клиента: транспорт читает stdin и пишет stdout, поэтому
 * всё, что не JSON-RPC, обязано идти в stderr — за это отвечает логгер.
 *
 * Индекс в PostgreSQL поднимается здесь, а не в обработчиках: пул и коллекция
 * поколений общие на процесс, и соединение на каждый вызов инструмента стоило
 * бы рукопожатия на каждый вопрос. Закрывается он при завершении — иначе
 * клиент, убив процесс, оставил бы висящие соединения на сервере базы.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const getIndex = createIndexCache(config.docPath, config.cacheTtlMs);
  const provider = createIndexProvider(config.projectDir);

  log.info(`документация: ${config.docPath}`);
  log.info(`корень проекта: ${config.projectDir}`);
  log.info(
    provider.semantic
      ? 'индекс PostgreSQL: настроен, поиск по смыслу с откатом на слова'
      : 'индекс PostgreSQL: не настроен, поиск по словам',
  );

  /**
   * Восстановление индекса при старте.
   *
   * Документация могла быть перегенерирована, пока сервер не работал. Без этого
   * шага поиск отвечал бы по прошлому поколению и не сказал бы об этом.
   * Синхронизация идёт в фоне: ждать её значит не ответить на рукопожатие.
   */
  void startupArtifact(config.projectDir)
    .then((artifact) => {
      if (artifact) provider.warmUp(artifact.pages, artifact.generatedAt);
    })
    .catch((error: unknown) => {
      log.warn(
        `артефакт для индексации не прочитан: ${error instanceof Error ? error.message : String(error)}`,
      );
    });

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
