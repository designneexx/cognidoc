import { createServer } from 'node:net';

export function isPortFree(port: number): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return Promise.resolve(false);
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

/** Ограничения createLocalLlm. Удалённый адрес модели знает только сам шлюз. */
export function gatewayOrigin(input: string): URL {
  const invalid = 'Укажите локальный HTTP-адрес шлюза без пути, логина и параметров.';
  let url;
  try {
    url = new URL(input);
  } catch {
    throw Error(invalid);
  }
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost'].includes(url.hostname) ||
    url.href !== url.origin + '/' ||
    url.port === '0'
  )
    throw Error(invalid);
  url.hostname = '127.0.0.1';
  return url;
}
