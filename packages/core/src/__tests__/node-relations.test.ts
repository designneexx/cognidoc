import type { AtomicNode, ExplicitRelation } from '@cognidoc/contracts';
import { describe, expect, it } from 'vitest';
import { httpAnomalies } from '../system/nodeGraph/anomalies';
import {
  investigateRelations,
  proposedRelation,
  reviewRelation,
} from '../system/nodeGraph/relations';

function fixture() {
  const nodes = new Map<string, AtomicNode>();
  const texts = new Map<string, string>();
  function add(id: string, text: string, values: Partial<AtomicNode> = {}) {
    const start = values.fromLine ?? 1;
    const node: AtomicNode = {
      id,
      projectId: 'app',
      name: id,
      kind: 'фрагмент',
      relPath: id + '.ts',
      declaration: id,
      fromLine: start,
      toLine: start + text.split('\n').length - 1,
      incomplete: false,
      hash: '',
      ...values,
    };
    nodes.set(id, node);
    texts.set(id, text);
    return node;
  }
  return {
    add,
    nodes,
    texts,
    discover: (explicit?: ExplicitRelation[]) =>
      investigateRelations([...nodes.values()], texts, explicit).hypotheses,
  };
}

const positive = {
  checkedBy: 'critic',
  status: 'supported',
  reason: 'Проверены адрес и метод',
} as const;

