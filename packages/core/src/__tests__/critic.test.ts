import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { checkEvidence, notVerified, verifyOneClaim } from '../authors/critic';
import type { AuthorContext } from '../authors/types';
import { loadConfig, type Config } from '../config';
import type { CompletionResult, Provider } from '../llm/provider';
import { FileStore } from '../system/being/fileStore';
import { scanBeing } from '../system/being/fsScanner';
import { computeClaimMetrics, statusOf } from '../system/claims';
import { Budget } from '../system/io/budget';
import { Cache, RunArtifacts } from '../system/io/cache';
import { createFsCache } from '../system/io/fsCache';
import { createFsOutputSink } from '../system/io/fsOutputSink';
import { verifyAllClaims } from '../system/orchestration/claimVerification';
import type { Being, Claim } from '../types';

import { makeProject } from './fixture';

/**
 * Проверка того, что невозможность проверить никогда не становится
 * подтверждением. Это не деталь реализации, а главное свойство системы:
 * прежняя версия при любом сбое Критика возвращала supported: true, из-за чего
 * документ тем увереннее утверждал непроверенное, чем хуже работала модель.
 */

const SOURCE = ['export function load() {', '  return null;', '}', ''].join('\n');

function stubProvider(respond: (call: number) => CompletionResult): {
  provider: Provider;
  calls: () => number;
} {
  let calls = 0;

  return {
    provider: {
      complete: async (): Promise<CompletionResult> => {
        calls += 1;
        return respond(calls);
      },
    },
    calls: () => calls,
  };
}

function reply(text: string): CompletionResult {
  return { text, finishReason: 'stop', model: 'stub' };
}

function claimOn(relPath: string, fromLine: number, toLine: number): Claim {
  return {
    statement: 'load возвращает null, когда файла нет',
    confidence: 0.8,
    evidence: [{ relPath, fromLine, toLine }],
  };
}

