import { AuthorRole } from '../config';
import { FileStore, type SyncFileReader } from '../system/being/fileStore';
import { STATUS_LABELS } from '../system/claims';
import { isAbortError, throwIfAborted } from '../system/io/abort';
import { S } from '../system/io/json';
import { itemDone, itemFailed } from '../system/io/logger';
import type { Being, Claim, ClaimVerdict, CriticVerdict } from '../types';
import { consult, type AuthorContext, type AuthorSpec } from './types';

/**
 * Критик. Роли не было в исходном замысле, и это был его главный пробел.
 *
 * Все остальные авторы утверждения только добавляют. Архитектор «может
 * ошибаться и ждёт отчёта», но механизма, который признаёт гипотезу ложной,
 * в системе не существовало. Ошибка, попавшая в представление на третьем шаге,
 * доезжала до итогового документа усиленной синтезом — тем убедительнее,
 * чем больше раз её пересказали.
 *
 * Проверка идёт в два приёма, и первый бесплатный.
 *
 * Машинная часть: файл из ссылки существует? строки в пределах файла?
 * Не прошло — утверждение отвергнуто, и модель об этом даже не спрашивают.
 * Именно здесь отсекаются выдуманные пути вроде lerna.json, которых
 * в проекте никогда не было.
 *
 * Смысловая часть: процитированные строки действительно говорят то,
 * что им приписали? Здесь без суждения не обойтись, поэтому спрашиваем модель —
 * но уже только про те утверждения, что прошли машинную проверку.
 *
 * И то и другое fail-closed. Невозможность проверить никогда не становится
 * подтверждением: сбой автора, битый формат, отказ провайдера, исчерпанный
 * бюджет дают unverified. Обратное решение делало систему тем менее надёжной,
 * чем хуже работает модель, — каждый сбой добавлял в документацию утверждение
 * с видом проверенного, и отличить его там было нечем.
 */

export type EvidenceExcerpt = {
  relPath: string;
  fromLine: number;
  toLine: number;
  text: string;
};

/**
 * Провал машинной проверки размечен статусом, потому что провалы разной природы.
 * Выдуманный путь или строка за концом файла — это ложное свидетельство,
 * и утверждение на нём отвергнуто. Нечитаемый файл — отказ нашего механизма,
 * и вина утверждения тут не установлена: оно остаётся непроверенным.
 */
export type MechanicalCheck =
  | { ok: true; excerpts: EvidenceExcerpt[] }
  | {
      ok: false;
      status: 'refuted' | 'insufficient_evidence' | 'unverified';
      reason: string;
    };

const MAX_EXCERPT_LINES = 60;

/** SystemModel по существу: ни одного обращения к LLM, чистая проверка фактов. */
export function checkEvidence(claim: Claim, being: Being, store: SyncFileReader): MechanicalCheck {
  if (claim.evidence.length === 0) {
    return {
      ok: false,
      status: 'insufficient_evidence',
      reason: 'утверждение не подкреплено ссылкой на код',
    };
  }

  const byPath = new Map(being.files.map((file) => [file.relPath, file]));
  const excerpts: EvidenceExcerpt[] = [];

  for (const evidence of claim.evidence) {
    const node = byPath.get(evidence.relPath);
    if (!node) {
      return {
        ok: false,
        status: 'refuted',
        reason: `файла ${evidence.relPath} в проекте нет`,
      };
    }

    const loaded = store.load(node);
    if (!loaded) {
      return {
        ok: false,
        status: 'unverified',
        reason: `файл ${evidence.relPath} не читается`,
      };
    }

    const from = Math.max(1, Math.floor(evidence.fromLine));
    const to = Math.min(loaded.lineCount, Math.max(from, Math.floor(evidence.toLine)));

    if (from > loaded.lineCount) {
      return {
        ok: false,
        status: 'refuted',
        reason: `в файле ${evidence.relPath} ${loaded.lineCount} строк, ссылка на строку ${from}`,
      };
    }

    const lines = loaded.content
      .split('\n')
      .slice(from - 1, Math.min(to, from + MAX_EXCERPT_LINES - 1));
    excerpts.push({
      relPath: evidence.relPath,
      fromLine: from,
      toLine: from + lines.length - 1,
      text: FileStore.withLineNumbers(lines.join('\n'), from),
    });
  }

  return { ok: true, excerpts };
}

export type CriticInput = {
  statement: string;
  excerpts: EvidenceExcerpt[];
};

