import {
  checkEvidence,
  notVerified,
  verifyOneClaim,
  type ClaimOutcome,
} from '../../authors/critic';
import type { AuthorContext } from '../../authors/types';
import { AuthorRole } from '../../config';
import type { Being } from '../../types';
import type { SyncFileReader } from '../being/fileStore';
import { info, setUnits, warn } from '../io/logger';
import { canAfford, selectClaimsForVerification, type ClaimCandidate } from './convergence';
import { runPool } from './scheduler';

/**
 * SystemModel. Проверка всех утверждений: машинная и смысловая (фаза 11).
 *
 * Сначала отсеиваются недействительные ссылки, затем распределяется квота Критика.
 */

function describeUnknown(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Проверка утверждений: вердикт получает каждое, без исключений.
 *
 * Утверждение, оставшееся без вердикта, попало бы на страницу неотличимым
 * от проверенного. Поэтому размечаются и те, кого модель не видела вовсе:
 * не прошедшие машинную проверку, не попавшие в выборку и те, на кого
 * не хватило бюджета. Причина у них разная, следствие одно — фактом
 * такое утверждение не является.
 */
export async function verifyAllClaims(
  ctx: AuthorContext,
  deps: { candidates: ClaimCandidate[]; being: Being; store: SyncFileReader },
): Promise<ClaimOutcome[]> {
  const { candidates, being, store } = deps;

  const checked = candidates.map((candidate) => ({
    candidate,
    check: checkEvidence(candidate.claim, being, store, true),
  }));

  // Машинная проверка бесплатна и потому проходит по всем: это прямой замер
  // того, насколько модель склонна ссылаться на несуществующее.
  const byMachine: ClaimOutcome[] = checked.flatMap(({ candidate, check }) =>
    check.ok
      ? []
      : [
          {
            claim: candidate.claim,
            verdict: {
              status: check.status,
              reason: check.reason,
              checkedBy: 'machine' as const,
            },
          },
        ],
  );

  info(`утверждений: ${candidates.length}, машинную проверку не прошли: ${byMachine.length}`);

  const passed = checked.flatMap(({ candidate, check }) => (check.ok ? [candidate] : []));
  const selection = selectClaimsForVerification(
    passed,
    ctx.config.verifyClaimLimit,
    ctx.config.maxClaimsPerComponent,
  );

  info(
    `на смысловую проверку отобрано ${selection.selected.length}, ` +
      `из группы риска ${selection.riskySelected}/${selection.riskyUnique}, ` +
      `дублей отброшено ${selection.droppedAsDuplicate}, ` +
      `за пределами квоты осталось ${selection.droppedByLimit}`,
  );

  const selected = new Set(selection.selected.map((candidate) => candidate.claim));
  const skipped = passed
    .filter((candidate) => !selected.has(candidate.claim))
    .map((candidate) =>
      notVerified(
        candidate.claim,
        `не отбиралось на смысловую проверку: не больше ${ctx.config.verifyClaimLimit} ` +
          `утверждений на прогон и ${ctx.config.maxClaimsPerComponent} на компоненту`,
      ),
    );

  function finish(bySense: ClaimOutcome[]): ClaimOutcome[] {
    const completed = bySense.filter(
      ({ verdict }) => verdict.checkedBy === 'critic' && verdict.status !== 'unverified',
    );
    // Здесь считаем только результаты отбора и смысловой проверки.
    // Статусы по всему корпусу, включая машинные отказы, есть в 09-metrics.
    ctx.artifacts.write('09-claim-selection', {
      total: candidates.length,
      passedMachine: passed.length,
      failedMachine: byMachine.length,
      droppedAsDuplicate: selection.droppedAsDuplicate,
      droppedByLimit: selection.droppedByLimit,
      riskyUnique: selection.riskyUnique,
      riskySelected: selection.riskySelected,
      selected: selection.selected.length,
      completed: completed.length,
      supported: completed.filter(({ verdict }) => verdict.status === 'supported').length,
      refuted: completed.filter(({ verdict }) => verdict.status === 'refuted').length,
      insufficientEvidence: completed.filter(
        ({ verdict }) => verdict.status === 'insufficient_evidence',
      ).length,
      incomplete: selection.selected.length - completed.length,
    });
    return [...byMachine, ...skipped, ...bySense];
  }

  if (selection.selected.length && !canAfford(ctx.budget, selection.selected.length)) {
    ctx.onFailure?.(AuthorRole.Critic, new Error('Недостаточно бюджета на проверку'));
    warn('бюджета на смысловую проверку не хватило — отобранные останутся непроверенными');
    return finish(
      selection.selected.map((candidate) =>
        notVerified(candidate.claim, 'бюджет прогона исчерпан до смысловой проверки', 'critic'),
      ),
    );
  }

  setUnits(selection.selected.length);
  const results = await runPool(
    selection.selected,
    ctx.config.concurrency,
    (candidate) => verifyOneClaim(ctx, candidate.claim, being, store),
    ctx.signal,
  );

  // verifyOneClaim не бросает, поэтому провал пула означал бы поломку самого
  // пула. Размечаем и его: молча потерянное утверждение хуже непроверенного.
  const bySense = results.map((result, index) =>
    result.ok
      ? result.value
      : notVerified(
          selection.selected[index]!.claim,
          `проверка не состоялась: ${describeUnknown(result.error)}`,
          'critic',
        ),
  );

  return finish(bySense);
}
