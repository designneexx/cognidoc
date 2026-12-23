import type { AtomicNode, DeepNodePlan, ExplicitRelation } from '@cognidoc/contracts';
import type { DeepLink } from '@cognidoc/contracts/deep-node';

export type DeepPath = { ids: string[]; text: string; verified: boolean };
export type DeepPaths = {
  dependencies: DeepPath[];
  consumers: DeepPath[];
  boundaries: string[];
  coverage: string[];
};

type Branch = {
  id: string;
  parent?: Branch;
  link?: DeepLink;
  depth: number;
  calls: boolean;
  verified: boolean;
  test: boolean;
  hasChildren: boolean;
};

const kinds: Record<string, string> = {
  calls: 'вызов',
  uses: 'ссылка',
  extends: 'наследование',
  implements: 'реализация',
  field: 'тип поля',
  imports: 'импорт',
  exports: 'экспорт',
};
const label = (value: string) => value.replace(/[\x60\n\r]/g, ' ').slice(0, 95);
const anchor = (n: AtomicNode, line = n.fromLine) =>
  '(' + label(n.name) + ', ' + n.relPath + ':' + line + ')';

type Adjacency = Map<string, DeepLink[]>;

/** Входящие пути записываем в порядке вызова. Номер строки относится к
 * обращению в вызывающем узле. Если подтверждения нет, доступен лишь адрес
 * объявления и отметка о происхождении связи из снимка. */
function render(
  branch: Branch,
  reverse: boolean,
  nodes: Map<string, AtomicNode>,
  adj: Adjacency,
): DeepPath {
  const ids = [branch.id],
    hops: string[] = [];
  let current = branch;
  while (current.parent && current.link) {
    const e = current.link;
    const n = nodes.get(e.from)!;
    const kind = kinds[e.kind] ?? 'гипотеза';
    hops.push((e.line ? kind : kind + ' по снимку, объявление') + ' ' + anchor(n, e.line));
    current = current.parent;
    ids.push(current.id);
  }
  if (!reverse) {
    ids.reverse();
    hops.reverse();
  }
  const prefix =
    (branch.test ? 'Тестовая цепочка. ' : '') +
    (branch.verified ? 'По исходнику' : 'Есть связи только по снимку');
  const neighbours = adj.get(branch.id) ?? [];
  const idsOnPath = new Set(ids);
  let end = '';
  if (!neighbours.length)
    end = reverse
      ? 'Выше в выборке нет подтверждённых потребителей.'
      : 'Дальнейших разрешённых связей в выборке нет.';
  else if (neighbours.every((e) => nodes.get(reverse ? e.from : e.to)?.test))
    end = 'Дальше видны только тесты.';
  else if (neighbours.every((e) => idsOnPath.has(reverse ? e.from : e.to)))
    end = 'Продолжение замыкает цикл.';
  else if (neighbours.every((e) => !e.line)) end = 'Продолжение есть только по снимку.';
  else if (branch.calls && neighbours.every((e) => e.kind !== 'calls'))
    end = 'Дальше только связи без вызова.';
  const chain = ids.map((id) => label(nodes.get(id)!.name)).join(' → ');
  return {
    ids,
    text:
      prefix +
      ' · `' +
      chain +
      '` · ' +
      hops.join(' · ') +
      ' · объявление ' +
      anchor(nodes.get(ids.at(-1)!)!) +
      (end ? '. ' + end : '.'),
    verified: branch.verified,
  };
}

/** Обходим по одному разу для каждого вида доказательств. Короткая ссылка
 * на тип или путь через тест не должны вытеснить рабочую цепочку вызовов.
 * Держим родительские ссылки, не перечисляем все сочетания в ромбах. */
