import type { RelationBasis } from '../../types';
import type { RouteSite } from './routes';

/**
 * SystemModel. Сопоставление сторон одного перехода.
 *
 * Здесь решается только одно: какие вызовы и какие обработчики говорят
 * об одном и том же маршруте. Уверенности и вердикта тут нет — их ставит
 * проверка, и ставит по основанию, названному здесь. Разделение намеренное:
 * сопоставление — это факт о строках, а «этому можно верить» — суждение,
 * и смешивать их значило бы позволить поиску назначать себе доверие.
 *
 * Порядок сопоставления — от сильного признака к слабому, и кандидат берётся
 * первым же совпавшим. Собирать все совпадения сразу нельзя: слабый признак
 * подобрал бы к сильному пару, которую тот вовсе не имел в виду.
 */

export type BoundaryCandidate = {
  from: RouteSite;
  to: RouteSite;
  basis: RelationBasis;
  detail: string;
};

const key = (site: RouteSite, withMethod: boolean): string => {
  const parts = [site.protocol, withMethod ? (site.method ?? '') : '', site.path];

  return parts.join(' ');
};

/** Основание, по которому две точки говорят об одном переходе, или ничего. */
function basisOf(
  call: RouteSite,
  handler: RouteSite,
): { basis: RelationBasis; detail: string } | undefined {
  if (call.protocol !== handler.protocol) return undefined;

  const sameMethod = call.method !== undefined && call.method === handler.method;

  if (sameMethod && call.path === handler.path) {
    return { basis: 'route+method', detail: `${handler.method} ${handler.path}` };
  }

  if (call.path !== handler.path) return undefined;

  const bothTypes = call.payloadType !== undefined && call.payloadType === handler.payloadType;
  if (bothTypes)
    return { basis: 'type-similarity', detail: `${handler.path} · ${handler.payloadType}` };

  if (call.protocol === 'websocket')
    return { basis: 'protocol', detail: `событие ${handler.path}` };

  return { basis: 'path-string', detail: handler.path };
}

/** Обработчики одного адреса: их может быть несколько, и тогда выбор не наш. */
function handlersFor(call: RouteSite, handlers: RouteSite[]): RouteSite[] {
  return handlers.filter((handler) => basisOf(call, handler) !== undefined);
}

/**
 * Пары «вызов — обработчик».
 *
 * Неоднозначный вызов не сопоставляется: два обработчика на один адрес —
 * это не повод выбрать один из них, а повод не утверждать переход вовсе.
 * Выбор по порядку в файле дал бы правдоподобную и произвольную связь.
 */
export function matchSites(calls: RouteSite[], handlers: RouteSite[]): BoundaryCandidate[] {
  const result: BoundaryCandidate[] = [];

  for (const call of calls) {
    const matched = handlersFor(call, handlers);
    if (matched.length !== 1) continue;

    const handler = matched[0]!;
    const basis = basisOf(call, handler);
    if (basis) result.push({ from: call, to: handler, ...basis });
  }

  return result;
}

/** Ключ сопоставления: по нему кандидаты группируются в один переход. */
export const boundaryKey = (candidate: BoundaryCandidate): string =>
  [key(candidate.from, true), key(candidate.to, true)].join(' -> ');
