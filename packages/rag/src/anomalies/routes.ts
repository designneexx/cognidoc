import { createHash } from 'node:crypto';
import type { AnomalyReport, RagSettings, WorldMember } from '@cognidoc/contracts';
import type { Express, Response } from 'express';
import { loadRagConfig } from '../config';
import { parseDocumentation } from '../corpus/load';
import type { DocIndex } from '../index-store';
import { createLlm } from '../llm';
import type { WorldClient } from '../world/client';
import { memberDiscovery, registerLocalSearch } from './chat';
import { investigate, requestSchema } from './investigate';
import { manualSignal, StaleSignal } from './sources';

const path = '/api/anomalies';
const start = path + '/investigate';
export const anomalyPaths = [path, start, memberDiscovery];

function disconnect(res: Response) {
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  return controller.signal;
}

type Store = Pick<
  DocIndex,
  'pool' | 'documentation' | 'documentationRevision' | 'config' | 'searcher'
>;
function snapshots(index: Store) {
  async function load() {
    const stored = await index.documentation();
    if (!stored) return;
    const { nodeGraph, generation, generatedAt } = parseDocumentation(stored.content);
    if (!nodeGraph || generation?.dryRun || !generatedAt) return;
    const snapshot = createHash('sha256')
      .update(stored.generation)
      .update(stored.content)
      .digest('hex');
    return {
      snapshot,
      generation: stored.generation,
      graph: nodeGraph,
      hashes: generation?.fileFingerprints ?? {},
      generatedAt,
    };
  }
  let cache: { revision: string; value: Awaited<ReturnType<typeof load>> } | undefined;
  return async () => {
    const revision = await index.documentationRevision?.();
    if (revision && revision === cache?.revision) return cache.value;
    const value = await load();
    if (revision) cache = { revision, value };
    return value;
  };
}

export function registerAnomalies(
  app: Express,
  index: Store,
  root: string,
  scope: string,
  settings: RagSettings,
  galaxyName?: string,
) {
  const current = snapshots(index);
  registerLocalSearch(app, index, root, scope, settings, current, galaxyName);
  app.get(path, async (req, res) => {
    if (req.query.galaxyName !== undefined && req.query.galaxyName !== galaxyName)
      return void res.status(400).json({ error: 'Неизвестная галактика.' });
    try {
      const doc = await current();
      const nodeId = req.query.nodeId;
      const node = doc && typeof nodeId === 'string' && manualSignal(doc.graph, nodeId);
      if (nodeId !== undefined && !node)
        return void res
          .status(409)
          .json({ error: 'Нет локального узла для проверки. Обновите граф.' });
      const signals = node ? [node] : (doc?.graph.anomalies ?? []);
      const rows =
        doc && signals.length
          ? (
              await index.pool.query<{ report: AnomalyReport }>(
                `SELECT DISTINCT ON (signal_id) report FROM cognidoc_anomaly_reports
         WHERE scope = $1 AND snapshot = $2 AND signal_id = ANY($3::text[]) ORDER BY signal_id, seq DESC`,
                [scope, doc.snapshot, signals.map((s) => s.id)],
              )
            ).rows
          : [];
      res.json({
        projectId: doc?.graph.projectId ?? '',
        generatedAt: doc?.generatedAt ?? '',
        collected: !!node || Array.isArray(doc?.graph.anomalies),
        signals,
        reports: rows.map((row) => row.report),
      });
    } catch {
      res.status(503).json({ error: 'Не удалось прочитать публикацию и расследования.' });
    }
  });

  app.post(start, async (req, res) => {
    const parsed = requestSchema.safeParse(req.body);
    if (!parsed.success || (parsed.data.galaxyName && parsed.data.galaxyName !== galaxyName))
      return void res
        .status(400)
        .json({ error: 'Проверьте галактику, версию графа и параметры проверки.' });
    const signal = disconnect(res);
    try {
      const request = parsed.data;
      const doc = await current();
      const manual = request.id.startsWith('node:');
      if (manual && !request.question)
        return void res.status(400).json({ error: 'Укажите гипотезу о поведении узла.' });
      const candidate =
        manual && doc
          ? manualSignal(doc.graph, request.id.slice(5))
          : doc?.graph.anomalies?.find((s) => s.id === request.id);
      if (!doc || !candidate || doc.generatedAt !== request.generatedAt) throw new StaleSignal();
      const config = loadRagConfig(settings);
      const llm =
        settings.provider || settings.customLlm
          ? createLlm(config, settings.provider, settings.customLlm)
          : undefined;
      const report = await investigate({
        root,
        graph: doc.graph,
        hashes: doc.hashes,
        candidate,
        request,
        signal,
        config,
        llm,
      });
      if ((await current())?.snapshot !== doc.snapshot) throw new StaleSignal();
      signal.throwIfAborted();
      await index.pool.query(
        'INSERT INTO cognidoc_anomaly_reports (scope,snapshot,signal_id,report) VALUES ($1,$2,$3,$4::jsonb)',
        [scope, doc.snapshot, candidate.id, JSON.stringify(report)],
      );
      if (!signal.aborted) res.json(report);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof StaleSignal) return void res.status(409).json({ error: error.message });
      res
        .status(503)
        .json({ error: 'Не удалось завершить расследование или сохранить результат.' });
    }
  });
}

/** Центр не читает файлы участника. На обеих сторонах сверяется привязка к корню и поколению. */
export function registerWorldAnomalies(
  app: Express,
  members: ReadonlyMap<string, WorldMember>,
  client: WorldClient,
) {
  for (const endpoint of [path, start]) {
    const method = endpoint === path ? 'get' : 'post';
    app[method](endpoint, async (req, res) => {
      const name = method === 'get' ? req.query.galaxyName : req.body?.galaxyName;
      const member = typeof name === 'string' ? members.get(name) : undefined;
      if (!member) return void res.status(404).json({ error: 'Укажите известную галактику.' });
      const signal = disconnect(res);
      try {
        const { target, generation } = await client.info(member, signal);
        const query =
          method === 'get' && typeof req.query.nodeId === 'string'
            ? '?nodeId=' + encodeURIComponent(req.query.nodeId)
            : '';
        await client.request(
          member,
          endpoint + query,
          signal,
          async (response) => {
            const payload: unknown = await response.json();
            if (!signal.aborted) res.status(response.status).json(payload);
          },
          { node: { target, generation }, ...(method === 'post' && { body: req.body }) },
        );
      } catch {
        if (!signal.aborted)
          res.status(503).json({ error: 'Не удалось получить результат от выбранной галактики.' });
      }
    });
  }
}
