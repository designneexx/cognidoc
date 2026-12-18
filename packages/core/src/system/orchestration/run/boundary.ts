import { verifyOneClaim } from '../../../authors/critic';
import type { AuthorContext } from '../../../authors/types';
import type {
  Being,
  Claim,
  ClaimVerdict,
  CrossBoundaryRelation,
  EntityNode,
  Evidence,
  FileRepresentation,
  RelationBasis,
  RelationSide,
} from '../../../types';
import type { SyncFileReader } from '../../being/fileStore';
import { matchSites, type BoundaryCandidate } from '../../graph/boundary';
import { routeSitesOfBlock, type RouteSite } from '../../graph/routes';
import { runPool } from '../scheduler';

/**
 * SystemModel. Переходы между пакетами и сервисами.
 *
 * Найдя маршрут в двух местах, мы знаем только то, что строка написана
 * дважды. Переходом это становится, когда обе стороны существуют в коде,
 * и проверить это можно ровно так же, как любое другое утверждение: дать
 * Критику обе ссылки и спросить, следует ли из них связь.
 *
 * Поэтому здесь нет своей проверки. Есть перевод найденного в утверждение —
 * и дальше тот же `verifyOneClaim`, что и у Инженера: машинная проверка
 * строк, затем суждение модели, при невозможности проверить — не «наверное,
 * да», а `unverified`.
 *
 * Уверенность считает код по основанию и вердикту. Модель её не называет
 * никогда: иначе связь, найденную по одной строке пути, можно было бы
 * представить как установленную — просто попросив.
 */

/** Основание сопоставления и его потолок уверенности: сильнее признак — выше потолок. */
const CEILINGS: Record<RelationBasis, number> = {
  'route+method': 0.9,
  protocol: 0.7,
  'type-similarity': 0.5,
  'path-string': 0.25,
};

/** Маршруты одного файла: строка без литерала-адреса не даёт ничего. */
export function sitesOf(relPath: string, content: string): RouteSite[] {
  const lines = content.split('\n');

  return lines.flatMap((_line, index) => routeSitesOfBlock(relPath, lines, index));
}

/** Маршруты всего проекта: по ним ищется вторая сторона перехода. */
export function allSites(being: Being, store: SyncFileReader): Map<string, RouteSite[]> {
  const byPath = new Map<string, RouteSite[]>();

  for (const file of being.files) {
    const loaded = store.load(file);
    if (!loaded) continue;

    const sites = sitesOf(file.relPath, loaded.content);
    if (sites.length > 0) byPath.set(file.relPath, sites);
  }

  return byPath;
}

/** Сущности по файлам: маршрут привязывается к той, внутри которой он написан. */
export function entityIndex(
  representations: Map<string, FileRepresentation>,
): Map<string, EntityNode[]> {
  const byPath = new Map<string, EntityNode[]>();

  for (const representation of representations.values()) {
    for (const node of representation.nodes ?? []) {
      byPath.set(node.relPath, [...(byPath.get(node.relPath) ?? []), node]);
    }
  }

  return byPath;
}

/**
 * Сторона связи по строке маршрута.
 *
 * Если внутри маршрута нет объявленной сущности, адресом остаётся сама строка:
 * сказать «здесь» честнее, чем подставить ближайшую функцию, которая к переходу
 * отношения не имеет. Отсутствие сущности при этом помечается — уверенность
 * такой связи ниже, и причина названа.
 */
export function sideOf(
  relPath: string,
  line: number,
  index: Map<string, EntityNode[]>,
): { side: RelationSide; described: boolean } {
  const holder = (index.get(relPath) ?? []).find(
    (node) => line >= node.fromLine && line <= node.toLine,
  );

  if (!holder) {
    return {
      side: { name: relPath.split('/').pop() ?? relPath, relPath, fromLine: line, toLine: line },
      described: false,
    };
  }

  return {
    side: {
      name: holder.name,
      relPath: holder.relPath,
      fromLine: holder.fromLine,
      toLine: holder.toLine,
      declaration: holder.declaration,
    },
    described: true,
  };
}

