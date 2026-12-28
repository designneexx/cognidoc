import { setTimeout as delay } from 'node:timers/promises';
import { createLogger, type Plugin, type ProxyOptions } from 'vite';

// Оба режима RAG регистрируют /api/health до открытия порта. Проверяем
// именно этот адрес, без чтения истории, запросов к модели и повторов POST.
async function waitForRag(target: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  const url = target.replace(/\/+$/, '') + '/api/health';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, {
        redirect: 'error',
        signal: AbortSignal.timeout(Math.max(1, Math.min(1000, deadline - Date.now()))),
      });
      const health = await response.json();
      if (response.ok && health?.status === 'ok') return true;
    } catch {
      // При параллельном запуске порт может ещё не слушать.
    }
    await delay(Math.min(250, Math.max(0, deadline - Date.now())));
  }
  return false;
}

export function ragProxy(target: string, timeoutMs = 10_000): Plugin {
  const origin = new URL(target).origin;
  const refused = new WeakSet<object>();
  let offline = false;

  return {
    name: 'cognidoc-rag',
    apply: 'serve',
    config({ logLevel, customLogger }) {
      const logger = createLogger(logLevel, { customLogger });
      const report = logger.error.bind(logger);
      // Vite добавляет свой обработчик после configure и печатает полный
      // URL с chatScope для каждого опроса. Остальные ошибки оставляем Vite.
      logger.error = (message, options) => {
        if (!options?.error || !refused.has(options.error)) report(message, options);
      };
      const proxy: ProxyOptions = {
        target,
        changeOrigin: true,
        configure(server) {
          server.on('error', (error, _req, res) => {
            if (!('code' in error) || error.code !== 'ECONNREFUSED') return;
            refused.add(error);
            if (!offline)
              logger.warn(`RAG недоступен на ${origin} (ECONNREFUSED). Проверьте запуск API.`);
            offline = true;
            if (!res.headersSent && !res.writableEnded) {
              res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ error: 'Нет подключения к RAG. Повторите запрос позже.' }));
            }
          });
          server.on('proxyRes', () => {
            if (offline) logger.info(`Соединение с RAG на ${origin} восстановлено.`);
            offline = false;
          });
        },
      };
      return { customLogger: logger, server: { proxy: { '/api': proxy, '/build': proxy } } };
    },
    async configureServer({ config }) {
      if (await waitForRag(target, timeoutMs)) return;
      offline = true;
      config.logger.warn(
        `RAG на ${origin} ещё не готов. Проверьте запуск API, COGNIDOC_RAG_PORT и переопределение VITE_RAG_URL. Интерфейс повторит подключение.`,
      );
    },
  };
}
