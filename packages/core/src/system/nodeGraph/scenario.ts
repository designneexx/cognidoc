import type { AtomicNode, NodeHypothesis } from '@cognidoc/contracts';
import type { RunContext } from '../orchestration/run/context';
import type { Context, Neighbour } from './context';
import { usageContext } from './usage';

function short(text: string, limit: number): string {
  const value = text.trim().replace(/\s+/g, ' ');
  return value.length > limit ? value.slice(0, limit - 1) + '…' : value;
}

function label(n: AtomicNode) {
  const name = n.owner ? n.owner + '.' + n.name : n.name;
  return short(name, 100) + ' [' + n.id + '] ' + n.relPath + ':' + n.fromLine;
}

function numbered(lines: { line: number; text: string }[]) {
  return lines.map((item) => item.line + ' | ' + short(item.text, 180)).join('\n');
}

/** Несколько операций и возвратов. Это цитаты для разбора, а не вывод о потоке данных. */
function operations(node: AtomicNode, ctx: Context, limit: number) {
  if (node.kind === 'файл' || node.kind === 'настройка') return '';
  const rows = ctx.rows(node.id);
  const selected: { line: number; text: string }[] = [];
  for (let i = 0; i < rows.length && selected.length < limit; i++) {
    const text = rows[i].trim();
    if (!text || /^(?:\/\/|\/\*|\*|#)/.test(text)) continue;
    // У составного результата важны поля, сама открывающая скобка ничего не объясняет.
    if (/^return\s*(?:\[|\{|\()\s*$/.test(text)) continue;
    if (
      !/\b(?:return|throw|await|yield|raise|emit|send|write|publish|save)\b|[?.]\w+\s*\(|\w+\s*[:=]\s*[\w$]+[?.]/.test(
        text,
      )
    )
      continue;
    selected.push({ line: node.fromLine + i, text });
  }
  return numbered(selected);
}

function facts(node: AtomicNode, ctx: Context) {
  const comment = ctx.module?.(node).comment;
  const doc = ctx.known.get(node.id);
  // Не втягиваем всю транзитивную историю соседа и не теряем адреса его источников.
  const usable =
    doc?.source === 'model' &&
    doc.sources.length <= 10 &&
    !doc.sources.some((id) => ctx.byId.get(id)?.external);
  const lines = [short(node.declaration, 200)];
  if (comment) lines.push('Комментарий — ' + short(comment, 220));
  if (usable) lines.push('По разбору соседа, проверь по коду — ' + short(doc.description, 300));
  return { lines, sources: usable ? doc.sources : [] };
}

function hypothesisHint(edge: NodeHypothesis, ctx: Context) {
  const endpoint = (id: string) => {
    const node = ctx.byId.get(id);
    return node ? node.projectId + '/' + label(node) : id;
  };
  const evidence = [
    ...edge.evidence.filter((e) => e.direction === 'contradict'),
    ...edge.evidence.filter((e) => e.direction === 'support'),
  ].slice(0, 3);
  const candidates = (edge.candidates ?? []).slice(0, 2);
  const lines = [
    'Гипотеза ' +
      edge.type +
      ' [' +
      edge.status +
      ', confidence=' +
      edge.confidence +
      '] ' +
      short(edge.detail, 160),
    endpoint(edge.from) + ' → ' + (edge.to ? endpoint(edge.to) : 'цель не установлена'),
    ...candidates.map((id) => 'Возможный адресат — ' + endpoint(id)),
    ...evidence.map((e) =>
      [
        e.direction === 'support' ? 'за' : 'против',
        e.projectId + '/' + e.relPath + ':' + e.fromLine,
        e.method,
        e.reliability,
        short(e.excerpt, 144),
      ].join(' '),
    ),
    short(edge.verdict?.reason ?? edge.reasons[0] ?? '', 150),
  ];
  return {
    lines,
    sources: [
      edge.from,
      ...(edge.to ? [edge.to] : []),
      ...candidates,
      ...evidence.map((e) => e.nodeId),
    ],
  };
}

const rank = { calls: 0, extends: 1, implements: 1, uses: 2, imports: 3, exports: 3, contains: 4 };

/** Отбираем обе стороны отдельно, чтобы множество usages не вытеснило потребителя или зависимость. */
export function immediate(links: Neighbour[], incoming: boolean, ctx: Context): Neighbour[] {
  const seen = new Set<string>();
  const weight = ({ edge, node }: Neighbour) =>
    (ctx.forwards?.has(edge) ? 6 : ctx.usageLines?.has(edge) ? 3 : 0) +
    Number(node.role === 'primary') +
    Number(ctx.known.has(node.id));
  return links
    .filter(({ incoming: reverse, edge }) => reverse === incoming && rank[edge.kind] < 3)
    .sort((a, b) => rank[a.edge.kind] - rank[b.edge.kind] || weight(b) - weight(a))
    .filter(({ node }) => {
      if (seen.has(node.id)) return false;
      seen.add(node.id);
      return true;
    });
}

/** Следуем только по установленным переходам. Не приписываем другому вызову в той же функции использование результата. */
function continuation(origin: AtomicNode, link: Neighbour, ctx: Context) {
  const links = ctx.neighbours.get(link.node.id) ?? [];
  const choices = links.filter((next) => next.node.id !== origin.id && next.edge.kind === 'calls');
  const forwarded = ctx.forwards?.get(link.edge);
  const transfer = choices.find((next) => !next.incoming && forwarded?.includes(next.edge));
  if (transfer) return transfer;
  // Следующий потребитель важен и для обёрток, которые сами возвращают результат вызова.
  return choices.find((next) => next.incoming);
}

function conciseCode(node: AtomicNode, ctx: Context, limit: number) {
  const raw = ctx.snippets.get(node.id);
  if (raw && raw.length <= limit && !node.test && !node.external && node.kind !== 'файл')
    return raw.trim() === node.declaration.trim() ? '' : raw.trim();
  return operations(node, ctx, 2);
}

export function scenarioContext(
  run: Pick<RunContext, 'config'>,
  node: AtomicNode,
  ctx: Context,
): {
  context: string[];
  sources: string[];
  related: string[];
  consumers: string[];
  contextLimited: boolean;
} {
  const fast = run.config.mode === 'fast';
  let remaining = fast ? 5200 : 9500;
  const context: string[] = [];
  let contextLimited = false;
  const sources = new Set([node.id]);
  const related = new Set<string>();
  const add = (lines: string[], ids: string[] = []) => {
    const text = lines.filter(Boolean).join('\n');
    if (!text) return false;
    if (text.length > remaining) {
      contextLimited = true;
      return false;
    }
    context.push(text);
    remaining -= text.length + 1;
    for (const id of ids) if (ctx.byId.has(id)) sources.add(id);
    return true;
  };
  const local = ctx.module?.(node);
  add([
    'Объявление — ' + short(node.declaration, 300),
    ...(local?.comment ? ['Комментарий — ' + short(local.comment, 400)] : []),
  ]);
  if (local) add(local.lines, local.sources);
  const component = ctx.topology.get(node.relPath);
  if (component)
    add([
      'Слой графа импортов ' +
        component.layer +
        (component.cycle ? ', модуль участвует в цикле' : ''),
    ]);
  const owner = node.parentId && ctx.byId.get(node.parentId);
  if (owner && owner.kind !== 'файл')
    add(['Владелец — ' + label(owner) + ' ' + short(owner.declaration, 160)], [owner.id]);

  const links = ctx.neighbours.get(node.id) ?? [];
  const callers = immediate(links, true, ctx);
  const dependencies = immediate(links, false, ctx);
  const contract = ['тип', 'интерфейс', 'класс'].includes(node.kind);
  const incoming = callers.slice(0, (fast ? 2 : 4) + Number(contract));
  const outgoing = dependencies.slice(0, fast ? 3 : 5);
  const tests = ctx.tests?.links.get(node.id) ?? [];
  const sample = tests.slice(0, fast ? 1 : 3);
  const unresolved = ctx.unresolved.get(node.id) ?? [];
  if (
    callers.length > incoming.length ||
    dependencies.length > outgoing.length ||
    tests.length > sample.length
  ) {
    add([
      `Всего подтверждённых потребителей ${callers.length}, зависимостей ${dependencies.length}, тестовых связей ${tests.length}. Далее выборка.`,
    ]);
    contextLimited = true;
  }
  if (unresolved.length) contextLimited = true;
  const members = ctx.members.get(node.id);
  if (members?.length) {
    const visible = members.slice(0, fast ? 6 : 12);
    if (members.length > visible.length) contextLimited = true;
    add([
      `В составе узла ${members.length} деталей. Учитывай их в общем описании. ` +
        visible.map((m) => short(m.name, 50)).join(', ') +
        (members.length > visible.length ? '…' : ''),
    ]);
  }
  const extra: { lines: string[]; sources: string[]; id: string }[] = [];
  const second = new Set<string>();
  const used = new Set<string>();
  const direct = (link: Neighbour) => {
    const { node: other, incoming, edge } = link;
    const caller = incoming ? other : node;
    const sites = incoming ? usageContext(edge, caller, ctx) : [];
    const description = facts(other, ctx);
    const lines = [
      (incoming ? 'Потребитель' : 'Зависимость') + ' (' + edge.kind + ') ' + label(other),
      ...description.lines,
      incoming
        ? 'Место использования и связанные строки в ' +
          caller.relPath +
          '\n' +
          numbered(sites.slice(0, 4))
        : 'В узле на строке ' + edge.line + ' — ' + short(edge.reference, 100),
      !incoming && !description.sources.length ? conciseCode(other, ctx, fast ? 260 : 520) : '',
    ];
    if (!add(lines, [other.id, ...description.sources])) return;
    related.add(other.id);
    if (incoming) used.add(other.id);
    if (!incoming || !sites.length || run.config.nodeOptions?.maxDepth === 0 || second.size >= 2)
      return;
    const next = continuation(node, link, ctx);
    if (!next || second.has(next.node.id)) return;
    second.add(next.node.id);
    const target = next.node;
    const view = facts(target, ctx);
    extra.push({
      id: target.id,
      lines: [
        'Второй шаг, проверь назначение по строкам — ' +
          (next.incoming
            ? target.name + ' вызывает ' + other.name
            : other.name + ' вызывает ' + target.name) +
          ' на строке ' +
          next.edge.line,
        label(target),
        ...view.lines,
        next.incoming
          ? numbered(usageContext(next.edge, target, ctx).slice(0, 3))
          : operations(target, ctx, 6),
      ],
      sources: [target.id, ...view.sources],
    });
  };
  // Сначала по одному содержательному примеру с каждой стороны, затем углубление и остальные связи.
  if (incoming.length) direct(incoming[0]);
  if (outgoing.length) direct(outgoing[0]);
  for (const test of sample) {
    const qualification =
      test.reliability === 'strong' ? 'обращение в тесте' : 'гипотеза, связь не доказана';
    add(
      [
        `Тест (${qualification}, ${test.method}, confidence=${test.confidence}) ${test.relPath}:${test.fromLine}–${test.toLine}`,
        test.title,
        test.text,
      ],
      [test.testId],
    );
  }
  function extend() {
    for (const row of extra.splice(0)) {
      if (!related.has(row.id) && add(row.lines, row.sources)) related.add(row.id);
    }
  }
  extend();
  // Если узел делегирует работу, раскрываем одну значимую операцию зависимости.
  // Не следуем дальше через циклы, неподтверждённые цели и готовые описания.
  const delegated = outgoing.find(
    (link) => link.edge.kind === 'calls' && related.has(link.node.id),
  );
  if (
    delegated &&
    second.size < 2 &&
    run.config.nodeOptions?.maxDepth !== 0 &&
    !facts(delegated.node, ctx).sources.length
  ) {
    const next = (ctx.neighbours.get(delegated.node.id) ?? []).find(
      (link) =>
        !link.incoming &&
        link.edge.kind === 'calls' &&
        link.node.id !== node.id &&
        !related.has(link.node.id) &&
        !outgoing.some((direct) => direct.node.id === link.node.id),
    );
    if (next) {
      const view = facts(next.node, ctx);
      if (
        add(
          [
            `Второй шаг зависимости — ${delegated.node.name} вызывает ${label(next.node)}`,
            numbered(usageContext(next.edge, delegated.node, ctx).slice(0, 2)),
            ...view.lines,
            view.sources.length ? '' : conciseCode(next.node, ctx, 240),
          ],
          [next.node.id, ...view.sources],
        )
      ) {
        related.add(next.node.id);
        second.add(next.node.id);
      }
    }
  }
  const hypotheses = (ctx.interactions.get(node.id) ?? [])
    .slice()
    .sort((a, b) => b.confidence - a.confidence);
  const hint = (edge: NodeHypothesis) => {
    const view = hypothesisHint(edge, ctx);
    add(view.lines, view.sources);
  };
  if (hypotheses.length) hint(hypotheses[0]);
  if (hypotheses.length > 3 || hypotheses.some((e) => !e.to)) contextLimited = true;
  // У неоднозначных ссылок важнее показать варианты. Повторяющиеся внешние
  // вызовы одной формы не должны занять всё отведённое место.
  const unique = new Map<string, (typeof unresolved)[number]>();
  for (const edge of unresolved) {
    const key = edge.kind + ':' + edge.status + ':' + edge.reference;
    if (!unique.has(key)) unique.set(key, edge);
  }
  const uncertain = [...unique.values()].sort(
    (a, b) => Number(!!b.candidates?.length) - Number(!!a.candidates?.length),
  );
  for (const edge of uncertain.slice(0, fast ? 2 : 4)) {
    const ids = (edge.candidates ?? []).slice(0, 3);
    add(
      [
        'Цель не подтверждена [' +
          edge.status +
          '] ' +
          edge.kind +
          ' ' +
          short(edge.reference, 100) +
          ' на строке ' +
          edge.line,
        ...ids.map((id) => 'Кандидат ' + (ctx.byId.has(id) ? label(ctx.byId.get(id)!) : id)),
      ],
      ids,
    );
  }
  for (const link of incoming.slice(1)) direct(link);
  extend();
  for (const link of outgoing.slice(1)) direct(link);
  for (const edge of hypotheses.slice(1, 3)) hint(edge);
  if (!used.size)
    add([
      'В показанном контексте нет подтверждённого потребителя. Не приписывай узлу конкретный сценарий вызова.',
    ]);
  return {
    context,
    sources: [...sources],
    related: [...related],
    consumers: [...used],
    contextLimited,
  };
}
