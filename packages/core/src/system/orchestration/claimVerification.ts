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
 * Перенесено из дирижёра без изменения логики.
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
    check: checkEvidence(candidate.claim, being, store),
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

  info(`ссылок на код: ${candidates.length}, машинную проверку не прошли: ${byMachine.length}`);

  const passed = checked.flatMap(({ candidate, check }) => (check.ok ? [candidate] : []));
  const selection = selectClaimsForVerification(
    passed,
    ctx.config.verifyClaimLimit,
    ctx.config.maxClaimsPerComponent,
  );

  if (selection.droppedByLimit > 0 || selection.droppedAsDuplicate > 0) {
    info(
      `на смысловую проверку отобрано ${selection.selected.length}: ` +
        `дублей отброшено ${selection.droppedAsDuplicate}, ` +
        `за пределами квоты осталось ${selection.droppedByLimit}`,
    );
  }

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

  if (!canAfford(ctx.budget, selection.selected.length)) {
    if (selection.selected.length > 0) {
      ctx.onFailure?.(AuthorRole.Critic, new Error('Недостаточно бюджета на проверку'));
    }
    warn('бюджета на смысловую проверку не хватило — отобранные останутся непроверенными');
    return [
      ...byMachine,
      ...skipped,
      ...selection.selected.map((candidate) =>
        notVerified(candidate.claim, 'бюджет прогона исчерпан до смысловой проверки', 'critic'),
      ),
    ];
  }

  setUnits(selection.selected.length);
  const results = await runPool(selection.selected, ctx.config.concurrency, (candidate) =>
    verifyOneClaim(ctx, candidate.claim, being, store),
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

  return [...byMachine, ...skipped, ...bySense];
}
