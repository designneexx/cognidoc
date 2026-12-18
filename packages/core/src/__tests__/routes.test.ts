import { describe, expect, it } from 'vitest';
import { routeSitesOfBlock } from '../system/graph/routes';

/**
 * Маршруты ищутся по литералам, и проверяется ровно это: где адрес назван,
 * там он найден в нужной роли. Строка без адреса не даёт ничего — и это
 * не пробел, а верный ответ: большинство строк проекта маршрутов не называют.
 */

describe('маршруты в строке', () => {
  it('видит исходящий запрос', () => {
    const sites = routeSitesOfBlock('web.ts', ["const res = await fetch('/api/chat', {);"], 0);

    expect(sites).toHaveLength(1);
    expect(sites[0]).toMatchObject({ kind: 'call', protocol: 'http', path: '/api/chat' });
  });

  it('видит обработчик и метод из имени приёмника', () => {
    const sites = routeSitesOfBlock(
      'server.ts',
      ["app.post('/api/chat', async (req, res) => {"],
      0,
    );

    expect(sites[0]).toMatchObject({
      kind: 'handler',
      method: 'POST',
      path: '/api/chat',
      relPath: 'server.ts',
    });
  });

  it('берёт метод из имени вызова', () => {
    const sites = routeSitesOfBlock('api.ts', ["axios.post('/api/plan', body)"], 0);

    expect(sites[0]).toMatchObject({ kind: 'call', method: 'POST', path: '/api/plan' });
  });

  it('различает событие сокета и не приписывает ему метод', () => {
    const sites = routeSitesOfBlock('ws.ts', ["socket.on('chat:message', handler);"], 0);

    expect(sites[0]).toMatchObject({
      kind: 'handler',
      protocol: 'websocket',
      path: 'chat:message',
    });
    expect(sites[0]?.method).toBeUndefined();
  });

  it('не считает адресом обычную строку', () => {
    expect(routeSitesOfBlock('a.ts', ["const title = 'Спросить Вики';"], 0)).toEqual([]);
  });

  it('не берёт литерал, у которого нет приёмника из известных', () => {
    expect(routeSitesOfBlock('a.ts', ["log('/api/chat');"], 0)).toEqual([]);
  });

  it('видит тип рядом с маршрутом: это второе основание для сопоставления', () => {
    const sites = routeSitesOfBlock('web.ts', ["fetch('/api/chat' as ChatRequest)"], 0);

    expect(sites[0]?.payloadType).toBe('ChatRequest');
  });
});
