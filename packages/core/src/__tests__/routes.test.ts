import { describe, expect, it } from 'vitest';
import { routeSitesOfLine } from '../system/graph/routes';

/**
 * Маршруты ищутся по литералам, и проверяется ровно это: где адрес назван,
 * там он найден в нужной роли. Строка без адреса не даёт ничего — и это
 * не пробел, а верный ответ: большинство строк проекта маршрутов не называют.
 */

describe('маршруты в строке', () => {
  it('видит исходящий запрос', () => {
    const sites = routeSitesOfLine('web.ts', "const res = await fetch('/api/chat', {);", 12);

    expect(sites).toHaveLength(1);
    expect(sites[0]).toMatchObject({ kind: 'call', protocol: 'http', path: '/api/chat' });
  });

  it('видит обработчик и метод из имени приёмника', () => {
    const sites = routeSitesOfLine('server.ts', "app.post('/api/chat', async (req, res) => {", 88);

    expect(sites[0]).toMatchObject({
      kind: 'handler',
      method: 'POST',
      path: '/api/chat',
      relPath: 'server.ts',
    });
  });

  it('берёт метод из имени вызова', () => {
    const sites = routeSitesOfLine('api.ts', "axios.post('/api/plan', body)", 4);

    expect(sites[0]).toMatchObject({ kind: 'call', method: 'POST', path: '/api/plan' });
  });

  it('различает событие сокета и не приписывает ему метод', () => {
    const sites = routeSitesOfLine('ws.ts', "socket.on('chat:message', handler);", 3);

    expect(sites[0]).toMatchObject({
      kind: 'handler',
      protocol: 'websocket',
      path: 'chat:message',
    });
    expect(sites[0]?.method).toBeUndefined();
  });

  it('не считает адресом обычную строку', () => {
    expect(routeSitesOfLine('a.ts', "const title = 'Спросить Вики';", 1)).toEqual([]);
  });

  it('не берёт литерал, у которого нет приёмника из известных', () => {
    expect(routeSitesOfLine('a.ts', "log('/api/chat');", 1)).toEqual([]);
  });

  it('видит тип рядом с маршрутом: это второе основание для сопоставления', () => {
    const sites = routeSitesOfLine('web.ts', "fetch('/api/chat' as ChatRequest)", 9);

    expect(sites[0]?.payloadType).toBe('ChatRequest');
  });
});
