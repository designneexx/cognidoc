import type { AnomalyTurn, RagSettings, WorldMember } from '@cognidoc/contracts';
import type { Express } from 'express';
import { z } from 'zod';
import { withChatMetrics } from '../chat/metrics';
import { openStream } from '../chat/routes';
import { loadRagConfig } from '../config';
import type { DocIndex } from '../index-store';
import { createLlm } from '../llm';
import type { WorldClient } from '../world/client';
import type { GraphSnapshot, Topic } from './catalog';
import { discover } from './discover';
import { anomalyHistory, anomalySnapshot, type AnomalyHistory } from './history';
import { StaleSignal } from './sources';

const path = '/api/anomalies/chat';
export const memberDiscovery = '/api/anomalies/discover';
const question = z.string().trim().min(1).max(2000);
const name = z.string().min(1).max(256).optional();
const version = z.number().int().safe().nonnegative();
const request = z.object({ question, revision: version, galaxyName: name }).strict();
const conflict = 'История уже изменилась. Обновите чат перед повторной отправкой.';
const unavailable = 'Не удалось загрузить или сохранить историю аномалий.';
type Job = {
  question: string;
  galaxyName?: string;
  turns: AnomalyTurn[];
  signal: AbortSignal;
  stage: (note: string) => void;
};

function register(
  app: Express,
  history: AnomalyHistory,
  run: (job: Job) => Promise<AnomalyTurn>,
  members?: ReadonlyMap<string, WorldMember>,
) {
  const valid = (area?: string) => area === undefined || !!members?.has(area);
  app.get(path, async (req, res) => {
    const area = name.safeParse(req.query.galaxyName);
    if (!area.success || !valid(area.data))
      return void res.status(400).json({ error: 'Проверьте галактику.' });
    try {
      res.set('Cache-Control', 'no-store').json(await history.load(area.data));
    } catch {
      res.status(503).json({ error: unavailable });
    }
  });
  app.delete(path, async (req, res) => {
    const area = name.safeParse(req.query.galaxyName);
    const revision = z
      .string()
      .regex(/^\d+$/)
      .transform(Number)
      .pipe(version)
      .safeParse(req.query.revision);
    if (!area.success || !valid(area.data) || !revision.success)
      return void res.status(400).json({ error: 'Проверьте галактику и версию истории.' });
    try {
      const saved = await history.save(area.data, revision.data, []);
      if (!saved) return void res.status(409).json({ error: conflict });
      res.json(saved);
    } catch {
      res.status(503).json({ error: unavailable });
    }
  });
  app.post(path, async (req, res) => {
    const parsed = request.safeParse(req.body);
    if (!parsed.success || !valid(parsed.data.galaxyName))
      return void res.status(400).json({ error: 'Проверьте вопрос, область и версию чата.' });
    const { galaxyName, revision, question } = parsed.data;
    const controller = new AbortController();
    const { signal } = controller;
    res.once('close', () => controller.abort());
    const send = (event: object) => {
      if (!signal.aborted && !res.writableEnded)
        res.write('data: ' + JSON.stringify(event) + '\n\n');
    };
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    try {
      const current = await history.load(galaxyName);
      if (current.revision !== revision) return void res.status(409).json({ error: conflict });
      signal.throwIfAborted();
      openStream(res);
      heartbeat = setInterval(() => {
        if (!signal.aborted) res.write(': keep-alive\n\n');
      }, 15000);
      const turn = await run({
        question,
        galaxyName,
        turns: current.turns,
        signal,
        stage: (note) => send({ type: 'stage', note }),
      });
      signal.throwIfAborted();
      const saved = await history.save(galaxyName, revision, [...current.turns, turn]);
      if (!saved) send({ type: 'error', code: 'conflict', message: conflict });
      else send({ type: 'done', ...saved });
    } catch (error) {
      if (signal.aborted) return;
      if (!res.headersSent) return void res.status(503).json({ error: unavailable });
      send({
        type: 'error',
        message:
          error instanceof StaleSignal
            ? error.message
            : 'Не удалось завершить поиск или сохранить отчёт. Проверьте публикацию и подключение RAG.',
      });
    } finally {
      clearInterval(heartbeat);
      if (!res.writableEnded && !signal.aborted) res.end();
    }
  });
}

