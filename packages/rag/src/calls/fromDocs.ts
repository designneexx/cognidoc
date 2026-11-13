import type { CorpusPage, RawNode } from '../corpus/types';

/**
 * Дерево вызовов из документации, а не из разбора кода.
 *
 * Прежняя версия держала парсер TypeScript: он знал язык, которого у проекта
 * может не быть, и приносил локальные функции — `onSubmit`, `send`, `streamAnswer`.
 * В документации таких сущностей нет вовсе: их не описывали, потому что они
 * видны только внутри своего компонента. В дереве они были тупиками: подпись
 * взять неоткуда, открыть нечего.
 *
 * Здесь источник один — связи между сущностями, которые уже посчитаны при
 * генерации: `dependencies` с путём и строками. Отсюда два следствия, и оба
 * честнее прежнего поведения:
 *
 * 1. Дерево язык не знает и от него не зависит: связи приходят готовыми.
 * 2. Корнем становится описанная сущность — `AskWiki`, а не `onSubmit`.
 *    Локальный обработчик кнопки в документации отсутствует, и придумывать
 *    шаг, которого нет в знании проекта, значило бы снова рисовать догадку.
 */

export type CallNodeKind = 'function' | 'type' | 'constant' | 'other';

export type CallNode = {
  id: string;
  /** Имя в коде: `runChat`, `AskWiki`. */
  name: string;
  /**
   * Смысловая подпись из документации: «отправляет вопрос и передаёт события».
   *
   * Показывается вместо имени, если есть: читателю нужен смысл шага, а имя
   * в коде он найдёт по строке. Без подписи остаётся имя — но и это не
   * тупик, у узла всегда есть файл и строки.
   */
  label?: string;
  kind: CallNodeKind;
  /** Вид в терминах документации: «функция», «компонент», «константа». */
  rawKind: string;
  relPath: string;
  fromLine: number;
  toLine: number;
  /** Строка объявления: видно сигнатуру, не открывая файл. */
  declaration?: string;
  /** Это точка входа, с которой начали обход. */
  root: boolean;
};

export type CallEdge = {
  id: string;
  source: string;
  target: string;
  /** Строка, где зависимость подтверждена: по ней открывается использование. */
  line: number;
  /**
   * Чем связь является: обычным использованием или переходом через границу.
   * Переход — не вызов: клиент не вызывает серверную функцию, он шлёт запрос
   * по адресу. На трассе они различаются, потому что читаются по-разному.
   */
  kind: 'call' | 'boundary';
  /** Для перехода: по какому признаку найден и насколько ему можно верить. */
  boundary?: { basis: string; detail: string; status: string; confidence: number };
};

export type CallFlow = {
  nodes: CallNode[];
  edges: CallEdge[];
  roots: string[];
  /** Сколько связей вышло за предел обхода: честно, а не молча. */
  truncated: number;
};

export type CallRoot = { relPath: string; name?: string };

/**
 * Вид ребра по опубликованной связи.
 *
 * Переход через границу показывается отдельно и только с тем вердиктом,
 * что дал генератор: RAG ничего не пересчитывает. Отвергнутый переход
 * не рисуется вовсе — он не состоялся, и на трассе ему нет места.
 */
function edgeKindOf(dependency: {
  boundary?: {
    match: { basis: string; detail: string };
    verdict: { status: string };
    confidence: { value: number };
  };
}): {
  kind: 'call' | 'boundary';
  boundary?: { basis: string; detail: string; status: string; confidence: number };
} {
  const boundary = dependency.boundary;
  if (!boundary) return { kind: 'call' };

  return {
    kind: 'boundary',
    boundary: {
      basis: boundary.match.basis,
      detail: boundary.match.detail,
      status: boundary.verdict.status,
      confidence: boundary.confidence.value,
    },
  };
}

/** Вид сущности по значению из документации: на графе это цвет и форма. */
function kindOf(raw: string): CallNodeKind {
  if (raw === 'функция' || raw === 'метод' || raw === 'компонент' || raw === 'хук') {
    return 'function';
  }
  if (raw === 'тип' || raw === 'интерфейс' || raw === 'класс' || raw === 'схема') return 'type';
  if (raw === 'константа' || raw === 'переменная' || raw === 'конфигурация') return 'constant';

  return 'other';
}

const nodeId = (relPath: string, name: string): string => `${relPath}::${name}`;

/** Сколько узлов показывать: больше — уже не трасса, а карта проекта. */
const MAX_NODES = 60;

/** Сколько связей одного узла раскрывать. */
const MAX_EDGES_PER_NODE = 12;

type Candidate = { node: RawNode; page: string };

/** Все описанные сущности по имени: так имя из связи превращается в узел. */
function indexByName(pages: CorpusPage[]): Map<string, Candidate[]> {
  const byName = new Map<string, Candidate[]>();

  for (const page of pages) {
    for (const node of page.nodes ?? []) {
      const list = byName.get(node.name) ?? [];
      list.push({ node, page: page.path });
      byName.set(node.name, list);
    }
  }

  return byName;
}

