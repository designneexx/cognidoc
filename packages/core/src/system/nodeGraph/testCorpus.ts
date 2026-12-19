import type { AtomicNode, ExplicitRelation, NodeGraph, NodeTestLink } from '@cognidoc/contracts';
import type { SyntaxNode } from '../../syntax/node';
import { technicalCategoryOf, TEST_CATEGORY } from '../graph/technical';
import type { RunContext } from '../orchestration/run/context';
import type { TreeFacts } from './adapters';
import type { Context } from './context';

export type TestLink = Omit<NodeTestLink, 'productionId'> & { text: string };

export type TestCorpus = {
  testFiles: Set<string>;
  testIds: Set<string>;
  links: Map<string, TestLink[]>;
  cases: number;
  suites: number;
};

export type TestCall = {
  kind: 'suite' | 'case' | 'setup' | 'mock';
  title: string;
  start: number;
  end: number;
  nodeId?: string;
  fromLine: number;
  toLine: number;
};

const runner =
  /^(?:vitest|@jest\/globals|node:test|bun:test|mocha|@playwright\/test|pytest|unittest(?:\.mock)?|testing)$/;
const assertion =
  /\b(?:expect|assert(?:[A-Z_]\w*)?|verify|fail|throws|toThrow|toHaveBeenCalled\w*|toEqual|toBe\w*)\b|\b(?:require|should)\.|\.(?:Fatal|Error)f?\(/;
const mock =
  /\b(?:vi|jest|sinon|mock|unittest\.mock)\.(?:mock|doMock|fn|spyOn|spy|stub|patch)\b|\b(?:Mock|MagicMock|monkeypatch|mockReturnValue|mockResolvedValue|mockImplementation)\b/;

function brief(text: string, limit: number): string {
  const value = text.trim().replace(/\s+/g, ' ');
  return value.length > limit ? value.slice(0, limit - 1) + '…' : value;
}

/** Сохраняем границы регистрации из того же дерева, что и вызовы.
 * Один describe может быть разбит на несколько узлов при публикации. */
export function recordTestCall(node: SyntaxNode, facts: TreeFacts): void {
  if (node.hasError) return;
  const callee = node.childForFieldName('function');
  if (!callee) return;
  const chain = callee.type === 'call_expression' ? callee.childForFieldName('function') : callee;
  if (!chain || chain.endIndex - chain.startIndex > 100) return;
  const parts = chain.text.split('.');
  const name = parts[0];
  const imported = facts.bindings.find((b) => b.local === name);
  if (imported && !runner.test(imported.specifier)) return;
  if (imported?.imported === '*') parts.shift();
  else if (imported) parts[0] = imported.imported === 'default' ? 'test' : imported.imported;
  const method = parts.join('.');
  let kind: TestCall['kind'];
  if (
    /^(?:describe|suite|test\.describe)(?:\.(?:only|skip|each|concurrent|parallel|serial))*$/.test(
      method,
    )
  )
    kind = 'suite';
  else if (
    /^(?:it|test|specify)(?:\.(?:only|skip|todo|each|concurrent|fails|skipIf|runIf|for))*$/.test(
      method,
    )
  )
    kind = 'case';
  else if (/^(?:test\.)?(?:beforeEach|beforeAll|before|setup)$/.test(method)) kind = 'setup';
  else if (/^(?:vi|vitest|jest)\.(?:mock|doMock)$/.test(method)) kind = 'mock';
  else return;
  const first = node.childForFieldName('arguments')?.namedChildren[0];
  if (!first || (kind !== 'setup' && !['string', 'template_string'].includes(first.type))) return;
  const disabled = /\.(?:skip|todo|skipIf|runIf)\b/.test(method);
  const title =
    kind === 'setup'
      ? method
      : (disabled ? method + ' — ' : '') + brief(first.text.slice(1, -1), 150);
  (facts.testCalls ??= []).push({
    kind,
    title,
    start: node.startIndex,
    end: node.endIndex,
    fromLine: node.startPosition.row + 1,
    toLine: node.endPosition.row + 1,
  });
}

type Scenario = TestCall & { hooks: TestCall[] };
type TestFile = {
  file: AtomicNode;
  facts?: TreeFacts;
  scenarios: Scenario[];
  rows: string[];
  offsets: number[];
  edges: ExplicitRelation[];
};

function declarationCalls(
  nodes: AtomicNode[],
  rows: string[],
  offsets: number[],
  hinted: boolean,
): TestCall[] {
  const calls: TestCall[] = [];
  function add(
    kind: TestCall['kind'],
    title: string,
    fromLine: number,
    toLine: number,
    nodeId?: string,
  ) {
    calls.push({
      kind,
      title,
      nodeId,
      fromLine,
      toLine,
      start: offsets[fromLine - 1],
      end: offsets[toLine] - 1,
    });
  }
  for (const n of nodes) {
    if (!['класс', 'функция', 'метод', 'пространство имён'].includes(n.kind)) continue;
    const before = (rows[n.fromLine - 2]?.trim() ?? '') + '\n' + n.declaration;
    if (n.kind === 'пространство имён') {
      if (n.language === 'rust' && /#\[cfg\(test\)\]/.test(before))
        add('suite', n.name, n.fromLine, n.toLine);
      continue;
    }
    const annotated =
      /(?:^|\n)(?:@(?:Test|ParameterizedTest)\b|#\[test\]|\[(?:Test|Fact|Theory|TestMethod)\])/.test(
        before,
      );
    if (n.kind === 'класс') {
      if (/^(?:Test|.*Tests?$)/.test(n.name) || /\bTestCase\b/.test(n.declaration))
        add('suite', n.name, n.fromLine, n.toLine);
    } else if (
      annotated ||
      (/^(?:test_|test[A-Z]|Test[A-Z])/.test(n.name) &&
        (hinted || n.language === 'python' || /\btesting\.T\b/.test(n.declaration)))
    ) {
      add('case', n.name, n.fromLine, n.toLine, n.id);
    } else if (
      /^(?:setUp|setup_method|setup_function)$/.test(n.name) ||
      /@Before(?:Each|All)?\b/.test(before)
    ) {
      add('setup', n.name, n.fromLine, n.toLine);
    }
  }
  // Для неподдерживаемых грамматик используем соседние заголовки как границы,
  // а привязку по имени остаётся проверять по исходнику.
  if (
    hinted &&
    !calls.some((c) => c.kind === 'case') &&
    (!nodes[0].language || nodes[0].incomplete)
  ) {
    for (const [i, row] of rows.entries()) {
      const match =
        /^\s*(?:it|test|scenario|specify)\s*\(?\s*["']([^"']+)["']|^\s*(?:fun|fn|def|function)\s+(test\w*)\s*\(/.exec(
          row,
        );
      if (!match) continue;
      const last = calls.at(-1);
      if (last) {
        last.toLine = i;
        last.end = offsets[i] - 1;
      }
      add('case', brief(match[1] ?? match[2], 150), i + 1, rows.length);
    }
  }
  return calls;
}

function scenariosOf(calls: TestCall[]): Scenario[] {
  const suites: Scenario[] = [];
  const hooks: TestCall[] = [];
  const cases: Scenario[] = [];
  for (const call of calls) {
    while (suites.length && suites.at(-1)!.end <= call.start) suites.pop();
    const parent = suites.at(-1);
    if (call.kind === 'mock' || call.kind === 'setup') {
      if ((cases.at(-1)?.end ?? -1) <= call.start) (parent?.hooks ?? hooks).push(call);
      continue;
    }
    const title = parent ? brief(parent.title, 72) + ' / ' + call.title : call.title;
    const scenario = {
      ...call,
      title: brief(title, 190),
      hooks: (parent?.hooks ?? hooks).slice(-2),
    };
    if (call.kind === 'suite') suites.push(scenario);
    else cases.push(scenario);
  }
  return cases;
}

function recognize(
  run: Pick<RunContext, 'being' | 'syntax'>,
  graph: NodeGraph,
  ctx: Context,
  corpus: TestCorpus,
) {
  const syntax = run.syntax as typeof run.syntax & { facts?: Map<string, TreeFacts> };
  const classified = new Set(
    run.being.files.filter((f) => f.classification?.category === 'test').map((f) => f.relPath),
  );
  const groups = new Map<string, AtomicNode[]>();
  const productionImports = new Set<string>();
  for (const edge of graph.explicit) {
    if (edge.kind !== 'imports' || edge.status !== 'resolved' || !edge.to) continue;
    const source = ctx.byId.get(edge.from);
    if (
      source &&
      !classified.has(source.relPath) &&
      !syntax.facts?.get(source.relPath)?.testCalls?.length
    )
      productionImports.add(edge.to);
  }
  const files = new Map<string, TestFile>();
  for (const node of graph.nodes) {
    if (node.external || node.projectId !== graph.projectId) continue;
    if (!groups.has(node.relPath)) groups.set(node.relPath, []);
    groups.get(node.relPath)!.push(node);
  }
  for (const [path, nodes] of groups) {
    const file = nodes.find((n) => n.kind === 'файл');
    if (!file) continue;
    const facts = syntax.facts?.get(path);
    const hinted =
      classified.has(path) ||
      technicalCategoryOf(['/' + path]) === TEST_CATEGORY ||
      /(?:^|\/)(?:test|__mocks__|spec)\/|(?:^|\/)test_[^/]*\.py$|_(?:test|spec)\.\w+$/.test(path);
    const imported = facts?.imports.some((i) => runner.test(i.specifier)) ?? false;
    const js = ['typescript', 'tsx', 'javascript'].includes(file.language ?? '');
    if (!hinted && !facts?.testCalls?.length && (js || !file.language)) continue;
    const content = ctx.snippets.get(file.id) ?? '';
    const rows = ctx.rows(file.id);
    const offsets = [0];
    for (const row of rows) offsets.push(offsets.at(-1)! + row.length + 1);
    const calls =
      js && (facts?.testCalls?.length || !file.incomplete)
        ? (facts?.testCalls ?? [])
        : declarationCalls(nodes, rows, offsets, hinted || imported);
    const scenarios = scenariosOf(calls);
    if (
      !hinted &&
      (!scenarios.length ||
        (!imported && !assertion.test(content) && !calls.some((c) => c.kind === 'suite')))
    )
      continue;
    // Путь tests/ сам по себе не отменяет наблюдаемого импорта рабочим кодом.
    const mixed =
      (!hinted || productionImports.has(file.id)) &&
      (facts?.exports.length ||
        nodes.some(
          (n) =>
            n.parentId === file.id &&
            ['функция', 'класс', 'метод'].includes(n.kind) &&
            !calls.some((c) => c.fromLine <= n.fromLine && c.toLine >= n.toLine),
        ));
    if (!mixed) corpus.testFiles.add(path);
    for (const n of nodes) {
      if (
        !mixed ||
        (n !== file && calls.some((c) => c.fromLine <= n.fromLine && c.toLine >= n.toLine))
      )
        corpus.testIds.add(n.id);
    }
    corpus.suites += calls.filter((c) => c.kind === 'suite').length;
    corpus.cases += scenarios.length;
    files.set(path, { file, facts, scenarios, rows, offsets, edges: [] });
  }
  return files;
}

function rowAt(file: TestFile, region: TestCall, line: number) {
  const offset = file.offsets[line - 1];
  return file.rows[line - 1].slice(Math.max(0, region.start - offset), region.end - offset).trim();
}

type Match = {
  id: string;
  line: number;
  method: string;
  confidence: number;
  reference: string;
  testId: string;
};

/** Цитаты выбора, настройки, вызова и проверки. Даже очень длинный сценарий
 * не вытесняет сведения о самом узле и его потребителях. */
function details(
  file: TestFile,
  scenario: Scenario,
  hit: Match,
  assertions: number[],
  mocks: number[],
) {
  const selected = new Map<number, string>();
  function quote(where: TestCall, line: number) {
    const value = rowAt(file, where, line);
    const focus = line === hit.line ? Math.max(0, value.indexOf(hit.reference) - 44) : 0;
    if (value && !selected.has(line))
      selected.set(line, brief(value.slice(focus, focus + 160), 120));
  }
  quote(scenario, hit.line);
  const check = assertions.find((line) => line > hit.line) ?? assertions[0];
  if (check) quote(scenario, check);
  if (mocks.length) quote(scenario, mocks[0]);
  for (const h of scenario.hooks.slice(-2)) {
    quote(h, h.fromLine);
    if (h.toLine > h.fromLine) quote(h, h.fromLine + 1);
  }
  if (
    hit.line > scenario.fromLine &&
    /^(?:(?:const|let|var)\s+)?\w+\s*=/.test(rowAt(file, scenario, hit.line - 1))
  )
    quote(scenario, hit.line - 1);
  const text = [...selected].map(([line, value]) => line + ' | ' + value).join('\n');
  return text.length > 460 ? text.slice(0, 459) + '…' : text;
}

function linkFile(file: TestFile, corpus: TestCorpus, ctx: Context) {
  const { facts, edges, scenarios, rows } = file;
  const imported = new Map<string, string>();
  for (const edge of edges) {
    if (edge.kind !== 'imports' || edge.status !== 'resolved') continue;
    for (const binding of edge.bindings ?? []) {
      if (binding.status !== 'resolved' || !binding.to || binding.imported === '*') continue;
      imported.set(binding.local, binding.to);
    }
  }
  const blocked = new Set(facts?.bindings.map((b) => b.local));
  const offsets = new Map<string, number[]>();
  const modules = new Map(facts?.bindings.map((b) => [b.local, b.specifier]));
  for (const ref of facts?.refs ?? []) {
    if (ref.shadowed) {
      blocked.add(ref.reference);
      continue;
    }
    const key = ref.kind + ':' + ref.line + ':' + ref.reference;
    if (!offsets.has(key)) offsets.set(key, []);
    offsets.get(key)!.push(ref.offset);
  }
  const mocked = new Set(facts?.testCalls?.filter((c) => c.kind === 'mock').map((c) => c.title));
  const resolved = edges.filter(
    (e) => e.status === 'resolved' && (e.kind === 'calls' || e.kind === 'uses'),
  );
  let cursor = 0;
  for (const scenario of scenarios) {
    const hits = new Map<string, Match>();
    const assertions: number[] = [];
    const mocks: number[] = [];
    const mentions = new Map<string, number>();
    function add(hit: Match) {
      const target = ctx.byId.get(hit.id);
      if (!target || target.external || corpus.testIds.has(hit.id) || target.kind === 'файл')
        return;
      const module = modules.get(hit.reference.split('.')[0]);
      if (module && mocked.has(module)) {
        hit.method = 'mock ' + module + ', ' + hit.method;
        hit.confidence = 0.25;
      }
      if ((hits.get(hit.id)?.confidence ?? 0) < hit.confidence) hits.set(hit.id, hit);
    }
    for (let line = scenario.fromLine; line <= scenario.toLine && line <= rows.length; line++) {
      const text = rowAt(file, scenario, line);
      if (!text || /^(?:\/\/|\/\*|\*|#)/.test(text)) continue;
      if (assertion.test(text)) assertions.push(line);
      if (mock.test(text)) mocks.push(line);
      if (!['javascript', 'typescript', 'tsx', 'python'].includes(file.file.language ?? '')) {
        for (const match of text.matchAll(/\b([a-zA-Z_]\w*)\s*\(/g)) mentions.set(match[1], line);
      }
    }
    while (cursor < resolved.length && resolved[cursor].line < scenario.fromLine) cursor++;
    for (let i = cursor; i < resolved.length && resolved[i].line <= scenario.toLine; i++) {
      const edge = resolved[i];
      if (!edge.to) continue;
      // Два теста могут занимать одну строку. Вхождение имени в заголовок
      // другого теста не доказывает вызов внутри него.
      const positions = offsets.get(edge.kind + ':' + edge.line + ':' + edge.reference);
      if (!positions?.some((p) => p >= scenario.start && p < scenario.end)) continue;
      const owner = ctx.byId.get(edge.from)!;
      const testId =
        owner.fromLine <= scenario.fromLine && owner.toLine >= scenario.toLine
          ? owner.id
          : file.file.id;
      const call = edge.kind === 'calls';
      const stub = mocks.includes(edge.line);
      add({
        id: edge.to,
        line: edge.line,
        testId,
        reference: edge.reference,
        method: stub ? 'mock/spy' : call ? 'AST calls' : 'AST uses',
        confidence: stub ? 0.25 : call ? 0.9 : 0.75,
      });
    }
    // Одноимённое объявление не заменяет неразрешённый импорт. Имя в названии
    // теста или текстовый вызов в другом языке — только направление для проверки.
    const words =
      scenario.title.replace(/\b(?:test_|Test(?=[A-Z]))/g, '').match(/\b[a-zA-Z_]\w{2,}\b/g) ?? [];
    for (const name of words) if (!mentions.has(name)) mentions.set(name, scenario.fromLine);
    for (const [name, line] of mentions) {
      const binding = imported.get(name);
      if (!binding && blocked.has(name)) continue;
      const candidates = (ctx.byName.get(name) ?? []).filter(
        (n) =>
          n.name === name &&
          !n.external &&
          !corpus.testIds.has(n.id) &&
          !['файл', 'фрагмент', 'настройка'].includes(n.kind),
      );
      const id = binding ?? (candidates.length === 1 ? candidates[0].id : undefined);
      if (id && !hits.has(id))
        add({
          id,
          line,
          reference: name,
          testId: scenario.nodeId ?? file.file.id,
          method: binding ? 'import + имя сценария' : 'совпадение имени',
          confidence: binding ? 0.25 : 0.1,
        });
    }
    for (const hit of hits.values()) {
      const bucket = corpus.links.get(hit.id) ?? [];
      bucket.push({
        testId: hit.testId,
        relPath: file.file.relPath,
        fromLine: scenario.fromLine,
        toLine: scenario.toLine,
        title: scenario.title,
        text: details(file, scenario, hit, assertions, mocks),
        method: hit.method,
        confidence: hit.confidence,
        reliability: hit.confidence > 0.25 ? 'strong' : 'weak',
      });
      corpus.links.set(hit.id, bucket);
    }
  }
}

/** Сценарии привязываются к существующим адресам графа, не превращаясь в рёбра вызова. */
export function buildTestCorpus(
  run: Pick<RunContext, 'being' | 'syntax' | 'store'>,
  graph: NodeGraph,
  ctx: Context,
): TestCorpus {
  const corpus: TestCorpus = {
    testFiles: new Set(),
    testIds: new Set(),
    links: new Map(),
    cases: 0,
    suites: 0,
  };
  const files = recognize(run, graph, ctx, corpus);
  for (const edge of graph.explicit) {
    if (edge.kind !== 'calls' && edge.kind !== 'uses' && edge.kind !== 'imports') continue;
    const source = ctx.byId.get(edge.from);
    if (source && !source.external) files.get(source.relPath)?.edges.push(edge);
  }
  for (const file of files.values()) linkFile(file, corpus, ctx);
  for (const links of corpus.links.values()) links.sort((a, b) => b.confidence - a.confidence);
  return corpus;
}