/**
 * Утверждение о переходе: обе стороны названы, обе ссылки приложены.
 *
 * Формулировка строится из того, что действительно видно в строках, и это
 * не стилистика. Прежнее ««runChat» обращается к «startServer»» было ложным
 * по существу: маршрут объявлен внутри `startServer`, но `runChat` вызывает
 * не функцию `startServer`, а адрес. Критик такие утверждения отвергает —
 * и правильно, — а вместе с ними исчезал и настоящий переход: в базе
 * оказывалось ноль связей при том, что обе стороны были на месте.
 *
 * Цитата берётся с запасом: `method: 'POST'` в подробном `fetch` стоит
 * строкой ниже адреса, и по одной строке метод не подтверждается.
 */
export function claimOf(candidate: BoundaryCandidate): Claim {
  const call = candidate.from;
  const handler = candidate.to;

  return {
    statement:
      `Клиент в ${call.relPath} на строке ${call.line} отправляет запрос ${candidate.detail}. ` +
      `Обработчик этого маршрута объявлен в ${handler.relPath} на строке ${handler.line}.`,
    confidence: CEILINGS[candidate.basis],
    evidence: [windowOf(call), windowOf(handler)],
  };
}

/** Строки вокруг маршрута: метод и настройки запроса стоят рядом с адресом. */
function windowOf(site: RouteSite): Evidence {
  const BEFORE = 1;
  const AFTER = 3;

  return {
    relPath: site.relPath,
    fromLine: Math.max(1, site.line - BEFORE),
    toLine: site.line + AFTER,
  };
}

/** Основание уверенности словами: читатель видит, из чего сложилось число. */
function reasonsOf(candidate: BoundaryCandidate, described: boolean): string[] {
  const reasons = [`основание: ${candidate.detail}`];

  if (!described) reasons.push('обработчик не описан как сущность — адрес по строке');
  if (candidate.basis === 'path-string') reasons.push('совпала только строка пути');
  if (candidate.basis === 'type-similarity') reasons.push('метод запроса не подтверждён');

  return reasons;
}

/**
 * Уверенность по основанию, вердикту и полноте адресов.
 *
 * Понижать её вправе только эти три вещи. Повышаться она не может ни от чего:
 * иначе слабая связь, пройдя через пару пересказов, выглядела бы проверенной.
 */
export function confidenceOf(
  candidate: BoundaryCandidate,
  described: boolean,
  verdict: ClaimVerdict,
): { value: number; because: string[] } {
  const score = confidenceForBasis(candidate.basis, described, verdict);
  const because = reasonsOf(candidate, described);
  return { value: score.value, because: [...because, ...score.because] };
}

/** Единые потолки и ограничения проверки для переходов и узловых гипотез. */
export function confidenceForBasis(
  basis: RelationBasis,
  described: boolean,
  verdict: ClaimVerdict,
): { value: number; because: string[] } {
  const ceiling = CEILINGS[basis];
  const because: string[] = [];
  let value = described ? ceiling : Math.min(ceiling, 0.4);

  if (verdict.status === 'unverified') {
    value *= 0.5;
    because.push('проверка не состоялась');
  }

  if (verdict.status === 'insufficient_evidence') {
    value = Math.min(value, 0.4);
    because.push('оснований недостаточно');
  }

  return { value: Math.round(value * 100) / 100, because };
}

/** Мерж вердикта и адресов в готовую связь. */
function relationOf(
  candidate: BoundaryCandidate,
  sides: {
    from: { side: RelationSide; described: boolean };
    to: { side: RelationSide; described: boolean };
  },
  verdict: ClaimVerdict,
  hasHandler: boolean,
): CrossBoundaryRelation {
  const callerEvidence: Evidence = {
    relPath: candidate.from.relPath,
    fromLine: candidate.from.line,
    toLine: candidate.from.line,
  };

  return {
    from: sides.from.side,
    to: sides.to.side,
    match: { basis: candidate.basis, detail: candidate.detail },
    callerEvidence,
    ...(hasHandler
      ? {
          handlerEvidence: {
            relPath: candidate.to.relPath,
            fromLine: candidate.to.line,
            toLine: candidate.to.line,
          },
        }
      : {}),
    verdict,
    confidence: confidenceOf(candidate, sides.from.described && sides.to.described, verdict),
  };
}

