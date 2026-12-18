import type { AtomicNode, NodeEvidence, NodeHypothesis } from '@cognidoc/contracts';
import { scanCLike, stripHashComments } from '../graph/adapters';
import { routeSitesOfBlock, type RouteSite } from '../graph/routes';
import { citation } from './evidence';

type Family = NodeHypothesis['type'];
type Role = 'call' | 'handler' | 'contract';
export type Signal = {
  node: AtomicNode;
  family: Family;
  role: Role;
  key: string;
  evidence: NodeEvidence;
  route?: RouteSite;
};

// Только вызовы с известной ролью приёмника и литералом. Например, .on само по себе
// не говорит ни об очереди, ни о шине, а одноимённые события разных протоколов не связаны.
const channels: [Family, RegExp, RegExp, RegExp][] = [
  [
    'event',
    /^(bus|eventBus|events|emitter)$/i,
    /^(emit|publish|dispatch)$/,
    /^(on|once|subscribe)$/,
  ],
  [
    'queue',
    /^(queue|channel|broker|mq)$/i,
    /^(sendToQueue|publish|enqueue|send)$/,
    /^(consume|subscribe|receive)$/,
  ],
  ['rpc', /^(rpc|grpc)$/i, /^(call|request|invoke)$/, /^(register|handle|expose)$/],
  ['registration', /^(plugins|registry|pluginManager)$/i, /^(get|load|use)$/, /^(register|add)$/],
  ['di', /^(container|injector|services)$/i, /^(resolve|get|inject)$/, /^(register|bind|provide)$/],
];

type Emit = (family: Family, role: Role, key: string, method: string) => void;

/** Маскируем примеры вызовов в строках, оставляя сами литералы-ключи и исходные номера строк. */
function executable(text: string, file: string): string {
  const hash = /\.(?:pyi?|rb)$/i.test(file);
  if (!hash && !/\.(?:[cm]?[jt]sx?|java|kt|go|cs|c(?:c|pp)?|h(?:pp)?|rs|php)$/i.test(file))
    return text;
  const { code, strings } = scanCLike(hash ? stripHashComments(text) : text, true);
  let out = '';
  let cursor = 0;
  for (const [start, end] of strings) {
    const literal = code.slice(start, end);
    if (
      !literal.includes('(') &&
      !literal.includes('process.env.') &&
      !literal.includes('ModuleFederationPlugin')
    )
      continue;
    out += code.slice(cursor, start) + literal.replace(/[^\n]/g, ' ');
    cursor = end;
  }
  return out + code.slice(cursor);
}

