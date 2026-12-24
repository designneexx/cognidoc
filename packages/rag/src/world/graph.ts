import type { PlanTarget } from '@cognidoc/apply';
import type { WorldMember } from '@cognidoc/contracts';
import type { Express, Response } from 'express';
import pLimit from 'p-limit';
import type { RawDocumentation } from '../corpus/types';
import { reason, type WorldClient } from './client';
import { collectFacts, graphFacts, packageOf, type GraphFacts } from './graphFacts';

type Evidence = Omit<GraphFacts['evidence'][number], 'port'>;
type Edge = { from: string; to: string; evidence: Evidence[] };

function disconnected(res: Response) {
  const control = new AbortController();
  res.once('close', () => control.abort());
  return control.signal;
}

/** Один компактный снимок на активное поколение. Очередь не даёт двум
 * открытым вкладкам заново читать одни и те же файлы одновременно. */
export function registerMemberGraph(
  app: Express,
  target: PlanTarget,
  tags: string[],
  generation: () => Promise<string | undefined>,
  publication: () => Promise<{ doc: RawDocumentation; generation: string }>,
) {
  let cached: GraphFacts | undefined;
  const limit = pLimit(1);
  app.get('/api/world/member/graph', async (_req, res) => {
    const signal = disconnected(res);
    try {
      const facts = await limit(async () => {
        signal.throwIfAborted();
        if (cached && (await generation()) === cached.generation) return cached;
        const { doc, generation: current } = await publication();
        const data = await collectFacts(doc, signal);
        signal.throwIfAborted();
        cached = { target, tags, generation: current, ...data };
        return cached;
      });
      if (!signal.aborted) res.json(facts);
    } catch {
      if (!signal.aborted) res.status(503).json({ error: 'Снимок графа участника недоступен' });
    }
  });
}

/** Не угадываем соседа по basename, содержимому README или похожему имени.
 * Неоднозначная регистрация пакета или обработчика не образует ребро. */
export function edgesOf(rows: GraphFacts[]): Edge[] {
  const owners = new Map<string, string | null>();
  function claim(key: string, galaxy: string) {
    const current = owners.get(key);
    owners.set(key, current === undefined || current === galaxy ? galaxy : null);
  }
  for (const { target, packages, handlers } of rows) {
    for (const key of [target.galaxyName, ...packages]) claim(key, target.galaxyName);
    for (const site of handlers) {
      claim(site.reference, target.galaxyName);
      if (site.port) claim(site.port + ' ' + site.reference, target.galaxyName);
    }
  }
  const edges: Edge[] = [];
  for (const row of rows) {
    const from = row.target.galaxyName;
    const outgoing = new Map<string, Edge>();
    for (const { port, ...item } of row.evidence) {
      const key =
        item.kind === 'http'
          ? (port ? port + ' ' : '') + item.reference
          : packageOf(item.reference);
      const to = owners.get(key);
      if (!to || from === to) continue;
      const edge = outgoing.get(to) ?? { from, to, evidence: [] };
      const same = edge.evidence.filter(
        (other) => other.kind === item.kind && other.typeOnly === item.typeOnly,
      );
      if (
        same.length >= 4 ||
        same.some(
          (other) =>
            other.path === item.path &&
            other.reference === item.reference &&
            other.line === item.line,
        )
      )
        continue;
      edge.evidence.push(item);
      outgoing.set(to, edge);
    }
    for (const edge of outgoing.values()) {
      // Вызов ведёт к телу функции, импорт — к строке модуля, затем манифест.
      edge.evidence.sort((a, b) => a.kind.localeCompare(b.kind));
      edges.push(edge);
    }
  }
  return edges;
}

export function memberGraphs(client: WorldClient, members: WorldMember[], signal: AbortSignal) {
  return Promise.allSettled(
    members.map((member) =>
      client.request(member, '/api/world/member/graph', signal, async (response) => {
        const data = graphFacts.parse(await response.json());
        client.verify(member, data.target);
        return data;
      }),
    ),
  );
}

export function registerWorldGraph(
  app: Express,
  universe: string,
  members: WorldMember[],
  client: WorldClient,
) {
  app.get('/api/world/graph', async (_req, res) => {
    const signal = disconnected(res);
    const responses = await memberGraphs(client, members, signal);
    if (signal.aborted) return;
    const rows: GraphFacts[] = [];
    const failures: { galaxyName: string; error: string }[] = [];
    const galaxies = responses.map((response, i) => {
      const { galaxyName, tags } = members[i]!;
      if (response.status === 'rejected') {
        const error = reason(response.reason);
        failures.push({ galaxyName, error });
        return { galaxyName, tags: tags ?? [], error };
      }
      const data = response.value;
      rows.push(data);
      const {
        galaxy,
        purpose,
        generation,
        generatedAt,
        files,
        nodes,
        ownLines,
        estimated,
        hasGraph,
      } = data;
      return {
        galaxyName,
        tags: tags ?? data.tags,
        galaxy,
        purpose,
        generation,
        generatedAt,
        files,
        nodes,
        ownLines,
        estimated,
        hasGraph,
      };
    });
    res.json({ universe, galaxies, edges: edgesOf(rows), partial: failures.length > 0, failures });
  });
}