export const criticSpec: AuthorSpec<CriticInput, { supported: boolean; reason: string }> = {
  role: AuthorRole.Critic,
  promptVersion: 'critic.v1',
  system: [
    'Ты проверяющий. Перед тобой утверждение о коде и те строки кода,',
    'на которые оно ссылается.',
    '',
    'Единственный вопрос: следует ли утверждение из показанных строк?',
    '',
    'Отвечай supported: false, если:',
    '- строки говорят о другом, а совпадение только по словам;',
    '- утверждение шире показанного: по одной функции сказано о всей системе;',
    '- утверждение верно вообще, но из этих строк не следует;',
    '- строки показывают обратное.',
    '',
    'Отвечай supported: true, только если человек, глядя на эти строки,',
    'согласится с утверждением без дополнительных предположений.',
    '',
    'Ты не проверяешь, хорош ли код, и не проверяешь, правда ли утверждение',
    'вообще. Ты проверяешь ровно одно: подтверждают ли его эти строки.',
    'Сомневаешься — supported: false. Недоказанное утверждение в документации',
    'вреднее отсутствующего.',
  ].join('\n'),
  shape: S.object({
    supported: S.boolean('следует ли утверждение из показанных строк'),
    reason: S.string('коротко: почему да или почему нет'),
  }),
  describe: (input) =>
    input.excerpts.map((excerpt) => `${excerpt.relPath}:${excerpt.fromLine}`).join(', ') ||
    input.statement.slice(0, 60),
  buildPrompt(input) {
    const parts: string[] = ['УТВЕРЖДЕНИЕ:', input.statement, '', 'ПРОЦИТИРОВАННЫЕ СТРОКИ:'];

    for (const excerpt of input.excerpts) {
      parts.push(
        '',
        `${excerpt.relPath}, строки ${excerpt.fromLine}-${excerpt.toLine}:`,
        excerpt.text,
      );
    }

    return parts.join('\n');
  },
};

/** Утверждение вместе с вынесенным по нему вердиктом. */
export type ClaimOutcome = { claim: Claim; verdict: ClaimVerdict };

/** Где находится утверждение, для строки прогресса. */
function whereOf(claim: Claim): string {
  const first = claim.evidence[0];
  return first !== undefined ? `${first.relPath}:${first.fromLine}` : 'без ссылки';
}

/**
 * Проверка одного утверждения. Не бросает никогда — ни при отказе провайдера,
 * ни при исчерпанном бюджете. Любая невозможность проверить возвращается
 * как unverified, потому что несостоявшаяся проверка не является согласием.
 */
export async function verifyOneClaim(
  ctx: AuthorContext,
  claim: Claim,
  being: Being,
  store: SyncFileReader,
  reportProgress = true,
): Promise<ClaimOutcome> {
  throwIfAborted(ctx.signal);
  const where = whereOf(claim);
  const startedAt = Date.now();

  const mechanical = checkEvidence(claim, being, store);
  if (!mechanical.ok) {
    if (reportProgress)
      itemFailed(where, `${STATUS_LABELS[mechanical.status]}: ${mechanical.reason}`);
    return {
      claim,
      verdict: { status: mechanical.status, reason: mechanical.reason, checkedBy: 'machine' },
    };
  }

  try {
    const verdict = await consult(ctx, criticSpec, {
      statement: claim.statement,
      excerpts: mechanical.excerpts,
    });

    if (reportProgress)
      itemDone(where, Date.now() - startedAt, verdict.supported ? 'подтверждено' : 'отвергнуто');

    return {
      claim,
      verdict: {
        status: verdict.supported ? 'supported' : 'refuted',
        reason: verdict.reason,
        checkedBy: 'critic',
      },
    };
  } catch (error) {
    throwIfAborted(ctx.signal);
    if (isAbortError(error)) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    if (reportProgress) itemFailed(where, `проверка не состоялась: ${reason}`);
    return { claim, verdict: { status: 'unverified', reason, checkedBy: 'critic' } };
  }
}

/**
 * Вердикт, которого не было: утверждение до проверки не дошло.
 *
 * Нужен, чтобы ни одно утверждение не осталось без статуса. Отсутствие
 * вердикта и «не отбиралось на проверку» — разные вещи только по причине,
 * но одинаковы по следствию: фактом такое утверждение назвать нельзя.
 */
export function notVerified(
  claim: Claim,
  reason: string,
  /** none — проверка и не планировалась (выборка); critic — планировалась и сорвалась. */
  checkedBy: 'none' | 'critic' = 'none',
): ClaimOutcome {
  return { claim, verdict: { status: 'unverified', reason, checkedBy } };
}

/** След проверки для артефакта прогона: статус и кто его установил. */
export function describeOutcomes(outcomes: ClaimOutcome[]): CriticVerdict[] {
  return outcomes.map(({ claim, verdict }) => ({
    statement: claim.statement,
    supported: verdict.status === 'supported',
    reason: `[${verdict.status} · ${verdict.checkedBy}] ${verdict.reason}`,
  }));
}