/**
 * Узел по имени и файлу.
 *
 * Сначала ищется в названном файле: связь несёт `relPath`, и это точный адрес.
 * Если там нет — берётся единственная сущность с таким именем. Несколько
 * кандидатов в разных файлах не разрешаются: выбор по алфавиту дал бы
 * правдоподобный, но произвольный шаг.
 */
function resolve(
  name: string,
  relPath: string,
  index: Map<string, Candidate[]>,
): Candidate | undefined {
  const list = index.get(name);
  if (!list || list.length === 0) return undefined;

  const sameFile = list.find(
    (candidate) => candidate.node.relPath === relPath || candidate.page === relPath,
  );
  if (sameFile) return sameFile;

  return list.length === 1 ? list[0] : undefined;
}

function toNode(candidate: Candidate, root: boolean): CallNode {
  const { node } = candidate;

  return {
    id: nodeId(node.relPath || candidate.page, node.name),
    name: node.name,
    ...(node.label ? { label: node.label } : {}),
    kind: kindOf(node.kind),
    rawKind: node.kind,
    relPath: node.relPath || candidate.page,
    fromLine: node.fromLine,
    toLine: node.toLine,
    ...(node.declaration ? { declaration: node.declaration } : {}),
    root,
  };
}

/** Корни обхода: названные явно, иначе — верхние по числу связей страницы. */
function pickRoots(roots: CallRoot[], index: Map<string, Candidate[]>): Candidate[] {
  const picked: Candidate[] = [];

  for (const root of roots) {
    if (root.name) {
      const found = resolve(root.name, root.relPath, index);
      if (found) picked.push(found);
      continue;
    }

    // Без имени: самые связанные сущности файла. Один вход на дерево —
    // несколько одновременных начал делают трассу нечитаемой.
    const candidates = [...index.values()]
      .flat()
      .filter((candidate) => (candidate.node.relPath || candidate.page) === root.relPath)
      .filter((candidate) => (candidate.node.dependencies ?? []).length > 0)
      .sort(
        (left, right) =>
          (right.node.dependencies ?? []).length - (left.node.dependencies ?? []).length,
      )
      .slice(0, 1);

    if (candidates[0]) picked.push(candidates[0]);
  }

  return picked;
}

/**
 * Дерево от корней по связям документации.
 *
 * Обход в ширину: при обрыве по лимиту видно больше уровней, а не одна
 * длинная ветка. Повторно узлы не раскрываются — так же отсекаются циклы.
 */
export function buildCallFlow(input: { pages: CorpusPage[]; roots: CallRoot[] }): CallFlow {
  const index = indexByName(input.pages);
  const nodes = new Map<string, CallNode>();
  const edges: CallEdge[] = [];
  const seenEdges = new Set<string>();
  const queue: { candidate: Candidate; node: CallNode }[] = [];
  let truncated = 0;

  for (const candidate of pickRoots(input.roots, index)) {
    const node = toNode(candidate, true);
    if (nodes.has(node.id)) continue;

    nodes.set(node.id, node);
    queue.push({ candidate, node });
  }

  while (queue.length > 0) {
    const current = queue.shift()!;
    const deps = current.candidate.node.dependencies ?? [];

    if (deps.length > MAX_EDGES_PER_NODE) truncated += deps.length - MAX_EDGES_PER_NODE;

    for (const dependency of deps.slice(0, MAX_EDGES_PER_NODE)) {
      if (nodes.size >= MAX_NODES) {
        truncated += 1;
        continue;
      }

      const target = resolve(dependency.name, dependency.relPath, index);
      // Связь на то, что документация не описала, — не шаг дерева: показать
      // его нечем. Такие связи считаются в `truncated` и не рисуются.
      if (!target) {
        truncated += 1;
        continue;
      }

      /**
       * Идентификатор берётся у найденной сущности, а не из пути в связи.
       *
       * Они расходятся, когда связь назвала одно место, а сущность с таким
       * именем описана в другом: тогда ребро вело бы в узел, которого нет,
       * и на графе появлялся бы двойник — один настоящий, другой фантомный.
       */
      const targetNode = toNode(target, false);
      if (targetNode.id === current.node.id) continue;

      if (!nodes.has(targetNode.id)) {
        nodes.set(targetNode.id, targetNode);
        queue.push({ candidate: target, node: targetNode });
      }

      const edgeId = `${current.node.id}->${targetNode.id}`;
      if (seenEdges.has(edgeId)) continue;
      seenEdges.add(edgeId);

      edges.push({
        id: edgeId,
        source: current.node.id,
        target: targetNode.id,
        line: dependency.fromLine,
        ...edgeKindOf(dependency),
      });
    }
  }

  return {
    nodes: [...nodes.values()],
    edges,
    roots: [...nodes.values()].filter((node) => node.root).map((node) => node.id),
    truncated,
  };
}
