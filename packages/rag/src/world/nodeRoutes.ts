import { once } from 'node:events';
import { assertSameTarget, planTargetSchema, type PlanTarget } from '@cognidoc/apply';
import type { WorldMember } from '@cognidoc/contracts';
import type { Express, Response } from 'express';
import { z } from 'zod';
import { anomalyPaths } from '../anomalies/routes';
import { openStream } from '../chat/routes';
import type { DocIndex } from '../index-store';
import { reason, type WorldClient } from './client';

const research = '/api/node-research';
const stop = research + '/deep/stop';
const paths = [research, research + '/deep/plan', research + '/deep', stop];
const binding = z.object({ target: planTargetSchema, generation: z.string().min(1).optional() });
const stale = 'Публикация галактики изменилась. Обновите граф и выберите узел заново.';

/** На участнике перепроверяем назначение прямо перед входом в обычные обработчики узла. */
export function bindWorldNodeRequests(
  app: Express,
  target: PlanTarget | undefined,
  index: Pick<DocIndex, 'generation'>,
) {
  app.all([...paths, ...anomalyPaths], async (req, res, next) => {
    const header = req.get('X-Cognidoc-Node');
    if (header === undefined) {
      if (req.query.galaxyName !== undefined || req.query.projectName !== undefined)
        return void res.status(400).json({ error: 'Укажите адрес мирового сервиса.' });
      return next();
    }
    try {
      const requested = binding.parse(JSON.parse(decodeURIComponent(header)));
      assertSameTarget(target, requested.target);
      // Остановка относится к запущенному runId, даже если граф уже обновили.
      if (
        req.path !== stop &&
        (!requested.generation || requested.generation !== (await index.generation()))
      ) {
        return void res.status(409).json({ error: stale });
      }
    } catch {
      return void res
        .status(409)
        .json({ error: 'Участник не подтвердил целевую галактику исследования.' });
    }
    res.setHeader('X-Cognidoc-Node', header);
    next();
  });
}

async function relay(
  response: Response,
  upstream: globalThis.Response,
  stream: boolean,
  signal: AbortSignal,
  onData: () => void,
) {
  const type = upstream.headers.get('content-type');
  if (!stream || !upstream.ok) {
    if (!type?.startsWith('application/json'))
      throw new Error('Участник не вернул данные исследования.');
    response.status(upstream.status).json(await upstream.json());
    return;
  }
  if (!upstream.body || !type?.startsWith('text/event-stream'))
    throw new Error('Участник не открыл поток исследования.');
  openStream(response);
  // Передаём байты без перекодировки и накопления готовой статьи в мировом процессе.
  const reader = upstream.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      onData();
      if (!response.write(value)) await once(response, 'drain', { signal });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  response.end();
}

export function registerWorldNodeRoutes(
  app: Express,
  members: ReadonlyMap<string, WorldMember>,
  client: WorldClient,
) {
  for (const path of paths)
    app.post(path, async (req, res) => {
      const { generation, projectName } = req.query;
      const galaxyName = req.query.galaxyName ?? projectName;
      if (projectName !== undefined && projectName !== galaxyName)
        return void res.status(400).json({ error: 'Указаны разные галактики.' });
      const member = typeof galaxyName === 'string' ? members.get(galaxyName) : undefined;
      if (!member)
        return void res.status(404).json({ error: 'Неизвестная галактика исследования.' });
      if (
        !req.body ||
        typeof req.body !== 'object' ||
        (generation !== undefined && typeof generation !== 'string')
      ) {
        return void res.status(400).json({ error: 'Проверьте параметры исследования.' });
      }
      const controller = new AbortController();
      const signal = controller.signal;
      res.once('close', () => controller.abort());
      const control = path === stop;
      const stream = path === research || path === research + '/deep';
      try {
        // Остановка не ждёт освобождения очереди анализа и не зависит от доступности базы.
        const node = control
          ? { target: await client.health(member, signal, true), generation: undefined }
          : await client.info(member, signal);
        if (!control && generation !== undefined && generation !== node.generation) {
          return void res.status(409).json({ error: stale });
        }
        await client.request(
          member,
          path,
          signal,
          (response, signal, onData) => relay(res, response, stream, signal, onData),
          { body: req.body, control, node: { target: node.target, generation: node.generation } },
        );
      } catch (error) {
        if (signal.aborted) return;
        if (res.headersSent) res.end();
        else res.status(503).json({ error: reason(error) });
      }
    });
}
