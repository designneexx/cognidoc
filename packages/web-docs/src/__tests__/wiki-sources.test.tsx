import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MarkdownView } from '../components/MarkdownView';
import { SourceLink } from '../components/SourceLink';
import { loadDocumentation } from '../docs/doc';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ссылки на основания ответа', () => {
  it('сохраняет путь, когда исходный корень ещё неизвестен', () => {
    const html = renderToStaticMarkup(<SourceLink path="src/a.ts">src/a.ts</SourceLink>);
    expect(html).toContain('src/a.ts');
    expect(html).not.toContain('href=');
  });

  it('превращает ссылки прежних страниц и сущностей в исходники, сохраняя строки', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            project: 'test',
            pages: { 'src/a.ts': { relPath: 'src/a.ts', nodes: [{ name: 'main', fromLine: 14 }] } },
          }),
          { headers: { 'X-Source-Root': encodeURIComponent('C:\\project') } },
        ),
      ),
    );
    await loadDocumentation(true);

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <MarkdownView
          markdown={
            '[доказательство](/page/src%2Fa.ts#node-main) и `main`. [категория](/category/Code)'
          }
        />
      </MemoryRouter>,
    );
    expect(html.match(/href="vscode:\/\/file\/C:\/project\/src\/a.ts:14"/g)).toHaveLength(2);
    expect(html).toContain('доказательство');
    expect(html).toContain('категория');
    expect(html).not.toContain('href="/page/');
    expect(html).not.toContain('href="/category/');
  });
});
