import type { AtomicNode, NodeDocument, NodeHypothesis } from '@cognidoc/contracts';
import { verifyOneClaim } from '../../authors/critic';
import { nodeResolver, nodeSpec, type NodeStudy } from '../../authors/nodeGraph';
import { consultOrFallback } from '../../authors/types';
import type { OpenQuestion } from '../../types';
import { identifiersIn } from '../being/symbolIndex';
import { canAfford } from '../orchestration/convergence';
import type { RunContext } from '../orchestration/run/context';
import { address, excerpt, fingerprint, promptFor, type Context } from './context';
import { proposedRelation } from './relations';

export type StudyResult = {
  document?: NodeDocument;
  proposals: NodeHypothesis[];
  iterations: number;
  stop: string;
  limited?: boolean;
};

function pending(
  questions: OpenQuestion[],
  seen: Set<string>,
  open: Set<string>,
  limit: number,
): OpenQuestion[] {
  const selected: OpenQuestion[] = [];
  for (const item of questions) {
    const key = item.question
      .trim()
      .toLowerCase()
      .replace(/[\s?]+/g, ' ');
    if (!key.trim() || seen.has(key.trim())) continue;
    seen.add(key.trim());
    open.add(item.question);
    if (selected.length < limit) selected.push(item);
  }
  return selected;
}

async function candidates(
  run: RunContext,
  ctx: Context,
  node: AtomicNode,
  frontier: AtomicNode[],
  questions: OpenQuestion[],
  seen: Set<string>,
) {
  const found = new Map<string, AtomicNode>();
  function add(item: AtomicNode) {
    if (
      seen.has(item.id) ||
      !ctx.snippets.has(item.id) ||
      (item.kind === 'файл' && ctx.containers.has(item.id))
    )
      return;
    if (found.size < 8) found.set(item.id, item);
  }
  const names = questions.flatMap((q) => [...(q.candidates ?? []), ...identifiersIn(q.question)]);
  for (const term of names) (ctx.byName.get(term) ?? []).forEach(add);
  for (const current of frontier) {
    for (const next of ctx.neighbours.get(current.id) ?? []) add(next.node);
  }
  if (!found.size && run.ports.search) {
    // Результаты внешнего индекса используются только как адреса для перепроверки.
    const hints = await run.ports.search
      .search({
        reason: 'open-questions',
        componentFiles: [node.relPath],
        componentPurpose: node.declaration,
        questions: questions.map((q) => q.question),
        limit: 4,
      })
      .catch(() => []);
    for (const hit of hints) {
      if (!hit.relPath) continue;
      for (const candidate of ctx.byName.get(hit.relPath) ?? []) {
        if (candidate.external || candidate.relPath !== hit.relPath) continue;
        if (
          !hit.fromLine ||
          (hit.fromLine <= candidate.toLine && (hit.toLine ?? hit.fromLine) >= candidate.fromLine)
        )
          add(candidate);
      }
    }
  }
  return [...found.values()];
}

function fallback(node: AtomicNode): NodeDocument {
  return {
    id: node.id,
    source: 'structure',
    sources: [node.id],
    significance: 'standalone',
    description:
      node.kind + ' ' + (node.owner ? node.owner + '.' : '') + node.name + '. ' + node.declaration,
    questions: ['Поведение не проверено моделью.'],
  };
}

