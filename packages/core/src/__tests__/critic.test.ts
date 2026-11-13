import { afterEach, beforeEach, describe, expect, it } from 'vitest';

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
    expect(metrics.survivalRate).toBe(0);
  });

  it('не считает подтверждённым утверждение без вердикта', () => {
    const metrics = computeClaimMetrics([{ statement: 'ничьё', confidence: 1, evidence: [] }]);

    expect(metrics.byStatus.supported).toBe(0);
    expect(metrics.byStatus.unverified).toBe(1);
    expect(metrics.asEstablishedFact).toBe(0);
  });
});