function registrations(line: string, emit: Emit) {
  for (const hit of line.matchAll(/\b(\w+)\.(\w+)\s*\(\s*['"]([\w./:@-]+)['"]/g)) {
    const [, receiver, call, key] = hit;
    for (const [family, receivers, sends, accepts] of channels) {
      if (!receivers.test(receiver)) continue;
      if (sends.test(call)) emit(family, 'call', key, receiver + '.' + call);
      if (accepts.test(call)) emit(family, 'handler', key, receiver + '.' + call);
    }
  }
  const inject = /@Inject\(\s*['"]([\w.-]+)['"]/.exec(line);
  if (inject) emit('di', 'call', inject[1], '@Inject');
  const remote = /\bloadRemote\(\s*['"]([\w.-]+)\//.exec(line);
  if (remote) emit('federation', 'call', remote[1], 'loadRemote');
}

function configuration(
  line: string,
  node: AtomicNode,
  at: number,
  federation: boolean,
  emit: Emit,
) {
  if (node.kind === 'настройка') {
    if (at === 0 && /^[\w.-]+$/.test(node.declaration))
      emit('config', 'handler', node.declaration, 'Ключ конфигурации');
    return;
  }
  if (/\.(?:ya?ml|json|ini|toml|properties)$/i.test(node.relPath)) {
    const key = /^\s*['"]?([A-Z][A-Z0-9_]+)['"]?\s*[:=]/.exec(line);
    if (key) emit('config', 'handler', key[1], 'Ключ конфигурации');
    return;
  }
  for (const field of line.matchAll(
    /\b(?:process\.env\.|os\.environ\[['"]|(?:getenv|os\.getenv)\(['"])([A-Z][A-Z0-9_]+)\b/g,
  )) {
    emit('config', 'call', field[1], 'Чтение настройки');
  }
  for (const field of line.matchAll(/\bconfig\.get\(\s*['"]([\w.-]+)['"]/g))
    emit('config', 'call', field[1], 'config.get');
  if (federation) {
    const host = /\bname\s*:\s*['"]([\w.-]+)['"]/.exec(line);
    if (host) emit('federation', 'handler', host[1], 'ModuleFederationPlugin.name');
  }
}

/** Объявление маршрута в контракте ещё не доказывает существование сервера. */
function contractAt(
  lines: string[],
  at: number,
): { path: string; method: string; start: number } | undefined {
  const direct = /^\s*(GET|POST|PUT|DELETE|HEAD|PATCH|OPTIONS)\s+(\/[^\s]*)\s*$/.exec(lines[at]);
  if (direct) return { method: direct[1], path: direct[2], start: at };
  // Обычная запись paths в YAML или JSON. Другие формы остаются доступны исследователю.
  const method = /(?:^|[,{])\s*['"]?(get|post|put|delete|head|patch|options)['"]?\s*:/i.exec(
    lines[at],
  );
  if (!method) return;
  for (let start = at; start >= Math.max(0, at - 12); start--) {
    const path = /(?:^|[,{])\s*['"]?(\/[^'"\s:]*)['"]?\s*:\s*(?:[{]|$)/.exec(lines[start]);
    if (path) return { method: method[1].toUpperCase(), path: path[1], start };
  }
}

function inspect(
  node: AtomicNode,
  lines: string[],
  code: string[],
  at: number,
  federation: boolean,
  found: Signal[],
) {
  const line = code[at];
  if (!line.trim() || /^\s*(?:\/\/|\/\*|\*|#)/.test(line)) return;
  const base = node.fromLine;
  const absolute = base + at;
  const emit: Emit = (family, role, key, method) => {
    const evidence = citation(
      node,
      lines,
      absolute,
      method,
      key,
      family === 'config' ? 'weak' : 'strong',
    );
    if (!evidence) return;
    if (family === 'config' && role === 'handler') evidence.excerpt = key;
    found.push({ node, family, role, key, evidence });
  };
  if (node.external || /\.(?:ya?ml|json|http|proto)$/i.test(node.relPath)) {
    const contract = contractAt(lines, at);
    if (contract) {
      const { path, method, start } = contract;
      const evidence = citation(
        node,
        lines,
        base + start,
        'Контракт HTTP',
        method + ' ' + path,
        'strong',
        absolute,
      );
      if (evidence)
        found.push({
          node,
          family: 'http',
          role: 'contract',
          key: path,
          evidence,
          route: {
            path,
            method,
            relPath: node.relPath,
            line: absolute,
            protocol: 'http',
            kind: 'handler',
            text: line,
          },
        });
    }
    const rpc = /^\s*rpc\s+(\w+)\s*\(/.exec(line);
    if (rpc) emit('rpc', 'contract', rpc[1], 'protobuf rpc');
  }
  if (/\.(?:mdx?|rst|txt|http|proto)$/i.test(node.relPath)) return;
  configuration(line, node, at, federation, emit);
  if (!line.includes('(') || /\.(?:ya?ml|json|ini|toml|properties)$/i.test(node.relPath)) return;
  registrations(line, emit);
  for (const site of routeSitesOfBlock(node.relPath, code, at)) {
    if (/\$\{/.test(site.path)) continue;
    let end = at;
    if (site.protocol === 'http' && site.kind === 'call' && /\bfetch\s*\(/.test(line)) {
      // Учитываем method и при записи fetch в одну строку. Не приписываем
      // ему метод следующего вызова на соседней строке.
      const options = line.slice(line.indexOf(site.path) + site.path.length).split(')')[0];
      const inline = /\bmethod\s*:\s*['"](GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)['"]/i.exec(
        options,
      );
      if (inline) site.method = inline[1].toUpperCase();
      else if (site.method) {
        if (!line.includes(')')) {
          for (let i = 1; i <= 6 && at + i < code.length; i++) {
            if (/\bmethod\s*:/.test(code[at + i])) {
              end = at + i;
              break;
            }
            if (code[at + i].includes(')')) break;
          }
        }
        if (end === at) delete site.method;
      }
    }
    const detail = [site.method, site.path].filter(Boolean).join(' ');
    const evidence = citation(
      node,
      lines,
      absolute,
      site.protocol + '.' + site.kind,
      detail,
      'strong',
      base + end,
    );
    if (evidence)
      found.push({
        node,
        family: site.protocol,
        role: site.kind,
        key: site.path,
        evidence,
        route: { ...site, line: absolute },
      });
  }
}

/** Узкий владелец заменяет сигнал контейнера. Два объявления в одной строке
 * анализируются по своим фрагментам, без привязки обоих к последнему объявлению. */
export function gatherSignals(
  nodes: readonly AtomicNode[],
  texts: ReadonlyMap<string, string>,
): Signal[] {
  const signals = new Map<string, Signal>();
  const width = (node: AtomicNode) => node.toLine - node.fromLine;
  const priority = (node: AtomicNode) =>
    node.kind === 'файл' ? 0 : node.kind === 'фрагмент' ? 1 : 2;
  for (const node of nodes) {
    const text = texts.get(node.id);
    if (!text) continue;
    const lines = text.split('\n');
    const active = executable(text, node.relPath);
    const code = active === text ? lines : active.split('\n');
    const federation = active.includes('ModuleFederationPlugin');
    const found: Signal[] = [];
    for (let at = 0; at < lines.length; at++) inspect(node, lines, code, at, federation, found);
    for (const signal of found) {
      const { family, role, evidence } = signal;
      const id = JSON.stringify([
        evidence.origin,
        evidence.fromLine,
        family,
        role,
        evidence.detail,
      ]);
      const previous = signals.get(id)?.node;
      if (
        !previous ||
        width(node) < width(previous) ||
        (width(node) === width(previous) && priority(node) >= priority(previous))
      )
        signals.set(id, signal);
    }
  }
  return [...signals.values()];
}
