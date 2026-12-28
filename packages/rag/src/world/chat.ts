import { assertSameTarget } from '@cognidoc/apply';
import type { RagSettings, WorldMember } from '@cognidoc/contracts';
import type { z } from 'zod';
import type { Emit } from '../chat/events';
import { withChatMetrics } from '../chat/metrics';
import type { WorldRead } from '../chat/reviewFollowUp';
import { verifiedAnswer } from '../chat/verifiedAnswer';
import type { RagConfig } from '../config';
import type { SourceCheck } from '../research/freshness';
import type { AskRequest } from '../schemas/routing';
import type { WorldClient } from './client';
import { chatEvidence, type WorldHit, type WorldResult } from './search';
import { MAX_WORLD_READS, REVIEW_CHARS, sourceResponse, type SourceReview } from './sourceChecks';
import { answer } from './stream';

type Row = Awaited<ReturnType<WorldClient['search']>>['rows'][number];
type File = z.infer<typeof sourceResponse>['files'][number];
type Material = {
  result: WorldResult;
  continuationLimit?: string;
  worldRead?: WorldRead;
  sourceChecks: SourceCheck[];
  recheck: () => Promise<boolean>;
  refresh: () => Promise<Material>;
};
const pathOf = (hit: WorldHit) => hit.relPath || hit.path;
const labelOf = (hit: WorldHit) => hit.galaxyName + ':' + pathOf(hit);

/** Для точечного чтения указываем прежний отпечаток. Итоговая сверка выполняется отдельно. */
async function readSources(
  client: WorldClient,
  member: WorldMember,
  row: Row,
  paths: string[],
  query: string,
  signal: AbortSignal,
  previous?: File[],
  review?: SourceReview,
) {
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
        new Set(result.files.map((file) => file.path)).size !== result.files.length ||
        (review && (!result.canReview || result.files.length !== 1)) ||
        paths.some((path) => !result.files.some((file) => file.path === path))
      )
        throw new Error('Изменилась публикация участника');
      return result;
    },
    {
      body: {
        paths,
        query,
        ticket: row.sourceTicket,
        target: row.target,
        generation: row.generation,
        compare,
        review,
      },
    },
  );
}

/** Участник может сократить длинный участок. Служебные строки и чужие адреса исключены. */
function reviewText(file: File | undefined, review: SourceReview) {
  const { fromLine = 1, toLine = Infinity } = review;
  if (
    !file?.excerpt ||
    file.fingerprint !== review.fingerprint ||
    file.status === 'unavailable' ||
    file.excerpt.length > REVIEW_CHARS
  )
    return;
  let last = 0;
  for (const line of file.excerpt.split('\n')) {
    const number = Number(/^([1-9]\d*): /.exec(line)?.[1]);
    if (!Number.isSafeInteger(number) || number <= last || number < fromLine || number > toLine)
      return;
    last = number;
  }
  return file.excerpt;
}

