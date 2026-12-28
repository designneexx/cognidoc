import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, realpathSync, unlinkSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { config } from './config.mjs';
import { createGateway } from './gateway.mjs';

// Локальная остановка только своего экземпляра. PID из файла после перезагрузки
// может указывать на посторонний процесс.
const dir = realpathSync(fileURLToPath(new URL('.', import.meta.url)));
const id = createHash('sha256').update(homedir()).update(dir.toLowerCase()).digest('hex');
const windows = process.platform === 'win32';
const pipe = windows ? '\\\\.\\pipe\\cognidoc-gateway-' + id : '.cognidoc-gateway.sock';

function request(command) {
  return new Promise((resolve, reject) => {
    const socket = connect(pipe);
    socket.setTimeout(5000, () => socket.destroy(Error('Шлюз не ответил на команду.')));
    socket.once('connect', () => socket.write(command));
    socket.once('data', (data) => resolve(data.toString()));
    socket.once('end', () => reject(Error('Шлюз не подтвердил выполнение команды.')));
    socket.once('error', (err) => {
      if (err.code === 'ENOENT') return resolve(null);
      if (!windows && err.code === 'ECONNREFUSED') {
        try {
          if (lstatSync(pipe).isSocket()) unlinkSync(pipe);
          return resolve(null);
        } catch {
          // Ничего не удаляем, если не можем определить тип файла.
        }
      }
      reject(Error('Не удалось связаться с фоновым шлюзом в этой папке.'));
    });
  });
}

async function serve(background) {
  const settings = config();
  if (background) {
    const running = await request('info');
    if (running) {
      if (running !== String(settings.port))
        throw Error('Шлюз уже запущен на другом порту. Сначала выполните npm run stop.');
      return;
    }
  }
  const server = createGateway(settings, console.log);
  try {
    server.listen(settings.port, '127.0.0.1');
    await once(server, 'listening');
    if (background) {
      const control = createServer((socket) => {
        socket.on('error', () => {});
        socket.setTimeout(5000, () => socket.destroy());
        socket.once('data', (data) => {
          if (data.toString() !== 'stop') return socket.end(String(settings.port));
          control.close();
          server.close(() => socket.end('stopped'));
          server.closeAllConnections();
        });
      });
      control.listen(pipe);
      await once(control, 'listening');
    }
  } catch (error) {
    server.close();
    throw error;
  }
  console.log('Шлюз Cognidoc слушает http://127.0.0.1:' + settings.port);
}

try {
  process.chdir(dir);
  if (process.argv.includes('--stop')) {
    const result = await request('stop');
    console.log(result === 'stopped' ? 'Шлюз остановлен.' : 'Фоновый шлюз не запущен.');
  } else {
    await serve(process.argv.includes('--background'));
    if (process.send) {
      process.send('ready');
      process.disconnect();
    }
  }
} catch (error) {
  if (process.connected) process.disconnect();
  console.error(
    error.code ? 'Шлюз не запущен. Проверьте GATEWAY_PORT. Код ' + error.code : error.message,
  );
  process.exitCode = 1;
}
