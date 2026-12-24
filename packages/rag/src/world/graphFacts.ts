import type { AtomicNode } from '@cognidoc/contracts';
import { z } from 'zod';
import type { RawDocumentation } from '../corpus/types';
import { readResearchFile, researchPath } from '../research/files';
import { snapshot } from './search';

// Полные пути, текст исходников и URL с параметрами не входят в межсервисный протокол.
const moduleName = /^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*(?:\/[\w-][\w.-]*)*$/u;
const endpoint = /^(?:GET|POST|PUT|DELETE|HEAD|PATCH|OPTIONS) \/(?!\/)[\w.{}:/-]+$/u;
const port = z.number().int().positive().max(65535);
const locator = z.object({
  path: z
    .string()
    .max(1024)
    .refine((value) => safePath(value) === value),
  line: z.number().int().positive().optional(),
  nodeId: z.string().max(256).optional(),
});
const proof = locator
  .extend({
    kind: z.enum(['import', 'package', 'http']),
    reference: z.string().max(256),
    typeOnly: z.boolean().optional(),
    port: port.optional(),
  })
  .refine((item) => (item.kind === 'http' ? endpoint : moduleName).test(item.reference));

export const graphFacts = snapshot.extend({
  tags: z.array(z.string()),
  galaxy: z.string(),
  purpose: z.string().optional(),
  generatedAt: z.string().optional(),
  ownLines: z.number().int().nonnegative(),
  nodes: z.number().int().nonnegative(),
  files: z.number().int().nonnegative(),
  estimated: z.boolean(),
  hasGraph: z.boolean(),
  packages: z.array(z.string().max(256).regex(moduleName)),
  handlers: z.array(
    z.object({ reference: z.string().max(256).regex(endpoint), port: port.optional() }),
  ),
  evidence: z.array(proof),
});

export type GraphFacts = z.infer<typeof graphFacts>;
type Facts = Omit<GraphFacts, 'target' | 'tags' | 'generation'>;

function safePath(value: string) {
  try {
    return researchPath(value);
  } catch {
    return undefined;
  }
}

function isModule(value: string) {
  return value.length <= 256 && moduleName.test(value);
}

export function packageOf(reference: string) {
  return reference.split('/', reference.startsWith('@') ? 2 : 1).join('/');
}

/** Сотни импортов одного модуля не делают межпроектную связь сильнее.
 * Ограничиваем передачу примеров уже у источника, до HTTP. */
function samples(rows: GraphFacts['evidence']) {
  const counts = new Map<string, number>();
  return rows.filter(({ kind, reference, typeOnly, port }) => {
    const key = JSON.stringify([
      kind,
      kind === 'http' ? reference : packageOf(reference),
      port,
      !!typeOnly,
    ]);
    const count = counts.get(key) ?? 0;
    if (count >= 4) return false;
    counts.set(key, count + 1);
    return true;
  });
}

/** Как fileCodeLines и projectTree браузера. Файл с точным объёмом заменяет
 * оценку по последней строке, пересекающиеся объявления не суммируются. */
function measure(doc: RawDocumentation, nodes: AtomicNode[]) {
  const sizes = new Map<string, number>();
  const exact = new Map<string, number>();
  const paths = new Set<string>();
  let count = 0;
  for (const page of Object.values(doc.pages)) {
    if (!doc.nodeGraph) {
      paths.add(page.relPath);
      count += page.nodes?.length ?? 0;
    }
    for (const n of page.nodes ?? [])
      sizes.set(page.relPath, Math.max(sizes.get(page.relPath) ?? 0, n.toLine ?? 0));
  }
  for (const n of nodes) {
    paths.add(n.relPath);
    const file = n.kind === 'файл' || n.kind === 'file';
    if (file && n.codeLines !== undefined) exact.set(n.relPath, n.codeLines);
    else sizes.set(n.relPath, Math.max(sizes.get(n.relPath) ?? 0, n.toLine));
    if (!file && n.role !== 'excluded') count++;
  }
  let ownLines = 0;
  for (const path of paths) ownLines += exact.get(path) ?? sizes.get(path) ?? 0;
  return { files: paths.size, nodes: count, ownLines, estimated: exact.size !== paths.size };
}

