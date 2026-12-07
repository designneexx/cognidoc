import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

/**
 * Дымовой тест: поднимает сервер как отдельный процесс, как это сделает
 * Claude Code, и прогоняет рукопожатие, список инструментов и несколько
 * реальных вызовов. Проверяет не логику (она покрыта иначе), а сам протокол:
 * что stdout чист, инструменты видны и ответы приходят.
 */

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));

/**
 * Запуск через tsx, а не через `node --experimental-strip-types`.
 *
 * Встроенное вырезание типов не разрешает импорты без расширений, а в пакете
 * они без расширений — как везде в этом репозитории. tsx разрешает; в
 * `.mcp.json` сервер запускается так же, поэтому тест проверяет ровно тот путь,
 * которым пойдёт реальный клиент.
 */
const tsxCli = resolve(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [tsxCli, 'packages/doc-mcp-plugin/src/bin.ts'],
  cwd: root,
  env: { ...process.env, COGNIDOC_PROJECT_DIR: root },
  stderr: 'inherit',
});

const client = new Client({ name: 'smoke', version: '1.0.0' });

async function call(name: string, args: Record<string, unknown>): Promise<string> {
  const started = Date.now();
  const result = await client.callTool({ name, arguments: args });
  const ms = Date.now() - started;
  const content = result.content as { type: string; text?: string }[];
  const text = content.map((item) => item.text ?? '').join('\n');

  return `[${ms} мс, ${text.length} симв, ~${Math.round(text.length / 3.5)} ток]\n${text}`;
}

await client.connect(transport);

const { tools } = await client.listTools();
console.log('=== ИНСТРУМЕНТЫ ===');
for (const tool of tools) console.log(`- ${tool.name}: ${tool.description?.slice(0, 80)}`);

console.log('\n=== docs_overview ===');
const overview = await call('docs_overview', {});
console.log(overview.slice(0, 900));

console.log('\n=== docs_context(packages/rag/src/wiki.ts) ===');
console.log((await call('docs_context', { path: 'packages/rag/src/wiki.ts' })).slice(0, 1800));

console.log('\n=== docs_find("кеширование токенов") ===');
console.log((await call('docs_find', { query: 'кеширование токенов', limit: 5 })).slice(0, 900));

console.log('\n=== docs_node("createWiki") ===');
console.log((await call('docs_node', { name: 'createWiki' })).slice(0, 1200));

console.log('\n=== docs_drift ===');
console.log((await call('docs_drift', { limit: 10 })).slice(0, 900));

await client.close();