export async function study(run: RunContext, ctx: Context, node: AtomicNode): Promise<StudyResult> {
  const result: StudyResult = { proposals: [], iterations: 0, stop: 'complete' };
  const options = run.config.nodeOptions;
  const fast = run.config.mode === 'fast';
  const depth = options?.maxDepth ?? (fast ? 1 : 2);
  const iterations = options?.maxIterations ?? (fast ? 1 : run.config.engineerIterationLimit);
  if (run.config.dryRun || !canAfford(run.budget, 1) || !ctx.snippets.get(node.id)?.trim()) {
    return {
      ...result,
      document: fallback(node),
      stop: run.config.dryRun ? 'dry' : !canAfford(run.budget, 1) ? 'budget' : 'no-source',
    };
  }
  const prompt = promptFor(run, node, ctx);
  const initial = await consultOrFallback(
    run.author,
    nodeSpec,
    prompt,
    undefined as NodeStudy | undefined,
  );
  if (!initial) return { ...result, document: fallback(node), stop: 'failed' };
  if (initial.significance === 'omit' && !options?.documentAll)
    return { ...result, stop: 'omitted' };
  const document: NodeDocument = {
    id: node.id,
    source: initial.description.trim() ? 'model' : 'structure',
    significance:
      initial.significance === 'standalone' || options?.documentAll ? 'standalone' : 'context',
    description: initial.description.trim() || node.declaration,
    sources: prompt.sources,
    questions: [],
  };
  result.document = document;
  if (document.significance === 'context') document.contextOf = node.parentId;
  if (prompt.limited) {
    document.questions.push('Описание ограничено показанными фрагментами узла.');
    result.limited = true;
  }
  const asked = new Set<string>();
  const visited = new Set([node.id]);
  let frontier = [node];
  const open = new Set<string>();
  let work = pending(initial.questions, asked, open, run.config.resolveQuestionLimit);
  const own = excerpt(node, ctx, run.config.chunkChars);
  while (work.length) {
    if (result.iterations >= depth || result.iterations >= iterations) {
      result.stop = 'limit';
      break;
    }
    if (!canAfford(run.budget, 1)) {
      result.stop = 'budget';
      break;
    }
    frontier = await candidates(run, ctx, node, frontier, work, visited);
    if (!frontier.length) {
      result.stop = 'no-new-evidence';
      break;
    }
    result.iterations++;
    frontier.forEach((part) => visited.add(part.id));
    const excerpts = frontier.map((part) =>
      excerpt(part, ctx, Math.min(3000, run.config.chunkChars)),
    );
    const materials = {
      excerpts,
      usages: [],
      dependencies: [],
      dependents: [],
      externals: [],
      unknownNames: [],
      context: [],
    };
    const source = address(node) + '\n' + own.text;
    const external = await run.ports.questions
      ?.resolve({
        ...materials,
        componentFiles: [node.relPath],
        purpose: document.description,
        source,
        questions: work.map((q) => ({
          question: q.question,
          candidates: (q.candidates ?? []).filter((name) => ctx.byName.has(name)),
        })),
      })
      .catch(() => undefined);
    const answer = external
      ? { answers: external, questions: [], proposals: [] }
      : await consultOrFallback(
          run.author,
          nodeResolver,
          {
            relPaths: [node.relPath],
            purpose: document.description,
            questions: work.map((q) => q.question),
            source,
            fingerprint: fingerprint(run, [node, ...frontier]),
            materials,
          },
          { answers: [], questions: [], proposals: [] },
        );
    let gained = false;
    for (const proposal of answer.proposals.slice(0, run.config.resolveQuestionLimit)) {
      if (
        !excerpts.some(
          (e) =>
            e.id === proposal.to && e.fromLine <= proposal.toLine && proposal.toLine <= e.toLine,
        ) ||
        proposal.fromLine > own.toLine
      )
        continue;
      const edge = proposedRelation({ ...proposal, from: node.id }, ctx.byId, ctx.snippets, [
        ...ctx.hypotheses,
        ...result.proposals,
      ]);
      if (edge && !result.proposals.some((e) => e.id === edge.id)) {
        result.proposals.push(edge);
        gained = true;
      }
    }
    // Даже существующая строка не годится, если она не передавалась Разрешителю.
    for (const response of answer.answers) {
      if (
        !work.some((q) => q.question === response.question) ||
        !open.has(response.question) ||
        !response.answered ||
        !response.answer.trim() ||
        !response.evidence.length ||
        !canAfford(run.budget, 1)
      )
        continue;
      const refs = response.evidence.map((e) =>
        [own, ...excerpts].find(
          (range) =>
            range.relPath === e.relPath &&
            !ctx.byId.get(range.id)?.external &&
            Number.isInteger(e.fromLine) &&
            Number.isInteger(e.toLine) &&
            e.fromLine <= e.toLine &&
            e.fromLine >= range.fromLine &&
            e.toLine <= range.toLine,
        ),
      );
      if (refs.some((ref) => !ref)) continue;
      const { verdict } = await verifyOneClaim(
        run.author,
        {
          statement: response.answer,
          confidence: 0,
          evidence: response.evidence,
        },
        run.being,
        run.store,
        false,
      );
      if (verdict.status !== 'supported') continue;
      open.delete(response.question);
      const sources = [...new Set(refs.map((ref) => ref!.id))];
      (document.answers ??= []).push({
        question: response.question,
        answer: response.answer,
        sources,
        evidence: response.evidence,
      });
      gained = true;
    }
    const next = pending(answer.questions, asked, open, run.config.resolveQuestionLimit);
    if (!gained) {
      result.stop = 'no-progress';
      break;
    }
    if (!next.length && open.size) result.stop = 'unresolved';
    work = next;
  }
  document.questions.push(...open);
  return result;
}