function manifest(text: string, path: string, facts: Facts) {
  const pkg = JSON.parse(text);
  if (typeof pkg.name === 'string' && isModule(pkg.name)) facts.packages.push(pkg.name);
  for (const list of [pkg.dependencies, pkg.optionalDependencies, pkg.peerDependencies]) {
    if (!list || typeof list !== 'object' || Array.isArray(list)) continue;
    for (const name of Object.keys(list))
      if (isModule(name)) facts.evidence.push({ kind: 'package', path, reference: name });
  }
}

type Call = { line: number; nodeId: string; listen: boolean };

// Пропускаем динамический URL. Вариант process.env.X || '...' означает
// статический адрес по умолчанию. Значение окружения никогда не читается.
function fetchSite(text: string) {
  const match =
    /\bfetch\s*\(\s*(?:process\.env\.\w+\s*(?:\|\||\?\?)\s*)?['"\x60]http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})(\/[\w./:-]+)(?:[?#][^'"\x60]*)?['"\x60]\s*(\)|,\s*\{)/u.exec(
      text,
    );
  // В соседних строках могут быть другие вызовы. Не подменяем динамический
  // аргумент первого fetch литералом, найденным у следующего.
  if (
    !match ||
    match.index !== text.search(/\bfetch\s*\(/u) ||
    text.slice(0, match.index).includes('\n') ||
    !port.safeParse(Number(match[1])).success
  )
    return;
  let method = 'GET';
  if (match[3] !== ')') {
    const options = text.slice(match.index + match[0].length).split(/\}\s*\)/u, 1)[0]!;
    if (/\bmethod\b/u.test(options)) {
      const value = /\bmethod\s*:\s*['"](GET|POST|PUT|DELETE|HEAD|PATCH|OPTIONS)['"]/iu.exec(
        options,
      )?.[1];
      if (!value) return;
      method = value.toUpperCase();
    }
  }
  const reference = method + ' ' + match[2];
  if (reference.length <= 256 && endpoint.test(reference))
    return { reference, port: Number(match[1]) };
}

