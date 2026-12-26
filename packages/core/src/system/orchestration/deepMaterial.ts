import type { TokenBudget } from '@cognidoc/contracts';
import { inputTokensForAdaptation } from '../../llm/contextWindow';
import type { DeepSource } from '../nodeGraph/deepSources';

export type DeepBatch = { first: string; last: string; ids: string[]; text: string };

/** Не теряем хвост длинного объявления и не передаём автору весь файл.
 * Резерв оставлен под инструкции, сигнатуру и адрес центрального узла. */
export function deepBatches(
  sources: DeepSource[],
  window: number,
  budget?: TokenBudget,
  model?: string,
): DeepBatch[] {
  const inputTokens = inputTokensForAdaptation({ contextTokens: window, budget }, { model });
  const size = Number.isFinite(inputTokens)
    ? Math.min(12000, Math.max(1200, Math.floor(inputTokens * 2.5) - 4500))
    : 12000;
  const batches: DeepBatch[] = [];
  let batch: DeepBatch = { first: '', last: '', ids: [], text: '' };
  function flush() {
    if (batch.text) batches.push(batch);
    batch = { first: '', last: '', ids: [], text: '' };
  }
  for (const [index, { header, node, title, code }] of sources.entries()) {
    let rest =
      'N' + index + ' · ' + header + '\n' + code.replace(/^\s*(\d+)\|/gm, '[N' + index + ':$1]');
    if (batch.text && rest.length + batch.text.length + 2 > size) flush();
    while (rest.length > size) {
      const line = rest.lastIndexOf('\n', size);
      let end = line > size / 2 ? line + 1 : size;
      if (/[\uD800-\uDBFF]/.test(rest[end - 1]!)) end--;
      batches.push({ first: node.name, last: node.name, ids: [node.id], text: rest.slice(0, end) });
      rest = 'Продолжение ' + title.slice(0, 350) + '\n' + rest.slice(end);
    }
    batch.ids.push(node.id);
    batch.first ||= node.name;
    batch.last = node.name;
    batch.text += (batch.text ? '\n\n' : '') + rest;
  }
  flush();
  return batches;
}

export function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  const half = Math.floor((max - 18) / 2);
  return text.slice(0, half) + '\n[… пропуск …]\n' + text.slice(-half);
}