describe('Критик: fail-closed', () => {
  let project: { rootDir: string; cleanup: () => void };
  let being: Being;
  let store: FileStore;
  let config: Config;

  const contextWith = (provider: Provider): AuthorContext => ({
    config,
    provider,
    budget: new Budget(0),
    // Кэш выключен: иначе второй тест получил бы ответ первого.
    cache: new Cache(createFsCache(project.rootDir, false)),
    artifacts: new RunArtifacts(createFsOutputSink(project.rootDir)),
  });

  beforeEach(() => {
    project = makeProject({ 'src/store.ts': SOURCE });
    being = scanBeing(project.rootDir, { hardFileCharLimit: 400_000 });
    store = new FileStore(24_000, 12_000);
    // Одна попытка вместо трёх: тестируем исход, а не терпение.
    config = { ...loadConfig(), maxRetries: 1 };
  });

  afterEach(() => project.cleanup());

  describe('машинная проверка', () => {
    it('утверждение без ссылки на код — недостаточно свидетельств', () => {
      const claim: Claim = { statement: 'что-то важное', confidence: 0.9, evidence: [] };
      const check = checkEvidence(claim, being, store);

      expect(check.ok).toBe(false);
      if (!check.ok) expect(check.status).toBe('insufficient_evidence');
    });

    it('ссылка на файл, которого в проекте нет, — опровергнуто', () => {
      const check = checkEvidence(claimOn('src/never-existed.ts', 1, 3), being, store);

      expect(check.ok).toBe(false);
      if (!check.ok) expect(check.status).toBe('refuted');
    });

    it('ссылка на строку за концом файла — опровергнуто', () => {
      const check = checkEvidence(claimOn('src/store.ts', 900, 950), being, store);

      expect(check.ok).toBe(false);
      if (!check.ok) expect(check.status).toBe('refuted');
    });

    it.each([
      [1, 5],
      [0, 2],
      [2, 1],
      [1, 0],
      [1.5, 3],
      [2, 3.5],
      [Number.NaN, 3],
      [1, Number.NaN],
      [1, Infinity],
    ])('не исправляет диапазон %s–%s на подходящий', (from, to) => {
      expect(checkEvidence(claimOn('src/store.ts', from, to), being, store)).toMatchObject({
        ok: false,
        status: 'refuted',
      });
    });

    it('пустая строка не опровергает тезис, но и не подтверждает его', () => {
      expect(checkEvidence(claimOn('src/store.ts', 4, 4), being, store)).toMatchObject({
        ok: false,
        status: 'insufficient_evidence',
      });
    });

    it('по обрезанному файлу нельзя заключить, что строк нет', () => {
      const file = store.load(being.files[0]!)!;
      vi.spyOn(store, 'load').mockReturnValue({ ...file, truncated: true });
      expect(checkEvidence(claimOn('src/store.ts', 1, 42), being, store)).toMatchObject({
        ok: false,
        status: 'unverified',
      });
    });

    it('не подтверждает тезис по первым 60 строкам без последней ветки', async () => {
      const file = store.load(being.files[0]!)!;
      const content = 'if (a) return null;\n'.repeat(60) + 'return 1;';
      vi.spyOn(store, 'load').mockReturnValue({ ...file, content, lineCount: 61 });
      const stub = stubProvider(() => reply('{"supported":true,"reason":"ok"}'));
      const claim = { ...claimOn('src/store.ts', 1, 61), statement: 'Всегда возвращается null' };
      expect(checkEvidence(claim, being, store).ok).toBe(true);
      const result = await verifyOneClaim(contextWith(stub.provider), claim, being, store);
      expect(result.verdict.status).toBe('insufficient_evidence');
      expect(stub.calls()).toBe(0);
    });

    it('верная ссылка проходит и отдаёт процитированные строки', () => {
      const check = checkEvidence(claimOn('src/store.ts', 1, 3), being, store);

      expect(check.ok).toBe(true);
      if (check.ok) {
        expect(check.excerpts).toHaveLength(1);
        expect(check.excerpts[0]!.text).toContain('export function load');
      }
    });
  });

  describe('невозможность проверить не является подтверждением', () => {
    it.each([true, false])(
      'не отправляет сокращённые свидетельства при nodeGraph=%s',
      async (nodeGraph) => {
        const file = store.load(being.files[0]!)!;
        const content = 'if (flag) return null; '.repeat(2500) + 'return 1;';
        vi.spyOn(store, 'load').mockReturnValue({ ...file, content, lineCount: 1 });
        const stub = stubProvider(() => reply('{"supported":true,"reason":"ok"}'));
        const onFailure = vi.fn();
        const result = await verifyOneClaim(
          {
            ...contextWith(stub.provider),
            config: { ...config, contextTokens: 8192, nodeGraph },
            onFailure,
          },
          claimOn('src/store.ts', 1, 1),
          being,
          store,
        );
        expect(result.verdict.status).toBe('unverified');
        expect(result.verdict.reason).toContain('context-limited');
        expect(stub.calls()).toBe(0);
        expect(onFailure).toHaveBeenCalledTimes(1);
      },
    );

    it('падение провайдера даёт unverified, а не supported', async () => {
      const provider: Provider = {
        complete: async () => {
          throw new Error('сеть недоступна');
        },
      };

      const { verdict } = await verifyOneClaim(
        contextWith(provider),
        claimOn('src/store.ts', 1, 3),
        being,
        store,
      );

      expect(verdict.status).toBe('unverified');
      expect(verdict.status).not.toBe('supported');
      expect(verdict.checkedBy).toBe('critic');
      expect(verdict.reason).toContain('сеть недоступна');
    });

    it('ответ не той формы даёт unverified, а не supported', async () => {
      const stub = stubProvider(() => reply('Конечно! Вот моё мнение об этом коде.'));

      const { verdict } = await verifyOneClaim(
        contextWith(stub.provider),
        claimOn('src/store.ts', 1, 3),
        being,
        store,
      );

      expect(verdict.status).toBe('unverified');
      expect(stub.calls()).toBeGreaterThan(0);
    });

    it('исчерпанный бюджет даёт unverified, а не supported', async () => {
      const context: AuthorContext = {
        ...contextWith(stubProvider(() => reply('{"supported":true,"reason":"ok"}')).provider),
        // Лимит уже выбран: следующий вызов обязан упасть.
        budget: new Budget(1),
      };
      context.budget.record({ promptTokens: 1, completionTokens: 1 });

      const provider: Provider = {
        complete: async () => {
          context.budget.assertAvailable();
          return reply('{"supported":true,"reason":"ok"}');
        },
      };

      const { verdict } = await verifyOneClaim(
        { ...context, provider },
        claimOn('src/store.ts', 1, 3),
        being,
        store,
      );

      expect(verdict.status).toBe('unverified');
    });

    it('выдуманная ссылка отвергается без обращения к модели', async () => {
      const stub = stubProvider(() => reply('{"supported":true,"reason":"ok"}'));

      const { verdict } = await verifyOneClaim(
        contextWith(stub.provider),
        claimOn('src/never-existed.ts', 1, 3),
        being,
        store,
      );

      expect(verdict.status).toBe('refuted');
      expect(verdict.checkedBy).toBe('machine');
      expect(stub.calls()).toBe(0);
    });
  });

  describe('состоявшаяся проверка', () => {
    it.each([
      [true, true, 'supported'],
      [true, false, 'refuted'],
      [false, false, 'insufficient_evidence'],
      [false, true, 'unverified'],
    ] as const)(
      'различает достаточность %s и поддержку %s',
      async (sufficient, supported, status) => {
        const stub = stubProvider(() =>
          reply(JSON.stringify({ sufficient, supported, reason: 'строка 2' })),
        );
        const result = await verifyOneClaim(
          contextWith(stub.provider),
          claimOn('src/store.ts', 1, 3),
          being,
          store,
        );
        expect(result.verdict).toMatchObject({ status, checkedBy: 'critic' });
      },
    );

    it('пустое обоснование оставляет тезис непроверенным', async () => {
      const stub = stubProvider(() => reply('{"supported":true,"sufficient":true,"reason":" "}'));
      const result = await verifyOneClaim(
        contextWith(stub.provider),
        claimOn('src/store.ts', 1, 3),
        being,
        store,
      );
      expect(result.verdict.status).toBe('unverified');
    });

    it('согласие Критика даёт supported', async () => {
      const stub = stubProvider(() =>
        reply('{"supported": true, "reason": "строки говорят именно это"}'),
      );

      const { verdict } = await verifyOneClaim(
        contextWith(stub.provider),
        claimOn('src/store.ts', 1, 3),
        being,
        store,
      );

      expect(verdict.status).toBe('supported');
      expect(verdict.checkedBy).toBe('critic');
    });

    it('отказ Критика даёт refuted', async () => {
      const stub = stubProvider(() =>
        reply('{"supported": false, "reason": "утверждение шире показанного"}'),
      );

      const { verdict } = await verifyOneClaim(
        contextWith(stub.provider),
        claimOn('src/store.ts', 1, 3),
        being,
        store,
      );

      expect(verdict.status).toBe('refuted');
    });
  });

  describe('отбор и результаты смысловой проверки', () => {
    const candidate = (claim: Claim) => ({
      claim,
      componentId: 'store',
      primacy: 0.5,
      relPaths: ['src/store.ts'],
    });

    it('отделяет машинный отказ, дубликат и квоту от нехватки свидетельств', async () => {
      const stub = stubProvider(() =>
        reply('{"sufficient":false,"supported":false,"reason":"нет условия в строках 1–3"}'),
      );
      const ctx = contextWith(stub.provider);
      ctx.config.verifyClaimLimit = 1;
      const write = vi.spyOn(ctx.artifacts, 'write');
      const claim = claimOn('src/store.ts', 1, 3);
      const outcomes = await verifyAllClaims(ctx, {
        being,
        store,
        candidates: [
          candidate({ ...claim, statement: 'Функция экспортируется' }),
          candidate({ ...claim, confidence: 0.01, statement: 'Причина сбоя — load' }),
          candidate({ ...claim, statement: 'Причина сбоя — load' }),
          candidate(claimOn('missing.ts', 1, 2)),
        ],
      });
      expect(stub.calls()).toBe(1);
      expect(outcomes).toHaveLength(4);
      expect(outcomes.find(({ verdict }) => verdict.checkedBy === 'critic')?.claim.statement).toBe(
        'Причина сбоя — load',
      );
      expect(write).toHaveBeenCalledWith('09-claim-selection', {
        total: 4,
        passedMachine: 3,
        failedMachine: 1,
        droppedAsDuplicate: 1,
        droppedByLimit: 1,
        riskyUnique: 1,
        riskySelected: 1,
        selected: 1,
        completed: 1,
        incomplete: 0,
        supported: 0,
        refuted: 0,
        insufficientEvidence: 1,
      });
    });

    it('при нехватке бюджета выбранное не засчитывается как проверенное', async () => {
      const stub = stubProvider(() => reply('{"supported":true,"reason":"ok"}'));
      const ctx = { ...contextWith(stub.provider), budget: new Budget(1) };
      const write = vi.spyOn(ctx.artifacts, 'write');
      const outcomes = await verifyAllClaims(ctx, {
        being,
        store,
        candidates: [candidate(claimOn('src/store.ts', 1, 3))],
      });
      expect(stub.calls()).toBe(0);
      expect(outcomes[0]!.verdict.status).toBe('unverified');
      expect(write).toHaveBeenCalledWith(
        '09-claim-selection',
        expect.objectContaining({
          selected: 1,
          completed: 0,
          incomplete: 1,
        }),
      );
    });
  });
});

