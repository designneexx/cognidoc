import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { DocMcpConfig } from './config';
import { renderDrift, detectDrift } from './docs/drift';
import { findHits, type SemanticFinder } from './docs/find';
import type { DocIndex } from './docs/load';
import { renderNodeDetail, renderOverview, renderPageCompact } from './docs/render';
import { resolveNode } from './docs/search';
import { createSnippetReader } from './docs/snippets';
import { createRagBridge } from './mcp/ragBridge';
import { guard } from './mcp/result';
import { createUsageLog } from './mcp/usage';
import { categoryNames } from './tools/categories';
import { buildFileContext, renderFileContext } from './tools/context';
import {
  CONTEXT_DESCRIPTION,
  DRIFT_DESCRIPTION,
  FIND_DESCRIPTION,
  GATHER_DESCRIPTION,
  NODE_DESCRIPTION,
  OVERVIEW_DESCRIPTION,
  PAGE_DESCRIPTION,
} from './tools/descriptions';
import { gather, renderGather } from './tools/gather';
import { registerPlanning } from './tools/planning';

/**
 * Регистрация инструментов поверх готового индекса.
 *
 * Индекс приходит функцией, а не значением: документация перегенерируется, и
 * сервер должен подхватывать новую без перезапуска. Кэш и проверка mtime живут
 * в загрузчике, здесь об этом знать незачем.
 */
export function createServer(
  getIndex: () => Promise<DocIndex>,
  config: DocMcpConfig,
  semantic?: SemanticFinder,
  bridge = config.ragUrl
    ? createRagBridge(config.projectDir, config.ragUrl, config.worldGalaxy)
    : undefined,
): McpServer {
  const server = new McpServer({ name: 'cognidoc-docs', version: '0.1.0' });
  const usage = createUsageLog(config.projectDir);

  registerOverview(server, getIndex, usage);
  registerFind(server, getIndex, usage, semantic);
  registerGather(server, getIndex, config, usage);
  registerPage(server, getIndex, usage);
  registerNode(server, getIndex, usage);
  registerContext(server, getIndex, usage);
  registerDrift(server, getIndex, config, usage);
  if (bridge) registerPlanning(server, bridge, config.projectDir, usage);

  return server;
}

type GetIndex = () => Promise<DocIndex>;
type Usage = ReturnType<typeof createUsageLog>;

function registerOverview(server: McpServer, getIndex: GetIndex, usage: Usage): void {
  server.registerTool(
    'docs_overview',
    { title: 'Обзор проекта', description: OVERVIEW_DESCRIPTION, inputSchema: {} },
    guard(async () => renderOverview(await getIndex()), { tool: 'docs_overview', usage }),
  );
}