describe('переходы между атомарными узлами', () => {
  it('различает вложенные ключи с одним локальным именем и не публикует значения как evidence', () => {
    const { add, discover } = fixture();
    add('settings-reader', "config.get('billing.endpoint')");
    for (const owner of ['billing', 'delivery']) {
      add(owner, '"endpoint":"sensitive-value"', {
        kind: 'настройка',
        owner,
        name: 'endpoint',
        declaration: owner + '.endpoint',
        relPath: 'settings.json',
      });
    }
    const found = discover();
    expect(found).toMatchObject([{ type: 'config', to: 'billing' }]);
    expect(JSON.stringify(found)).not.toContain('sensitive-value');
  });
  it('не считает комментарии и текстовые примеры местами вызовов, сохраняет номера строк', () => {
    const { add, discover } = fixture();
    add(
      'examples',
      [
        '/*',
        'bus.emit("begin")',
        '*/',
        'const example = "queue.publish(\'jobs\')";',
        "const x = 1; // fetch('/not-real')",
        "fetch('/real')",
      ].join('\n'),
    );
    add('readme', "Пример кода bus.emit('begin') и process.env.MOCK", { relPath: 'README.md' });
    add('python', "valid = True # bus.emit('begin')", { relPath: 'main.py' });
    expect(discover()).toMatchObject([{ detail: '/real', evidence: [{ fromLine: 6 }] }]);
  });

  it('повтор с заменой типа не воскрешает опровергнутую гипотезу на тех же свидетельствах', () => {
    const { add, discover, nodes, texts } = fixture();
    add('sender', "bus.emit('job')");
    add('receiver', "bus.on('job',handle)");
    const proposal = {
      from: 'sender',
      to: 'receiver',
      type: 'rpc',
      detail: 'another label',
      fromLine: 1,
      toLine: 1,
    };
    const [edge] = discover();
    expect(proposedRelation(proposal, nodes, texts, [edge])).toBeUndefined();
    const refuted = reviewRelation(edge, { ...positive, status: 'refuted' });
    expect(proposedRelation(proposal, nodes, texts, [refuted])).toBeUndefined();
    expect(reviewRelation(refuted, positive).status).toBe('refuted');
  });

  it('связывает узкие узлы через границы языков, сохраняя адреса и метод из нескольких строк', () => {
    const { add, discover } = fixture();
    const request = "fetch('/hello', {\n method: 'POST',\n body: text\n})";
    add('file', '// client\n' + request, { kind: 'файл', relPath: 'client.ts' });
    add('func', request, { kind: 'функция', relPath: 'client.ts', fromLine: 2 });
    add('py', "@app.post('/hello')", {
      relPath: 'api.py',
      projectId: 'service',
      external: true,
      fromLine: 10,
    });
    const result = discover();
    expect(result).toHaveLength(1);
    const [item] = result;
    expect(item).toMatchObject({
      from: 'func',
      to: 'py',
      type: 'http',
      detail: 'POST /hello',
      status: 'unverified',
      confidence: 0.45,
      evidence: [
        {
          projectId: 'app',
          fromLine: 2,
          toLine: 3,
          excerpt: expect.stringContaining("method: 'POST'"),
        },
        { projectId: 'service', fromLine: 10, relPath: 'api.py' },
      ],
    });
    expect(reviewRelation(item, positive)).toMatchObject({ confidence: 0.9, status: 'supported' });
  });

  it('отличает отсутствие связи от неизвестной и неоднозначной цели, учитывает несовместимые HTTP-методы', () => {
    const { add, discover, nodes } = fixture();
    add('comment', "// fetch('/wrong')");
    expect(discover()).toEqual([]);
    add('send', "axios.post('/jobs')");
    expect(discover()[0]).toMatchObject({ status: 'unresolved', confidence: 0 });
    expect(httpAnomalies(discover(), nodes)).toEqual([]);
    add('other', "app.get('/jobs', list)");
    const [conflict] = discover();
    expect(conflict.to).toBeUndefined();
    expect(conflict.evidence[1]).toMatchObject({ direction: 'contradict', nodeId: 'other' });
    expect(httpAnomalies([conflict], nodes)).toMatchObject([
      {
        kind: 'http-method',
        basis: 'usage',
        evidence: [{ nodeId: 'send' }, { nodeId: 'other', role: 'counterexample' }],
      },
    ]);
    add('first', "app.post('/jobs', run)");
    expect(httpAnomalies(discover(), nodes)).toEqual([]);
    expect(discover()[0].to).toBe('first');
    add('second', "server.post('/jobs', launch)");
    const [ambiguous] = discover();
    expect(ambiguous.to).toBeUndefined();
    expect(ambiguous.candidates).toEqual(['first', 'second']);
    expect(reviewRelation(ambiguous, positive)).toMatchObject({
      status: 'ambiguous',
      confidence: 0,
    });
  });

  it('при доступном только контракте не приписывает ему реализацию', () => {
    const { add, discover } = fixture();
    add('client', "fetch('/users', { method: 'POST' })");
    add('api', 'paths:\n  /users:\n    post:\n      operationId: addUser', {
      projectId: 'identity',
      external: true,
      relPath: 'openapi.yaml',
    });
    expect(discover()[0]).toMatchObject({
      type: 'contract',
      to: 'api',
      detail: 'POST /users',
      evidence: [{ direction: 'support' }, { fromLine: 2, toLine: 3, method: 'Контракт HTTP' }],
    });
  });

  it('критик не может повысить уверенность поверх противоречия или повторной ссылки на один источник', () => {
    const { add, discover, nodes } = fixture();
    add('call', "axios.post('/jobs')");
    add('server', "app.post('/jobs', enqueue)");
    add('schema', 'GET /jobs', { external: true, relPath: 'openapi.http', projectId: 'contracts' });
    const [edge] = discover();
    expect(edge.evidence[2]).toMatchObject({ direction: 'contradict', nodeId: 'schema' });
    expect(httpAnomalies([edge], nodes)).toMatchObject([{ basis: 'contract' }]);
    const checked = reviewRelation(edge, positive);
    expect(checked.status).toBe('insufficient_evidence');
    expect(checked.confidence).toBeLessThanOrEqual(0.4);
    const repeat = reviewRelation(
      {
        ...edge,
        evidence: [...edge.evidence, { ...edge.evidence[0], method: 'second inspector' }],
      },
      positive,
    );
    expect(repeat.confidence).toBe(checked.confidence);
    expect(reviewRelation(edge, { ...positive, status: 'refuted' })).toMatchObject({
      status: 'refuted',
      confidence: 0,
    });
  });

  it('один файл и совпадающие тексты не дают независимых свидетельств', () => {
    const { add, discover } = fixture();
    add('send', "axios.post('/ping')", { relPath: 'all.ts' });
    add('server', "app.post('/ping', pong)", { relPath: 'all.ts', fromLine: 5 });
    const [edge] = discover();
    expect(reviewRelation(edge, positive).confidence).toBeLessThanOrEqual(0.4);
    add('contract', 'POST /ping', { external: true, projectId: 'contracts', relPath: 'api.http' });
    expect(reviewRelation(discover()[0], positive).confidence).toBe(0.7);
  });

  it('находит обработчик другого проекта внутри функции по снимку без тела функции', () => {
    const service = fixture();
    const owner = service.add(
      'server',
      "function register() {\n app.post('/jobs', () => privateValue)\n}",
      { projectId: 'api', kind: 'функция' },
    );
    const { interfaces } = investigateRelations([...service.nodes.values()], service.texts);
    expect(interfaces).toHaveLength(1);
    expect(JSON.stringify(interfaces)).not.toContain('privateValue');
    expect(interfaces[0]).toMatchObject({ fromLine: 2, detail: 'POST /jobs' });
    const client = fixture();
    client.add('client', "axios.post('/jobs')");
    const nodes = [...client.nodes.values(), { ...owner, external: true }];
    const result = investigateRelations(nodes, client.texts, [], interfaces);
    const [edge] = result.hypotheses;
    expect(edge).toMatchObject({
      from: 'client',
      to: 'server',
      type: 'http',
      status: 'unverified',
    });
    expect(reviewRelation(edge, positive).confidence).toBeLessThanOrEqual(0.25);
    expect(result.interfaces.map((item) => item.projectId)).toEqual(['app']);
    const invalid = [
      { ...interfaces[0], projectId: 'made-up' },
      { ...interfaces[0], toLine: 42 },
      { ...interfaces[0], excerpt: '/other' },
    ];
    expect(investigateRelations(nodes, client.texts, [], invalid).hypotheses[0].status).toBe(
      'unresolved',
    );
  });

  it('не смешивает разные вызовы на одной строке контейнера', () => {
    const { add, discover } = fixture();
    add('container', "const a=fetch('/jobs'); const b=fetch('/settings');", {
      kind: 'файл',
      relPath: 'view.ts',
    });
    add('a', "const a=fetch('/jobs')", { kind: 'константа', relPath: 'view.ts' });
    add('b', "const b=fetch('/settings')", { kind: 'константа', relPath: 'view.ts' });
    expect(discover().map((item) => [item.from, item.detail])).toEqual([
      ['a', '/jobs'],
      ['b', '/settings'],
    ]);
  });

  it('различает одноимённые события, очереди, DI и удалённые вызовы', () => {
    const { add, discover } = fixture();
    add(
      'calls',
      [
        "socket.emit('work')",
        "queue.publish('work')",
        "bus.emit('work')",
        "rpc.call('work')",
        "registry.load('work')",
        "container.resolve('work')",
        "loadRemote('work/foo')",
        'os.getenv("SEND_QUEUE")',
      ].join('\n'),
    );
    add('socket', "ws.on('work', send)");
    add('event', "bus.subscribe('work', append)");
    add('broker', "queue.consume('work', consume)");
    add('protobuf', 'rpc work (Job) returns (Result);', {
      relPath: 'service.proto',
      external: true,
      projectId: 'jobs',
    });
    add('plugins', "registry.register('work', task)");
    add('bindings', "container.bind('work', runner)");
    add('webpack', "new ModuleFederationPlugin({ name: 'work' })");
    add('config', 'SEND_QUEUE: "private-value"', { relPath: 'deploy.yaml' });
    const result = discover();
    expect(Object.fromEntries(result.map((item) => [item.type, item.to]))).toEqual({
      event: 'event',
      websocket: 'socket',
      queue: 'broker',
      contract: 'protobuf',
      registration: 'plugins',
      di: 'bindings',
      federation: 'webpack',
      config: 'config',
    });
    expect(JSON.stringify(result)).not.toContain('private-value');
  });

  it('использует только AST-кандидата динамического импорта и не делает его явной связью', () => {
    const { add, discover } = fixture();
    add('client', "const sample = \"import('./fake')\";\nconst mod = import('./real');");
    add('real', 'export const run = () => 0;', { kind: 'файл' });
    expect(discover()).toHaveLength(0);
    const [edge] = discover([
      {
        kind: 'imports',
        status: 'unresolved',
        reference: './real',
        line: 2,
        from: 'client',
        form: 'dynamic',
        candidates: ['real'],
      },
    ]);
    expect(edge).toMatchObject({
      from: 'client',
      to: 'real',
      type: 'dynamic-import',
      status: 'unverified',
    });
    expect(edge.evidence[0]).toMatchObject({ fromLine: 2, method: 'AST import()' });
  });

  it('не принимает выдуманные строки модели и её оценку, неизвестный тип получает fallback', () => {
    const { add, nodes, texts } = fixture();
    add('a', 'dispatch(order)', { fromLine: 5 });
    add('b', 'accept(order)', { fromLine: 9 });
    const data = {
      from: 'a',
      to: 'b',
      detail: 'сообщение о заказе',
      type: 'newKind',
      fromLine: 5,
      toLine: 9,
      confidence: 1,
    };
    const found = proposedRelation(data, nodes, texts)!;
    expect(found.type).toBe('unknown');
    expect(found.evidence[1].excerpt).toBe('accept(order)');
    expect(reviewRelation(found, positive).confidence).toBeLessThanOrEqual(0.25);
    expect(proposedRelation({ ...data, fromLine: 6 }, nodes, texts)).toBeUndefined();
    expect(proposedRelation({ ...data, to: 'missing' }, nodes, texts)).toBeUndefined();
  });
});
