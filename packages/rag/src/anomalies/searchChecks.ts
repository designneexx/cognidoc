import type { AnomalySearchStep, AnomalySignal, AtomicNode } from '@cognidoc/contracts';
import { z } from 'zod';
import { Citations } from '../chat/citations';
import type { GraphSnapshot } from './catalog';
import { manualSignal } from './sources';

export type Fragment = {
  node: AtomicNode;
  text: string;
  start: number;
  partial: boolean;
  shown: string;
};

const evidence = z.object({
  source: z.string(),
  quote: z.string().trim().min(6).max(500),
});
const observation = evidence.extend({
  status: z.enum(['supported', 'refuted', 'unknown']),
  statement: z.string().trim().min(3).max(360),
  reason: z.string().trim().min(3).max(460),
});
const finding = evidence.extend({
  condition: z.string().trim().min(3).max(340),
  risk: z.string().trim().min(3).max(460),
  check: z.string().trim().min(3).max(360),
  alternative: z.string().trim().max(360).optional(),
});
export const response = z.object({
  findings: z.array(z.unknown()).max(12),
  checks: z.array(z.unknown()).max(6).default([]),
  read: z.array(z.string().max(1024)).max(12).default([]),
});

/** Сверяем одну непрерывную цитату именно с показанной частью исходника. */
function verify(fragment: Fragment | undefined, data: z.infer<typeof evidence>, prose: string) {
  if (!fragment?.shown) return 'В запросе нет такого фрагмента кода.';
  const { node, shown, start } = fragment;
  const { quote, source } = data;
  const offset = shown.indexOf(quote);
  if (offset < 0 || !fragment.text.startsWith(shown))
    return 'Цитата отсутствует в показанном фрагменте.';
  if (shown.indexOf(quote, offset + 1) >= 0)
    return 'Цитата повторяется. Нельзя однозначно указать строки.';
  const references = new Citations();
  references.local([{ path: node.relPath, raw: shown, rendered: shown, first: start }], shown);
  if (references.check(prose).rejected) return 'В тексте есть ссылка вне показанного фрагмента.';
  const fromLine = start + shown.slice(0, offset).split('\n').length - 1;
  const toLine = fromLine + quote.split('\n').length - 1;
  if (toLine > node.toLine) return 'Цитата выходит за границы узла.';
  return { source, quote, fromLine, toLine };
}

export function searchChecks(
  doc: GraphSnapshot,
  fragments: Map<string, Fragment>,
  result: z.infer<typeof response>,
  step: AnomalySearchStep,
) {
  const signals = new Map<string, AnomalySignal>();
  const { checks } = step;
  function reject(title: string, reason: string, proposal?: string) {
    // Не тиражируем ссылки на выдуманные файлы и строки в тексте отказа.
    const statement = proposal && !new Citations().check(proposal).rejected ? proposal : title;
    checks.push({ status: 'rejected', statement, reason });
  }
  for (const [i, row] of result.checks.entries()) {
    const parsed = observation.safeParse(row);
    const title = 'Наблюдение ' + (i + 1);
    if (!parsed.success) {
      reject(title, 'Не удалось разобрать оценку или цитату.');
      continue;
    }
    const { status, statement, reason, source } = parsed.data;
    const proof = verify(fragments.get(source), parsed.data, statement + '\n' + reason);
    if (typeof proof === 'string') {
      reject(title, proof, statement);
      continue;
    }
    const same = checks.find((c) => c.evidence && c.statement === statement);
    if (!same) checks.push({ status, statement, reason, evidence: proof });
    else if (same.status !== status) {
      same.status = 'unknown';
      same.reason = 'Оценки этого наблюдения противоречат друг другу.';
    }
  }
  for (const [i, row] of result.findings.entries()) {
    const parsed = finding.safeParse(row);
    const title = 'Гипотеза ' + (i + 1);
    if (!parsed.success) {
      reject(title, 'Не удалось разобрать гипотезу или цитату.');
      continue;
    }
    const { quote, condition, risk, alternative, check, source } = parsed.data;
    const fragment = fragments.get(source);
    const proof = verify(fragment, parsed.data, [condition, risk, alternative, check].join('\n'));
    if (typeof proof === 'string') {
      reject(title, proof, condition + ' — ' + risk);
      continue;
    }
    const node = fragment!.node;
    const candidate = manualSignal(doc.graph, node.id);
    if (!candidate || signals.has(candidate.id) || signals.size >= 3) {
      reject(
        title,
        !candidate
          ? 'Узел недоступен.'
          : signals.has(candidate.id)
            ? 'Для узла уже выбрана гипотеза.'
            : 'На один ответ доступно три гипотезы.',
        condition + ' — ' + risk,
      );
      continue;
    }
    const statement = condition + ' — ' + risk;
    checks.push({ status: 'hypothesis', statement, reason: check, evidence: proof });
    signals.set(candidate.id, {
      ...candidate,
      title: node.name + ' · ' + risk,
      observation: statement,
      alternatives: alternative ? [alternative] : [],
      missing: [check],
      evidence: [
        {
          ...candidate.evidence[0]!,
          fromLine: proof.fromLine,
          toLine: proof.toLine,
          excerpt: quote,
        },
      ],
    });
  }
  return [...signals.values()];
}