function topicFor(job: Job, historyTurns: number, galaxyName?: string): Topic {
  const turns = historyTurns > 0 ? job.turns.slice(-Math.min(3, historyTurns)) : [];
  const recent = turns.map((t) => ({
    question: t.question.slice(0, 450),
    results: t.results.filter((r) => r.galaxyName === galaxyName),
  }));
  const previous = recent
    .map((t) =>
      [
        t.question,
        ...t.results.flatMap((r) => r.signals.map((s) => s.observation.slice(0, 240))),
      ].join('\n'),
    )
    .join('\n');
  const paths = recent.at(-1)?.results.flatMap((r) => r.paths) ?? [];
  return { question: job.question, previous, paths };
}

function notice(summary: string, galaxyName?: string) {
  return {
    projectId: '',
    generatedAt: '',
    ...(galaxyName && { galaxyName }),
    summary,
    signals: [],
    paths: [],
    partial: true,
  };
}

export function registerLocalSearch(
  app: Express,
  index: Pick<DocIndex, 'config' | 'searcher' | 'pool'>,
  root: string,
  scope: string,
  settings: RagSettings,
  current: () => Promise<GraphSnapshot | undefined>,
  galaxyName?: string,
) {
  const run = async (topic: Topic, signal: AbortSignal, stage: Job['stage']) =>
    withChatMetrics(async (metrics) => {
      const config = loadRagConfig(settings);
      const doc = await current();
      signal.throwIfAborted();
      const result = !doc
        ? notice(
            'Нужна публикация с графом узлов. Включите core.nodeGraph.enabled и выполните генерацию fast.',
          )
        : !settings.provider && !settings.customLlm
          ? notice('Настройте модель RAG в cognidoc.config.mts для поиска по вопросу.')
          : await discover({
              root,
              doc,
              index,
              config,
              llm: createLlm(config, settings.provider, settings.customLlm),
              metrics,
              topic,
              signal,
              stage,
            });
      if (doc && (await current())?.snapshot !== doc.snapshot) throw new StaleSignal();
      return {
        question: topic.question,
        createdAt: new Date().toISOString(),
        results: [result],
        elapsedMs: metrics.elapsedMs(),
        tokenCeiling: metrics.tokenCeiling(),
        calls: metrics.calls(),
      };
    });
  register(app, anomalyHistory(index.pool, scope), (job) =>
    run(topicFor(job, loadRagConfig(settings).historyTurns), job.signal, job.stage),
  );
  if (!galaxyName) return;
  // Вход только через проверенную привязку центра к текущей публикации участника.
  app.post(memberDiscovery, async (req, res) => {
    if (!res.get('X-Cognidoc-Node')) return void res.sendStatus(409);
    const topic = z
      .object({
        question,
        previous: z.string().max(4500),
        paths: z.array(z.string().max(1024)).max(10),
        indexed: z.array(z.string().max(1024)).max(32).optional(),
      })
      .strict()
      .safeParse(req.body);
    if (!topic.success) return void res.sendStatus(400);
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      const result = await run(topic.data, controller.signal, () => {});
      if (!controller.signal.aborted) res.json(result);
    } catch (error) {
      if (!controller.signal.aborted)
        res
          .status(error instanceof StaleSignal ? 409 : 503)
          .json({ error: 'Не удалось проверить снимок галактики.' });
    }
  });
}

