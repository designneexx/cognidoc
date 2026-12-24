import { config } from './config.mjs';
import { createGateway } from './gateway.mjs';

try {
  const settings = config();
  const server = createGateway(settings, console.log);
  server.once('error', (error) => {
    console.error('Шлюз не запущен. Проверьте GATEWAY_PORT. Код', error.code);
    process.exitCode = 1;
  });
  server.listen(settings.port, '127.0.0.1', () => {
    console.log('Шлюз Cognidoc слушает http://127.0.0.1:' + settings.port);
  });
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