/** Сколько переходов проверять смыслом: остальные останутся непроверенными. */
const MAX_TRACED = 40;

export type TracedBoundary = {
  relation: CrossBoundaryRelation;
  statement: string;
};

/** Готовый переход: адреса сторон, утверждение и вердикт в одном месте. */
type Prepared = {
  candidate: BoundaryCandidate;
  sides: {
    from: { side: RelationSide; described: boolean };
    to: { side: RelationSide; described: boolean };
  };
  claim: Claim;
};

/** Кандидаты, у которых обе стороны есть в документации, а файлы разные. */
function prepare(candidates: BoundaryCandidate[], index: Map<string, EntityNode[]>): Prepared[] {
  return candidates
    .filter((candidate) => candidate.from.relPath !== candidate.to.relPath)
    .map((candidate) => {
      const sides = {
        from: sideOf(candidate.from.relPath, candidate.from.line, index),
        to: sideOf(candidate.to.relPath, candidate.to.line, index),
      };

      return { candidate, sides, claim: claimOf(candidate) };
    });
}

/**
 * Проверка одного перехода: тот же путь, что у утверждений Инженера.
 *
 * Обе ссылки идут в одно утверждение намеренно. Проверять стороны порознь
 * значило бы получить два подтверждения о том, что строки существуют, —
 * и ни одного о том, что они об одном переходе.
 */
async function verify(
  author: AuthorContext,
  prepared: Prepared,
  being: Being,
  store: SyncFileReader,
): Promise<TracedBoundary> {
  const outcome = await verifyOneClaim(author, prepared.claim, being, store);

  return {
    relation: relationOf(prepared.candidate, prepared.sides, outcome.verdict, true),
    statement: prepared.claim.statement,
  };
}

/**
 * Переходы проекта, прошедшие проверку.
 *
 * Отвергнутое критиком не возвращается вовсе: связь, которую код не
 * подтвердил, в документацию не попадает — так же, как отвергнутое
 * утверждение. Непроверенное возвращается со статусом: про него известно,
 * что строки есть, и неизвестно, что они об одном переходе.
 */
export async function traceBoundaries(
  author: AuthorContext,
  deps: { being: Being; store: SyncFileReader; representations: Map<string, FileRepresentation> },
): Promise<TracedBoundary[]> {
  const sites = allSites(deps.being, deps.store);
  const calls = [...sites.values()].flat().filter((site) => site.kind === 'call');
  const handlers = [...sites.values()].flat().filter((site) => site.kind === 'handler');
  const index = entityIndex(deps.representations);
  const prepared = prepare(matchSites(calls, handlers), index).slice(0, MAX_TRACED);

  const results = await runPool(prepared, author.config.concurrency, (item) =>
    verify(author, item, deps.being, deps.store),
  );

  // Провал пула означает поломку самого пула: `verifyOneClaim` не бросает.
  // Такая связь остаётся непроверенной, а не исчезает молча.
  return results
    .map((result, position) =>
      result.ok ? result.value : failed(prepared[position]!, result.error),
    )
    .filter((item) => item.relation.verdict.status !== 'refuted');
}

/** Связь, чья проверка сорвалась: строки есть, подтверждения нет. */
function failed(prepared: Prepared, error: unknown): TracedBoundary {
  const reason = error instanceof Error ? error.message : String(error);
  const verdict: ClaimVerdict = { status: 'unverified', reason, checkedBy: 'critic' };

  return {
    relation: relationOf(prepared.candidate, prepared.sides, verdict, true),
    statement: prepared.claim.statement,
  };
}
