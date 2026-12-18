import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import ts from 'typescript';
import { renderBrief, renderPage } from '../../packages/rag/src/corpus/render.ts';
import type { CorpusPage, RawNode, RawPage } from '../../packages/rag/src/corpus/types.ts';
import { sourcePage } from '../../packages/rag/src/research/files.ts';

async function sourcePaths(root: string, directory: string): Promise<string[]> {
  const entries = await readdir(join(root, directory), { withFileTypes: true });
  const paths = await Promise.all(
    entries.map(async (entry) => {
      if (
        entry.isSymbolicLink() ||
        entry.name.startsWith('.') ||
        entry.name === '__tests__' ||
        ['node_modules', 'dist', 'build', 'coverage', 'philosophy-represenation'].includes(
          entry.name,
        )
      )
        return [];
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) return sourcePaths(root, path);
      return (path.endsWith('.ts') || path.endsWith('.tsx')) && !path.includes('.test.')
        ? [path]
        : [];
    }),
  );
  return paths.flat().sort();
}

/** Fast-like catalog: declarations and metadata only; not an LLM-generated full analysis. */
function declarations(path: string, text: string): RawNode[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const found: RawNode[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isFunctionDeclaration(node) ||
        ts.isClassDeclaration(node) ||
        ts.isInterfaceDeclaration(node) ||
        ts.isTypeAliasDeclaration(node) ||
        ts.isEnumDeclaration(node) ||
        ts.isVariableDeclaration(node) ||
        ts.isMethodDeclaration(node)) &&
      node.name &&
      ts.isIdentifier(node.name)
    ) {
      const fromLine = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      const toLine = source.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
      found.push({
        name: node.name.text,
        kind: ts.SyntaxKind[node.kind],
        description: '',
        relPath: path,
        fromLine,
        toLine,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Reads checked-in-style source locations only, without generated documentation or credentials. */
export async function searchCorpus(
  root: string,
): Promise<{ catalog: RawPage[]; pages: CorpusPage[] }> {
  const packages = [
    'apply',
    'cli',
    'config',
    'contracts',
    'core',
    'doc-mcp-plugin',
    'rag',
    'vscode-apply',
    'web-docs',
  ];
  const paths = ['package.json', 'README.md'];
  for (const name of packages)
    paths.push(
      `packages/${name}/package.json`,
      ...(await sourcePaths(root, `packages/${name}/src`)),
    );
  const catalog: RawPage[] = [];
  const pages: CorpusPage[] = [];
  for (const path of paths) {
    const raw = await readFile(join(root, path), 'utf8');
    const page = sourcePage({ path, text: raw, fingerprint: 'evaluation' });
    page.nodes = path.endsWith('.json') || path.endsWith('.md') ? [] : declarations(path, raw);
    const summary = page.purpose ?? '';
    const title = page.title ?? path;
    catalog.push(page);
    pages.push({
      path,
      title,
      summary,
      text: renderPage(page),
      brief: renderBrief(title, summary, [], page.nodes),
      nodes: page.nodes,
      capabilities: [],
      kind: 'page',
      ...(path.endsWith('package.json') ? { raw, rawState: 'ok' as const } : {}),
    });
  }
  return { catalog, pages };
}