function pathsFrom(
  root: AtomicNode,
  nodes: Map<string, AtomicNode>,
  links: DeepLink[],
  reverse: boolean,
  coverage: string[],
  stops = new Map<string, string>(),
) {
  const adj: Adjacency = new Map();
  for (const edge of links) {
    const key = reverse ? edge.to : edge.from;
    const list = adj.get(key) ?? [];
    list.push(edge);
    adj.set(key, list);
  }
  const branches: Branch[] = [];
  const walk = (accept: (e: DeepLink, n: AtomicNode) => boolean) => {
    const queue: Branch[] = [
      {
        id: root.id,
        depth: 0,
        calls: true,
        verified: true,
        test: !!root.test,
        hasChildren: false,
      },
    ];
    const visited = new Map([[root.id, 0]]);
    for (const parent of queue) {
      for (const link of adj.get(parent.id) ?? []) {
        const id = reverse ? link.from : link.to;
        const next = nodes.get(id)!;
        const depth = parent.depth + 1;
        const known = visited.get(id);
        if ((known !== undefined && known !== depth) || !accept(link, next)) continue;
        parent.hasChildren = true;
        const branch: Branch = {
          id,
          parent,
          link,
          depth,
          calls: parent.calls && link.kind === 'calls',
          verified: parent.verified && !!link.line,
          test: parent.test || !!next.test,
          hasChildren: false,
        };
        // Показываем и второй вход в вершину ромба, но заново обходить
        // все её исходящие пути не требуется.
        if (known !== undefined) branches.push(branch);
        else {
          visited.set(id, depth);
          queue.push(branch);
        }
      }
      if (parent.depth && (!parent.hasChildren || parent.depth === 1 || stops.has(parent.id)))
        branches.push(parent);
    }
  };
  walk((e, n) => !!e.line && e.kind === 'calls' && !n.test);
  walk((e, n) => e.kind === 'calls' && !n.test);
  walk(() => true);
  // Узел может вызывать одновременно разрешённые вспомогательные функции
  // и внешний провайдер. Отдельно покажем путь до места потери его цели.
  const stopOrder = new Map([...stops.keys()].map((id, i) => [id, i]));
  const rank = (b: Branch) =>
    b.verified && b.depth > 1 ? (stopOrder.get(b.id) ?? stops.size) : stops.size;
  branches.sort(
    (a, b) =>
      Number(a.test) - Number(b.test) ||
      Number(b.calls) - Number(a.calls) ||
      rank(a) - rank(b) ||
      b.depth - a.depth ||
      Number(b.verified) - Number(a.verified),
  );
  const result: DeepPath[] = [];
  const seen = new Set<string>();
  // Общая длина примеров растёт линейно. Прямые контакты обязательны
  // для выбора доказательств, даже когда ветви сходятся много раз.
  let remaining = Math.max(500, nodes.size * 3);
  let limited = false;
  for (const branch of branches) {
    if (branch.depth > 1 && branch.depth > remaining) {
      limited = true;
      continue;
    }
    const path = render(branch, reverse, nodes, adj);
    if (stops.has(branch.id)) path.text += ' ' + stops.get(branch.id);
    const key = path.ids.join('\0');
    if (seen.has(key)) continue;
    seen.add(key);
    if (branch.depth > 1) remaining -= branch.depth;
    result.push(path);
  }
  if (limited)
    coverage.push(
      'На карте показаны примеры ' +
        (reverse ? 'цепочек потребителей' : 'цепочек зависимостей') +
        ' из общей выборки.',
    );
  return result;
}

type PathInput = {
  plan: DeepNodePlan;
  nodes: AtomicNode[];
  links: DeepLink[];
  explicit: ExplicitRelation[];
  snippets?: Map<string, string>;
  changed: string[];
  missing?: string[];
};

/** Через параметры и объекты часто проходят границы ответственности.
 * Форма обращения нужна лишь для выбора примеров, не для установления цели. */
function unresolvedExamples(
  edges: ExplicitRelation[],
  nodes: Map<string, AtomicNode>,
  root: AtomicNode,
  plan: DeepNodePlan,
  snippets?: Map<string, string>,
) {
  const depth = new Map([plan.root, ...plan.nodes].map((n) => [n.id, n.depth]));
  const rows = new Map<string, string[]>();
  const calls = edges
    .filter((e) => e.kind === 'calls')
    .map((e) => {
      const caller = nodes.get(e.from)!;
      if (!rows.has(e.from)) rows.set(e.from, snippets?.get(e.from)?.split('\n') ?? []);
      const line = rows.get(e.from)![e.line - caller.fromLine];
      const member = /^[\p{Ll}_$][\p{L}\p{N}_$]*(?:\.[\p{L}\p{N}_$]+)+$/u.test(e.reference);
      return {
        e,
        member,
        awaited: line?.includes('await ' + e.reference),
        caller,
        level: depth.get(e.from) ?? 0,
      };
    });
  calls.sort(
    (a, b) =>
      Number(!!a.caller.test) - Number(!!b.caller.test) ||
      Number(b.caller === root) - Number(a.caller === root) ||
      Number(b.e.status === 'external') - Number(a.e.status === 'external') ||
      Number(!!b.awaited) - Number(!!a.awaited) ||
      Number(b.member) - Number(a.member) ||
      a.level - b.level,
  );
  const examples = new Map<string, string>();
  for (const { e } of calls) {
    if (examples.has(e.from)) continue;
    const status =
      e.status === 'external'
        ? 'Внешний вызов'
        : e.status === 'ambiguous'
          ? 'Неоднозначная цель вызова'
          : 'Не установлена цель вызова';
    examples.set(
      e.from,
      status + ' `' + label(e.reference) + '` ' + anchor(nodes.get(e.from)!, e.line) + '.',
    );
    if (examples.size === 8) break;
  }
  return examples;
}