function network(text: string, path: string, calls: Call[], facts: Facts) {
  const lines = text.split(/\r?\n/u);
  const listeners = calls.filter((item) => item.listen);
  for (const { line, nodeId, listen } of calls) {
    if (!listen) {
      const site = fetchSite(
        lines
          .slice(line - 1, line + 9)
          .join('\n')
          .slice(0, 1600),
      );
      if (site) facts.evidence.push({ kind: 'http', path, line, nodeId, ...site });
      continue;
    }
    // Обычный node:http не регистрирует роуты через app.get. Сверяем порт,
    // метод и путь проверки request.url в файле с реальным вызовом listen.
    if (listeners.length !== 1) continue;
    const value = /\.listen\s*\(\s*(\d{1,5}|port)\s*[,)]/iu.exec(lines[line - 1] ?? '')?.[1];
    const portNumber = Number(
      value?.toLowerCase() === 'port'
        ? /^\s*(?:const|let|var)\s+port\s*=\s*(?:Number\(\s*)?(?:process\.env\.\w+\s*(?:\|\||\?\?)\s*)?(\d{1,5})\s*[);]/imu.exec(
            text,
          )?.[1]
        : value,
    );
    if (!port.safeParse(portNumber).success) continue;
    for (const row of lines) {
      const match =
        /^\s*if\s*\(\s*(\w+)\.method\s*([!=]==?)\s*['"](GET|POST|PUT|DELETE|HEAD|PATCH|OPTIONS)['"]\s*(&&|\|\|)\s*\1\.url\s*\2\s*['"](\/[\w./:-]+)['"]/u.exec(
          row,
        );
      if (!match || match[2]!.startsWith('!') !== (match[4] === '||')) continue;
      const reference = match[3] + ' ' + match[5];
      if (reference.length <= 256 && endpoint.test(reference))
        facts.handlers.push({ reference, port: portNumber });
    }
  }
}

export async function collectFacts(doc: RawDocumentation, signal: AbortSignal): Promise<Facts> {
  const graph = doc.nodeGraph;
  const local = graph?.nodes.filter((n) => !n.external && n.projectId === graph.projectId) ?? [];
  const byId = new Map(local.map((n) => [n.id, n]));
  const facts: Facts = {
    galaxy: doc.project,
    purpose: doc.purpose?.slice(0, 1000),
    generatedAt: doc.generatedAt,
    hasGraph: !!graph,
    ...measure(doc, local),
    packages: [],
    handlers: [],
    evidence: [],
  };
  const imports = new Set<string>();
  const networkSites = new Map<string, Call[]>();
  for (const edge of graph?.explicit ?? []) {
    const networkCall =
      edge.kind === 'calls' && (edge.reference === 'fetch' || edge.reference.endsWith('.listen'));
    if (!networkCall && edge.kind !== 'imports' && edge.kind !== 'exports') continue;
    const owner = byId.get(edge.from);
    if (!owner || owner.test) continue;
    const path = safePath(owner.relPath);
    if (!path) continue;
    if (edge.status === 'external' && (edge.kind === 'imports' || edge.kind === 'exports')) {
      const reference = edge.kind === 'imports' ? edge.reference : edge.specifier;
      if (!reference || !isModule(reference)) continue;
      const typeOnly =
        !!edge.typeOnly || (!!edge.bindings?.length && edge.bindings.every((b) => b.typeOnly));
      facts.evidence.push({
        path,
        kind: 'import',
        line: edge.line,
        nodeId: owner.id,
        reference,
        typeOnly,
      });
      imports.add(path + '\n' + reference);
    }
    if (networkCall) {
      const calls = networkSites.get(path) ?? [];
      calls.push({ nodeId: owner.id, line: edge.line, listen: edge.reference !== 'fetch' });
      networkSites.set(path, calls);
    }
  }
  // В старых публикациях нет AST, но есть структурированное поле externals.
  for (const page of Object.values(doc.pages)) {
    const path = safePath(page.relPath);
    if (!path) continue;
    for (const reference of page.externals ?? []) {
      if (!isModule(reference) || imports.has(path + '\n' + reference)) continue;
      imports.add(path + '\n' + reference);
      facts.evidence.push({ kind: 'import', path, reference });
    }
  }
  for (const site of graph?.interfaces ?? []) {
    const owner = byId.get(site.nodeId);
    if (
      !owner ||
      owner.test ||
      site.projectId !== graph?.projectId ||
      site.relPath !== owner.relPath ||
      site.direction !== 'support' ||
      site.reliability !== 'strong'
    )
      continue;
    const path = safePath(site.relPath);
    const reference = site.detail;
    if (
      !path ||
      reference.length > 256 ||
      !endpoint.test(reference) ||
      !reference.endsWith(' ' + site.excerpt)
    )
      continue;
    if (site.method === 'http.handler') facts.handlers.push({ reference });
    if (site.method === 'http.call')
      facts.evidence.push({
        kind: 'http',
        path,
        reference,
        nodeId: site.nodeId,
        line: site.fromLine,
      });
  }
  // Проверенный корень опубликованного участника. Дерево с диска не сканируется.
  // При смене/отсутствии файла остаются только сведения из публикации.
  const fingerprints = doc.generation?.fileFingerprints;
  if (doc.rootDir && fingerprints) {
    const candidates = ['package.json', ...networkSites.keys()].slice(0, 128);
    for (const path of candidates) {
      signal.throwIfAborted();
      if (!fingerprints[path]) continue;
      try {
        const file = await readResearchFile(doc.rootDir, path, signal);
        if (file.fingerprint !== fingerprints[path]) continue;
        if (path === 'package.json') manifest(file.text, path, facts);
        else network(file.text, path, networkSites.get(path)!, facts);
      } catch {
        signal.throwIfAborted();
      }
    }
  }
  facts.evidence = samples(facts.evidence);
  return facts;
}