function registerFind(
  server: McpServer,
  getIndex: GetIndex,
  usage: Usage,
  semantic?: SemanticFinder,
): void {
  server.registerTool(
    'docs_find',
    {
      title: 'Поиск по документации',
      description: FIND_DESCRIPTION,
      inputSchema: {
        query: z.string().min(1).describe('Что ищем: назначение, имя сущности, понятие'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe('Сколько результатов вернуть, по умолчанию 12'),
      },
    },
    guard(
      async ({ query, limit }: { query: string; limit?: number }) => {
        const index = await getIndex();
        const { hits } = await findHits({
          index,
          query,
          limit: limit ?? 12,
          ...(semantic ? { semantic } : {}),
        });

        if (hits.length === 0) {
          return {
            text: `По запросу «${query}» ничего не найдено. Попробуй другие слова или docs_overview.`,
            // Запрос передаётся и при пустом результате: в журнале видно, что
            // именно не нашлось, — иначе промахи неотличимы от вызовов без аргумента.
            meta: { query, nodes: 0 },
          };
        }

        const lines = [`Найдено ${hits.length}:`];

        for (const hit of hits) {
          if (hit.kind === 'node' && hit.entry) {
            const node = hit.entry.node;
            lines.push(
              `- [сущность] ${node.name} — ${node.kind}, ${node.relPath}:${node.fromLine}-${node.toLine}`,
            );
            lines.push(`  ${node.description.slice(0, 220)}`);
          } else if (hit.page) {
            lines.push(`- [страница] ${hit.page.relPath} — ${hit.page.purpose.slice(0, 200)}`);
          }
        }

        return {
          text: lines.join('\n'),
          meta: {
            query,
            ...(hits.some((hit) => hit.page) ? { categories: categoryNames(hits) } : {}),
            nodes: hits.filter((hit) => hit.entry).length,
          },
        };
      },
      { tool: 'docs_find', usage },
    ),
  );
}

function registerGather(
  server: McpServer,
  getIndex: GetIndex,
  config: DocMcpConfig,
  usage: Usage,
): void {
  server.registerTool(
    'docs_gather',
    {
      title: 'Материал по теме',
      description: GATHER_DESCRIPTION,
      inputSchema: {
        query: z.string().min(1).describe('Тема словами («проверка доказательств») или путь файла'),
        nodes: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .describe('Сколько сущностей показать подробно, по умолчанию 6'),
        relations: z
          .number()
          .int()
          .min(0)
          .max(20)
          .optional()
          .describe('Сколько связей на сущность перечислять, по умолчанию 6'),
        snippets: z
          .boolean()
          .optional()
          .describe('Отдавать участки кода. По умолчанию да; false — если нужны только описания'),
      },
    },
    guard(
      async (input: { query: string; nodes?: number; relations?: number; snippets?: boolean }) => {
        const index = await getIndex();
        const result = await gather({
          index,
          input,
          // Один снимок на вызов. После редактирования в VS Code перечитываем файл.
          snippets: createSnippetReader(config.projectDir),
        });

        return {
          text: renderGather(result, input.relations ?? 6),
          meta: {
            query: input.query,
            categories: result.capabilities.map((capability) => capability.name),
            nodes: result.nodes.length,
          },
        };
      },
      { tool: 'docs_gather', usage },
    ),
  );
}

function registerPage(server: McpServer, getIndex: GetIndex, usage: Usage): void {
  server.registerTool(
    'docs_page',
    {
      title: 'Страница файла',
      description: PAGE_DESCRIPTION,
      inputSchema: {
        path: z
          .string()
          .min(1)
          .describe('Путь файла относительно корня проекта, например packages/rag/src/wiki.ts'),
      },
    },
    guard(
      async ({ path }: { path: string }) => {
        const index = await getIndex();
        const page = index.pageByPath.get(path);

        if (!page) {
          const near = index.pages
            .filter((item) => item.relPath.includes(path) || path.includes(item.relPath))
            .slice(0, 5)
            .map((item) => item.relPath);

          return near.length > 0
            ? `Страницы «${path}» нет. Похожие: ${near.join(', ')}`
            : `Страницы «${path}» нет в документации.`;
        }

        return {
          text: renderPageCompact(page),
          meta: { query: path, categories: page.groups ?? [], nodes: (page.nodes ?? []).length },
        };
      },
      { tool: 'docs_page', usage },
    ),
  );
}

function registerNode(server: McpServer, getIndex: GetIndex, usage: Usage): void {
  server.registerTool(
    'docs_node',
    {
      title: 'Сущность по имени',
      description: NODE_DESCRIPTION,
      inputSchema: {
        name: z.string().min(1).describe('Имя сущности: функции, типа, константы'),
        path: z.string().optional().describe('Файл, если имя неоднозначно'),
      },
    },
    guard(
      async ({ name, path }: { name: string; path?: string }) => {
        const index = await getIndex();
        const found = resolveNode(index, name, path);

        if (found.length === 0) {
          return `Сущность «${name}»${path ? ` в ${path}` : ''} не найдена. Проверь имя через docs_find.`;
        }

        if (found.length > 1) {
          const list = found.map(
            (entry) => `- ${entry.node.relPath}:${entry.node.fromLine}-${entry.node.toLine}`,
          );
          return `Имя «${name}» встречается в ${found.length} местах. Уточни path:\n${list.join('\n')}`;
        }

        return {
          text: renderNodeDetail(found[0]!),
          meta: {
            query: name,
            categories: found[0]!.node.capabilities ?? [],
          },
        };
      },
      { tool: 'docs_node', usage },
    ),
  );
}

function registerContext(server: McpServer, getIndex: GetIndex, usage: Usage): void {
  server.registerTool(
    'docs_context',
    {
      title: 'Контекст файла',
      description: CONTEXT_DESCRIPTION,
      inputSchema: {
        path: z.string().min(1).describe('Путь файла относительно корня проекта'),
      },
    },
    guard(
      async ({ path }: { path: string }) => {
        const index = await getIndex();
        const context = buildFileContext(index, path);

        if (!context) {
          return { text: `Страницы «${path}» нет в документации.`, meta: { query: path } };
        }

        return {
          text: renderFileContext(context),
          meta: {
            query: path,
            categories: context.page.groups ?? [],
            nodes: context.hotEntities.length,
          },
        };
      },
      { tool: 'docs_context', usage },
    ),
  );
}

function registerDrift(
  server: McpServer,
  getIndex: GetIndex,
  config: DocMcpConfig,
  usage: Usage,
): void {
  server.registerTool(
    'docs_drift',
    {
      title: 'Устаревание документации',
      description: DRIFT_DESCRIPTION,
      inputSchema: {
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe('Сколько изменённых файлов показать, по умолчанию 30'),
      },
    },
    guard(
      async ({ limit }: { limit?: number }) => {
        const index = await getIndex();
        const report = await detectDrift(index, config.projectDir, limit ?? 30);

        return { text: renderDrift(report) };
      },
      { tool: 'docs_drift', usage },
    ),
  );
}