describe('statusOf', () => {
  it('утверждение без вердикта считается непроверенным, а не подтверждённым', () => {
    const claim: Claim = { statement: 'нечто', confidence: 1, evidence: [] };

    expect(statusOf(claim)).toBe('unverified');
    expect(statusOf(claim)).not.toBe('supported');
  });

  it('вердикт, если он есть, возвращается как есть', () => {
    const claim: Claim = {
      statement: 'нечто',
      confidence: 1,
      evidence: [],
      verdict: { status: 'supported', reason: 'проверено', checkedBy: 'critic' },
    };

    expect(statusOf(claim)).toBe('supported');
  });
});

describe('метрики прогона', () => {
  const withStatus = (statement: string, claim: Claim): Claim => ({ ...claim, statement });

  it('считает состояния и долю переживших проверку', () => {
    const supported = (statement: string): Claim => ({
      statement,
      confidence: 1,
      evidence: [],
      verdict: { status: 'supported', reason: 'ок', checkedBy: 'critic' },
    });
    const refuted: Claim = {
      statement: 'опровергнутое',
      confidence: 1,
      evidence: [],
      verdict: { status: 'refuted', reason: 'нет', checkedBy: 'critic' },
    };

    const metrics = computeClaimMetrics([supported('первое'), supported('второе'), refuted]);

    expect(metrics.total).toBe(3);
    expect(metrics.byStatus.supported).toBe(2);
    expect(metrics.byStatus.refuted).toBe(1);
    expect(metrics.survivalRate).toBeCloseTo(2 / 3);
    expect(metrics.dropped).toBe(1);
    expect(metrics.inDocumentation).toBe(2);
  });

  it('различает не отобранное на проверку и сорвавшуюся проверку', () => {
    const skipped = notVerified(
      withStatus('не отбиралось', { statement: '', confidence: 1, evidence: [] }),
      'лимит на прогон',
    ).claim;
    skipped.verdict = { status: 'unverified', reason: 'лимит на прогон', checkedBy: 'none' };

    const failed: Claim = {
      statement: 'сорвалось',
      confidence: 1,
      evidence: [],
      verdict: { status: 'unverified', reason: 'сеть', checkedBy: 'critic' },
    };

    const metrics = computeClaimMetrics([skipped, failed]);

    expect(metrics.byStatus.unverified).toBe(2);
    expect(metrics.unverifiedNotSelected).toBe(1);
    expect(metrics.unverifiedFailed).toBe(1);
    expect(metrics.inDocumentation).toBe(0);
    expect(metrics.dropped).toBe(2);
    expect(metrics.survivalRate).toBe(0);
  });

  it('не считает подтверждённым утверждение без вердикта', () => {
    const metrics = computeClaimMetrics([{ statement: 'ничьё', confidence: 1, evidence: [] }]);

    expect(metrics.byStatus.supported).toBe(0);
    expect(metrics.byStatus.unverified).toBe(1);
    expect(metrics.asEstablishedFact).toBe(0);
  });
});