/** Ни один отключённый узел не может соединять части пути. Соседние
 * обращения в вызывающей функции служат контекстом входа и выхода. */
export function deepPaths({
  plan,
  nodes,
  links,
  explicit,
  snippets,
  changed,
  missing,
}: PathInput): DeepPaths {
  const selected = new Map(nodes.map((n) => [n.id, n]));
  const root = selected.get(plan.root.id)!;
  const context = new Set(plan.nodes.filter((n) => n.role === 'context').map((n) => n.id));
  const active = links.filter(
    (e) => selected.has(e.from) && selected.has(e.to) && !context.has(e.from) && !context.has(e.to),
  );
  const files = new Set(nodes.map((n) => n.relPath));
  const allFiles = new Set([plan.root, ...plan.nodes].map((n) => n.relPath));
  const unresolved = explicit.filter(
    (e) => selected.has(e.from) && e.kind !== 'contains' && e.status !== 'resolved',
  );
  const snapshot = links
    .filter((e) => !e.line)
    .sort((a, b) => Number(!!selected.get(a.from)?.test) - Number(!!selected.get(b.from)?.test));
  const omitted = plan.links.filter(
    (e) =>
      selected.has(e.from) !== selected.has(e.to) && !context.has(e.from) && !context.has(e.to),
  );
  const tests = nodes.filter((n) => n.test).length;
  const adjacent = nodes.filter((n) => context.has(n.id)).length;
  const incomplete = nodes.filter((n) => n.incomplete).length;
  const sample = (list: string[]) =>
    list.length ? ' (' + list.slice(0, 10).join(', ') + (list.length > 10 ? ', …' : '') + ')' : '';
  const coverage = [
    `Прочитано объявлений — ${nodes.length} из ${plan.nodes.length + 1}, файлов — ${files.size} из ${allFiles.size}. Тестовых объявлений — ${tests}, смежных вызовов — ${adjacent}.`,
    `Изменившихся объявлений — ${changed.length}${sample(changed.map((id) => label(selected.get(id)!.name)))}, с неполным разбором — ${incomplete}.`,
    missing
      ? `Файлов без совпадения с отпечатком публикации — ${missing.length}${sample(missing)}.`
      : 'Отпечатки файлов публикации недоступны. Сравнение проведено по объявлениям.',
    `Связей между выбранными узлами по исходникам — ${links.length - snapshot.length}, только по снимку — ${snapshot.length}. Переходов через отключённые узлы — ${omitted.length}.`,
    `Обращений без установленной цели — ${unresolved.length}. Сюда входят обращения к внешним библиотекам и методам объектов.`,
  ];
  const boundaries: string[] = [];
  const omittedNames = new Map(plan.nodes.map((n) => [n.id, n.name]));
  for (const link of omitted.slice(0, 5)) {
    const from = selected.get(link.from);
    const n = from ?? selected.get(link.to)!;
    boundaries.push(
      (from ? 'Исключена зависимость' : 'Исключён потребитель') +
        ' `' +
        label(omittedNames.get(from ? link.to : link.from) ?? '…') +
        '`' +
        ' у объявления ' +
        anchor(n) +
        '. Путь через исключённый узел не исследован.',
    );
  }
  const stops = unresolvedExamples(unresolved, selected, root, plan, snippets);
  boundaries.push(...stops.values());
  for (const link of snapshot.slice(0, 10)) {
    boundaries.push(
      'Связь по снимку ' +
        anchor(selected.get(link.from)!) +
        ' → ' +
        anchor(selected.get(link.to)!) +
        ' не удалось подтвердить по выбранным файлам.',
    );
  }
  const dependencies = pathsFrom(root, selected, active, false, coverage, stops);
  const consumers = pathsFrom(root, selected, active, true, coverage);
  return { dependencies, consumers, boundaries: [...new Set(boundaries)], coverage };
}
