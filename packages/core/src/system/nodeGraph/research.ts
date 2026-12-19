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
import { usageContext } from './usage';

export type StudyResult = {
  document?: NodeDocument;
  proposals: NodeHypothesis[];
  iterations: number;
  stop: string;
  limited?: boolean;
  contextChars?: number;
  contextLimited?: boolean;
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
  const limit = run.config.mode === 'fast' ? 3 : 8;
  function add(item: AtomicNode) {
    if (
      seen.has(item.id) ||
      item.role === 'excluded' ||
      ctx.moduleSyntax?.has(item.id) ||
      (item.test && !node.test) ||
      !ctx.snippets.has(item.id) ||
      (item.kind === 'файл' && ctx.containers.has(item.id))
    )
      return false;
    if (found.size < limit) found.set(item.id, item);
    return true;
  }
  // Для адресных вопросов не расходуем окно на остальных соседей.
  let targeted = true;
  for (const q of questions) {
    let matched = false;
    for (const name of q.candidates ?? []) {
      for (const item of ctx.byName.get(name) ?? []) if (add(item)) matched = true;
    }
    if (!matched) {
      targeted = false;
      for (const term of identifiersIn(q.question)) {
        const hits = ctx.byName.get(term);
        if (hits?.length === 1) add(hits[0]);
      }
    }
  }
  if (targeted) return [...found.values()];
  for (const current of frontier) {
    const links = ctx.neighbours.get(current.id) ?? [];
    // Сначала вызовы и потребители, затем типы и прочие ссылки.
    for (const link of links) {
      if (found.size >= limit) break;
      if (link.edge.kind === 'calls') add(link.node);
    }
    const tryId = (id: string) => {
      const other = ctx.byId.get(id);
      if (other) add(other);
    };
    for (const edge of ctx.unresolved.get(current.id) ?? []) edge.candidates?.forEach(tryId);
    for (const edge of ctx.interactions.get(current.id) ?? []) {
      if (edge.to) tryId(edge.from === current.id ? edge.to : edge.from);
      edge.candidates?.forEach(tryId);
    }
    for (const link of links) {
      if (found.size >= limit) break;
      if (link.edge.kind !== 'calls') add(link.node);
    }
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
  result.contextChars = prompt.context.join('\n').length;
  result.contextLimited = prompt.contextLimited || prompt.limited || node.incomplete;
  let incomplete = false;
  const initial = await consultOrFallback(
    {
      ...run.author,
      onFailure(role, error) {
        // После сокращения промпта нельзя гарантировать, что автор видел все связи.
        incomplete = true;
        run.author.onFailure?.(role, error);
      },
    },
    nodeSpec,
    prompt,
    undefined as NodeStudy | undefined,
  );
  if (incomplete) result.contextLimited = true;
  if (!initial) return { ...result, document: fallback(node), stop: 'failed' };
  if (initial.significance === 'omit' && !options?.documentAll)
    return { ...result, stop: 'omitted' };
  const document: NodeDocument = {
    id: node.id,
    source: initial.description.trim() ? 'model' : 'structure',
    significance:
      initial.significance === 'standalone' || options?.documentAll ? 'standalone' : 'context',
    description: initial.description.trim() || node.declaration,
    sources: [...prompt.sources],
    ...(result.contextLimited ? { contextLimited: true } : {}),
    questions: [],
  };
  result.document = document;
  const scenario = initial.scenario;
  if (scenario?.text.trim()) {
    if (
      !incomplete &&
      scenario.nodeIds.some((id) => prompt.consumers.includes(id)) &&
      scenario.nodeIds.every((id) => prompt.related.includes(id))
    ) {
      if (!document.description.includes(scenario.text.trim()))
        document.description += ' ' + scenario.text.trim();
    } else {
      document.questions.push(
        'Сценарий использования требует подтверждения по коду связанных узлов.',
      );
    }
  }
  if (document.significance === 'context') document.contextOf = node.parentId;
  if (prompt.limited || incomplete) {
    document.questions.push('Описание ограничено показанными фрагментами узла.');
    result.limited = true;
  }
  const asked = new Set<string>();
  const visited = new Set([node.id]);
  let frontier = [node];
  const open = new Set<string>();
  // В fast уточняем в первую очередь один вопрос с проверяемым адресом.
  // Остальные сохраняем открытыми, без отдельных вызовов Критика.
  const followUp = (questions: OpenQuestion[]) => {
    if (!fast) return pending(questions, asked, open, run.config.resolveQuestionLimit);
    const addressed = (q: OpenQuestion) =>
      Number(
        q.candidates?.some((name) =>
          ctx.byName
            .get(name)
            ?.some(
              (item) =>
                !visited.has(item.id) &&
                !item.test &&
                item.role !== 'excluded' &&
                !ctx.moduleSyntax?.has(item.id),
            ),
        ) ?? false,
      );
    const ordered = [...questions].sort((a, b) => addressed(b) - addressed(a));
    return pending(ordered, asked, open, Math.min(1, run.config.resolveQuestionLimit));
  };
  let work = followUp(initial.questions);
  let own: ReturnType<typeof excerpt> | undefined;
  while (work.length) {
    if (result.iterations >= depth || result.iterations >= iterations) {
      result.stop = 'limit';
      break;
    }
    if (!canAfford(run.budget, 1)) {
      result.stop = 'budget';
      break;
    }
    const previous = frontier;
    frontier = await candidates(run, ctx, node, previous, work, visited);
    if (!frontier.length) {
      result.stop = 'no-new-evidence';
      break;
    }
    result.iterations++;
    own ??= excerpt(node, ctx, run.config.chunkChars);
    frontier.forEach((part) => visited.add(part.id));
    const sites = previous
      .flatMap((current) =>
        (ctx.neighbours.get(current.id) ?? []).flatMap((link) => {
          if (!link.incoming || !frontier.includes(link.node)) return [];
          return usageContext(link.edge, link.node, ctx).map((site) => ({
            ...site,
            id: link.node.id,
            relPath: link.node.relPath,
            name: current.name,
          }));
        }),
      )
      .slice(0, run.config.inquiryUsageLimit);
    const excerpts = frontier.map((part) => {
      const site = sites.find((item) => item.id === part.id);
      return excerpt(part, ctx, Math.min(3000, run.config.chunkChars), site?.line);
    });
    // Строка использования может быть далеко от вызова. Вне фрагмента
    // разрешаем сослаться только на отдельную цитату, показанную без обрезки.
    const visible = [
      own,
      ...excerpts,
      ...sites.flatMap(({ id, line, relPath, text }) => {
        const caller = ctx.byId.get(id)!;
        return ctx.rows(id)[line - caller.fromLine]?.trim() === text
          ? [{ id, relPath, fromLine: line, toLine: line }]
          : [];
      }),
    ];
    const materials = {
      excerpts,
      usages: sites.map(({ name, relPath, line, text }) => ({ name, relPath, line, text })),
      dependencies: [],
      dependents: [],
      externals: [],
      unknownNames: [],
      context: prompt.context
        .slice(0, 6)
        .map((text) => ({ source: 'Контекст узла, проверь по цитатам', text })),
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
        visible.find(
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
      document.sources = [...new Set([...document.sources, ...sources])];
      const addition = response.answer.trim();
      if (!document.description.includes(addition)) document.description += ' ' + addition;
      (document.answers ??= []).push({
        question: response.question,
        answer: response.answer,
        sources,
        evidence: response.evidence,
      });
      gained = true;
    }
    const next = followUp(answer.questions);
    if (!gained) {
      result.stop = 'no-progress';
      break;
    }
    if (!next.length && open.size) result.stop = 'unresolved';
    work = next;
  }
  document.questions.push(...open);
  if (!prompt.consumers.length && !document.answers?.length && !document.questions.length)
    document.questions.push('По доступным сведениям конкретный потребитель узла не установлен.');
  return result;
}