export function registerWorldSearch(
  app: Express,
  history: AnomalyHistory,
  members: ReadonlyMap<string, WorldMember>,
  client: WorldClient,
  historyTurns: number,
) {
  register(
    app,
    history,
    async (job) => {
      const start = Date.now();
      const { question, galaxyName, signal, stage } = job;
      let selected = [...members.keys()].filter((n) => !galaxyName || n === galaxyName);
      const missed = new Map<string, string>();
      const indexed = new Map<
        string,
        { generation: string; rootId: string; projectId: string; paths: string[] }
      >();
      if (selected.length > 1) {
        const mentioned = selected.filter((n) =>
          question
            .toLowerCase()
            .split(/[^\p{L}\p{N}_.-]+/u)
            .includes(n.toLowerCase()),
        );
        if (mentioned.length) selected = mentioned;
        else {
          stage('Сравниваю результаты поиска в галактиках');
          const { result, rows } = await client.search([...members.values()], question, signal);
          for (const { target, generation, fragments } of rows) {
            indexed.set(target.galaxyName, {
              generation,
              rootId: target.rootId,
              projectId: target.projectId,
              paths: [...new Set(fragments.map((f) => f.relPath || f.path))].filter(
                (p) => p.length <= 1024,
              ),
            });
          }
          for (const item of result.failures)
            missed.set(item.galaxyName, 'Индекс галактики недоступен.');
          const previous =
            historyTurns > 0
              ? job.turns
                  .at(-1)
                  ?.results.filter((r) => r.signals.length)
                  .map((r) => r.galaxyName!)
              : [];
          const ranked = [
            ...new Set([...result.hits.map((h) => h.galaxyName), ...(previous ?? [])]),
          ].filter((n) => members.has(n) && !missed.has(n));
          selected = ranked.length ? ranked : selected.filter((n) => !missed.has(n));
        }
      }
      const chosen = selected.slice(0, 3);
      for (const n of members.keys()) {
        if (!galaxyName && !chosen.includes(n) && !missed.has(n))
          missed.set(
            n,
            'Галактика не вошла в выборку. Для отдельной проверки выберите её в фильтре.',
          );
      }
      const turns = await Promise.all(
        chosen.map(async (n) => {
          const member = members.get(n)!;
          stage('Проверяю исходники галактики ' + n);
          try {
            const { target, generation } = await client.info(member, signal);
            const topic = topicFor(job, historyTurns, n);
            const prior = indexed.get(n);
            if (
              prior &&
              prior.generation === generation &&
              prior.rootId === target.rootId &&
              prior.projectId === target.projectId
            )
              topic.indexed = prior.paths;
            return await client.request(
              member,
              memberDiscovery,
              signal,
              async (response) => {
                if (!response.ok) throw new StaleSignal();
                const turn = anomalySnapshot.shape.turns.element.parse(await response.json());
                const item = turn.results[0];
                if (
                  turn.question !== question ||
                  turn.results.length !== 1 ||
                  !item ||
                  item.signals.some(
                    (s) =>
                      s.kind !== 'manual' || s.evidence.some((e) => e.projectId !== item.projectId),
                  )
                )
                  throw Error('Несовпадение области');
                return { ...turn, results: [{ ...item, galaxyName: n }] };
              },
              { node: { target, generation }, body: topic },
            );
          } catch (error) {
            signal.throwIfAborted();
            missed.set(
              n,
              error instanceof StaleSignal
                ? error.message
                : 'Не удалось получить результат. Проверьте доступность и версию RAG галактики.',
            );
          }
        }),
      );
      const results = [
        ...turns.flatMap((t) => t?.results ?? []),
        ...[...missed].map(([n, msg]) => notice(msg, n)),
      ];
      return {
        question,
        createdAt: new Date().toISOString(),
        results,
        elapsedMs: Date.now() - start,
        calls: turns.reduce((s, t) => s + (t?.calls ?? 0), 0),
        tokenCeiling: turns.reduce((s, t) => s + (t?.tokenCeiling ?? 0), 0),
      };
    },
    members,
  );
}
