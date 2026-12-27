import { assertSameTarget } from '@cognidoc/apply';
import type { RagSettings, WorldMember } from '@cognidoc/contracts';
import type { z } from 'zod';
import type { Emit } from '../chat/events';
import { withChatMetrics } from '../chat/metrics';
import { verifiedAnswer } from '../chat/verifiedAnswer';
import type { RagConfig } from '../config';
import type { SourceCheck } from '../research/freshness';
import type { AskRequest } from '../schemas/routing';
import type { WorldClient } from './client';
import { chatEvidence, type WorldHit, type WorldResult } from './search';
import { sourceResponse } from './sourceChecks';
import { answer } from './stream';

type Row = Awaited<ReturnType<WorldClient['search']>>['rows'][number];
type File = z.infer<typeof sourceResponse>['files'][number];
type Material = {
  result: WorldResult;
  sourceChecks: SourceCheck[];
  recheck: () => Promise<boolean>;
  refresh: () => Promise<Material>;
};
const pathOf = (hit: WorldHit) => hit.relPath || hit.path;

/** Получаем текст только для устаревших участков. При сверке во второй раз достаточно отпечатков. */
async function readSources(
  client: WorldClient,
  member: WorldMember,
  row: Row,
  paths: string[],
  query: string,
  signal: AbortSignal,
  previous?: File[],
): Promise<File[]> {
  const compare = previous && Object.fromEntries(previous.map((f) => [f.path, f.fingerprint]));
  return client.request(
    member,
    '/api/world/sources',
    signal,
    async (response) => {
      const result = sourceResponse.parse(await response.json());
      assertSameTarget(row.target, result.target);
      if (
        result.generation !== row.generation ||
        paths.some((path) => !result.files.some((file) => file.path === path))
      )
        throw new Error('Изменилась публикация участника');
      return result.files;
    },
    {
      body: {
        paths,
        query,
        ticket: row.sourceTicket,
        target: row.target,
        generation: row.generation,
        compare,
      },
    },
  );
}

function checkedHit(template: WorldHit, file: File): WorldHit {
  if (
    file.status === 'unknown' &&
    !file.publishedAt &&
    file.path === pathOf(template) &&
    !file.changedDuring
  )
    return {
      ...template,
      text:
        'Публикация без даты и отпечатка, сверяй с исходником.\n' +
        template.text +
        '\nИсходник:\n' +
        file.excerpt,
    };
  return {
    path: file.path,
    kind: 'page',
    title: 'Текущий исходник · строки с номерами',
    text: file.excerpt ?? '',
    score: template.score,
    localScore: template.localScore,
    projectId: template.projectId,
    galaxyName: template.galaxyName,
    generation: template.generation,
  };
}

export async function worldChat(
  client: WorldClient,
  members: WorldMember[],
  request: AskRequest,
  settings: RagSettings,
  config: RagConfig,
  signal: AbortSignal,
  emit: Emit,
) {
  return withChatMetrics(async (metrics) => {
    const changed = new Set<string>();
    const key = (galaxy: string, path: string) => JSON.stringify([galaxy, path]);
    const { rows, result: originalResult } = await client.search(
      members,
      request.question,
      signal,
      true,
    );
    const selected = chatEvidence(originalResult.hits, config.maxPages);
    async function prepare(): Promise<Material> {
      const result = { ...originalResult, failures: [...originalResult.failures] };
      const checks: SourceCheck[] = [];
      const rechecks: (() => Promise<boolean>)[] = [];
      const replacements = new Map<WorldHit, WorldHit[]>();
      await Promise.all(
        rows.map(async (row) => {
          const name = row.target.galaxyName;
          const member = members.find((m) => m.galaxyName === name)!;
          const hits = selected.filter((h) => h.galaxyName === name && h.kind === 'page');
          const paths = [...new Set(hits.map(pathOf))];
          if (!paths.length) return;
          if (!row.sourceTicket) {
            for (const path of paths)
              checks.push({
                path,
                galaxyName: name,
                status: 'unknown',
                publishedAt: row.publishedAt,
              });
            return;
          }
          let files: File[];
          try {
            files = await readSources(client, member, row, paths, request.question, signal);
          } catch {
            signal.throwIfAborted();
            result.partial = true;
            result.failures.push({
              galaxyName: name,
              error: 'Не удалось сверить актуальность источников.',
            });
            for (const hit of hits) replacements.set(hit, []);
            for (const path of paths)
              checks.push({
                path,
                galaxyName: name,
                status: 'unavailable',
                publishedAt: row.publishedAt,
              });
            return;
          }
          const byPath = new Map<string, SourceCheck>();
          for (const file of files) {
            const { excerpt, fingerprint, ...metadata } = file;
            const { path } = file;
            const check = { ...metadata, galaxyName: name };
            if (changed.has(key(name, path))) {
              check.changedDuring = true;
              if (fingerprint) check.reread = true;
            }
            checks.push(check);
            byPath.set(path, check);
            const matched = hits.filter((hit) => pathOf(hit) === path);
            if (!fingerprint) {
              for (const hit of matched) replacements.set(hit, []);
              continue;
            }
            if (excerpt === undefined) continue;
            const original = matched[0] ?? hits[0]!;
            const replacement = checkedHit(original, {
              ...file,
              changedDuring: check.changedDuring,
            });
            if (matched.length) {
              replacements.set(original, [replacement]);
              for (const other of matched.slice(1)) replacements.set(other, []);
            } else {
              // Новая инструкция, на которую ссылается обновлённый README.
              replacements.set(original, [
                ...(replacements.get(original) ?? [original]),
                replacement,
              ]);
            }
          }
          rechecks.push(async () => {
            let current: File[];
            try {
              current = await readSources(
                client,
                member,
                row,
                files.map((f) => f.path),
                request.question,
                signal,
                files,
              );
            } catch {
              signal.throwIfAborted();
              for (const check of byPath.values()) check.status = 'unavailable';
              return true;
            }
            let drift = false;
            for (const file of current) {
              const check = byPath.get(file.path);
              if (!check) continue;
              const before = files.find((old) => old.path === file.path)!;
              const different = file.fingerprint !== before.fingerprint;
              if (
                different ||
                file.changedDuring ||
                file.modifiedAt !== before.modifiedAt ||
                file.createdAt !== before.createdAt
              ) {
                changed.add(key(name, file.path));
                check.changedDuring = true;
                if (!different) {
                  check.modifiedAt = file.modifiedAt;
                  check.createdAt = file.createdAt;
                  check.readAt = file.readAt;
                  if (file.fingerprint) check.reread = true;
                }
              }
              if (different) drift = true;
            }
            return drift;
          });
        }),
      );
      for (const id of changed) {
        const [galaxyName, path] = JSON.parse(id) as [string, string];
        if (!checks.some((f) => f.path === path && f.galaxyName === galaxyName))
          checks.push({ path, galaxyName, changedDuring: true, status: 'unavailable' });
      }
      const hits = selected.flatMap((hit) => replacements.get(hit) ?? [hit]);
      checks.sort((a, b) => key(a.galaxyName!, a.path).localeCompare(key(b.galaxyName!, b.path)));
      const snapshot = { ...result, hits };
      emit({ type: 'world', ...snapshot });
      return {
        result: snapshot,
        sourceChecks: checks,
        recheck: async () => (await Promise.all(rechecks.map((check) => check()))).some(Boolean),
        refresh: prepare,
      };
    }
    const material = await prepare();
    await verifiedAnswer(
      material,
      (snapshot, send) => answer(request, snapshot.result, settings, config, signal, send, true),
      emit,
      metrics,
      signal,
    );
  });
}