function checkedHit(template: WorldHit, file: File): WorldHit {
  if (
    file.status === 'unknown' &&
    !file.publishedAt &&
    file.path === pathOf(template) &&
    !file.changedDuring
  ) {
    const prefix =
      'Публикация без даты и отпечатка, сверяй с исходником.\n' + template.text + '\nИсходник:\n';
    return {
      ...template,
      sourceOffset: prefix.length,
      text: prefix + file.excerpt,
    };
  }
  return {
    path: file.path,
    sourceOffset: 0,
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
    const reads = (request.continuationRead ?? []).map(({ path, ...range }) => ({
      ...range,
      path:
        members.length === 1 && !path.includes(':') ? members[0]!.galaxyName + ':' + path : path,
    }));
    const { rows, result: originalResult } = await client.search(
      members,
      request.question,
      signal,
      true,
      new Set(reads.map(({ path }) => path)),
    );
    const selected = chatEvidence(originalResult.hits, config.maxPages);
    let remaining = MAX_WORLD_READS;
    async function prepare(): Promise<Material> {
      const result = { ...originalResult, failures: [...originalResult.failures] };
      const checks: SourceCheck[] = [];
      const rechecks: (() => Promise<boolean>)[] = [];
      const replacements = new Map<WorldHit, WorldHit[]>();
      const readers = new Map<string, WorldRead['read']>();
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
          let response: z.infer<typeof sourceResponse>;
          try {
            response = await readSources(client, member, row, paths, request.question, signal);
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
          const { files, canReview } = response;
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
            const label = name + ':' + path;
            if (
              canReview &&
              matched.length &&
              file.status !== 'unavailable' &&
              label.length <= 400 &&
              !/[:\p{Cc}]/u.test(name + path)
            ) {
              readers.set(label, async (_, fromLine, toLine) => {
                const review = { fingerprint, fromLine, toLine };
                const current = await readSources(
                  client,
                  member,
                  row,
                  [path],
                  request.question,
                  signal,
                  undefined,
                  review,
                );
                return reviewText(current.files[0], review);
              });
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
              current = (
                await readSources(
                  client,
                  member,
                  row,
                  files.map((f) => f.path),
                  request.question,
                  signal,
                  files,
                )
              ).files;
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
      // Бюджет общий для галактик и перезаписи ответа. Цитаты старого снимка не переносим.
      const attempted = new Set<string>();
      const worldRead: WorldRead = {
        candidates: [...new Set(hits.map(labelOf))].filter((path) => readers.has(path)),
        async read(label, fromLine = 1, toLine) {
          signal.throwIfAborted();
          const open = readers.get(label);
          if (
            !open ||
            remaining <= 0 ||
            !Number.isSafeInteger(fromLine) ||
            fromLine < 1 ||
            (toLine !== undefined && (!Number.isSafeInteger(toLine) || toLine < fromLine))
          )
            return;
          const id = JSON.stringify([label, fromLine, toLine]);
          if (attempted.has(id)) return;
          attempted.add(id);
          remaining--;
          try {
            return await open(label, fromLine, toLine);
          } catch {
            signal.throwIfAborted();
            return;
          }
        },
      };
      // Тот же билет, сверка отпечатка и лимит, что при дочитывании Критиком.
      // Не соединяем одноимённые пути и не выдаём текст документации за код.
      const portions = new Map<string, string[]>();
      for (const { path, fromLine = 1, toLine } of reads) {
        const end = Math.min(toLine ?? Number.MAX_SAFE_INTEGER, fromLine + 199);
        const excerpt = await worldRead.read(path, fromLine, end);
        if (excerpt) portions.set(path, [...(portions.get(path) ?? []), excerpt]);
      }
      const received = [...portions.values()].reduce((sum, items) => sum + items.length, 0);
      if (reads.length)
        emit({
          type: 'stage',
          stage: 'search',
          note: 'Дочитано участков по уточнению · ' + received + ' из ' + reads.length,
        });
      for (const [label, lines] of portions) {
        const index = hits.findIndex((hit) => hit.kind === 'page' && labelOf(hit) === label);
        if (index < 0) continue;
        const hit = hits[index]!;
        const offset = hit.sourceOffset ?? hit.text.length;
        const prefix = hit.text.slice(0, offset) + '\nДочитанный исходник · строки с номерами\n';
        hits[index] = {
          ...hit,
          text: prefix + lines.join('\n') + '\n' + hit.text.slice(offset),
          sourceOffset: prefix.length,
        };
      }
      const snapshot = { ...result, hits };
      emit({ type: 'world', ...snapshot });
      return {
        result: snapshot,
        ...(received < reads.length && {
          continuationLimit:
            'Из запрошенных при продолжении участков удалось прочитать ' +
            received +
            ' из ' +
            reads.length +
            '. Доступны только пути из текущей выдачи галактик, до ' +
            MAX_WORLD_READS +
            ' точечных чтений на ответ.',
        }),
        ...(worldRead.candidates.length && remaining > 0 && { worldRead }),
        sourceChecks: checks,
        recheck: async () => (await Promise.all(rechecks.map((check) => check()))).some(Boolean),
        refresh: prepare,
      };
    }
    const material = await prepare();
    await verifiedAnswer(
      material,
      (snapshot, send) =>
        answer(
          request,
          snapshot.result,
          settings,
          config,
          signal,
          send,
          true,
          snapshot.worldRead,
          snapshot.continuationLimit,
        ),
      emit,
      metrics,
      signal,
    );
  });
}
