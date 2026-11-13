import { describe, expect, it } from 'vitest';
import { matchSites } from '../system/graph/boundary';
import type { RouteSite } from '../system/graph/routes';
import { confidenceOf } from '../system/orchestration/run/boundary';

/**
 * Сопоставление сторон и уверенность в ней.
 *
 * Проверяется главное свойство: слабое основание не выдаёт себя за сильное.
 * Связь, найденная по одной строке пути, остаётся неуверенной на любом пути
 * через код — и когда её сопоставили, и когда посчитали её уверенность.
 */

const site = (
  overrides: Partial<RouteSite> & { path: string; kind: 'call' | 'handler' },
): RouteSite => ({
  relPath: overrides.kind === 'call' ? 'web/chat.ts' : 'server.ts',
  protocol: 'http',
  line: 10,
  text: '',
  ...overrides,
});

const call = (path: string, method?: string): RouteSite =>
  site({ path, kind: 'call', ...(method ? { method } : {}) });

const handler = (path: string, method?: string): RouteSite =>
  site({ path, kind: 'handler', ...(method ? { method } : {}) });

const verdict = (status: 'supported' | 'unverified' | 'insufficient_evidence' | 'refuted') => ({
  status,
  reason: '',
  checkedBy: 'critic' as const,
});

describe('сопоставление сторон перехода', () => {
  it('совпадение маршрута и метода — сильнейшее основание', () => {
    const [matched] = matchSites([call('/api/chat', 'POST')], [handler('/api/chat', 'POST')]);

    expect(matched?.basis).toBe('route+method');
    expect(matched?.detail).toBe('POST /api/chat');
  });

  it('без метода остаётся совпадение одной строки пути', () => {
    const [matched] = matchSites([call('/api/chat')], [handler('/api/chat', 'POST')]);

    expect(matched?.basis).toBe('path-string');
  });

  it('два обработчика на один адрес — не повод выбрать один', () => {
    const matched = matchSites(
      [call('/api/chat', 'POST')],
      [handler('/api/chat', 'POST'), handler('/api/chat', 'POST')],
    );

    expect(matched).toEqual([]);
  });

  it('разные пути не сопоставляются вовсе', () => {
    expect(matchSites([call('/api/chat')], [handler('/api/plan')])).toEqual([]);
  });

  it('http и сокет не смешиваются', () => {
    const ws = site({ path: '/api/chat', kind: 'handler', protocol: 'websocket' });

    expect(matchSites([call('/api/chat')], [ws])).toEqual([]);
  });
});

describe('уверенность в переходе', () => {
  const strong = {
    from: call('/api/chat', 'POST'),
    to: handler('/api/chat', 'POST'),
    basis: 'route+method' as const,
    detail: '',
  };
  const weak = {
    from: call('/api/chat'),
    to: handler('/api/chat'),
    basis: 'path-string' as const,
    detail: '',
  };

  it('подтверждённая сильная связь остаётся в пределах основания', () => {
    const confidence = confidenceOf(strong, true, verdict('supported'));

    expect(confidence.value).toBe(0.9);
  });

  it('совпадение одной строки пути даёт низкую уверенность', () => {
    const confidence = confidenceOf(weak, true, verdict('supported'));

    expect(confidence.value).toBeLessThanOrEqual(0.25);
    expect(confidence.because).toContain('совпала только строка пути');
  });

  it('непроверенная связь не может быть уверенной', () => {
    const confidence = confidenceOf(strong, true, verdict('unverified'));

    expect(confidence.value).toBeLessThanOrEqual(0.45);
    expect(confidence.because).toContain('проверка не состоялась');
  });

  it('неописанный конец связи понижает уверенность', () => {
    expect(confidenceOf(strong, false, verdict('supported')).value).toBeLessThan(0.9);
  });
});
