import { useMemo, type ReactNode } from 'react';
import Markdown, { type Components } from 'react-markdown';
import { Link } from 'react-router-dom';
import rehypeSlug from 'rehype-slug';
import remarkGfm from 'remark-gfm';
import { resolveDocLink } from '../docs/links';

type AnchorProps = { href?: string; children?: ReactNode };

/**
 * Ссылки перехватываются и разворачиваются в маршруты: без этого переход между
 * страницами был бы запросом `.md`-файла у сервера, то есть выходом из приложения.
 */
function anchorFor(fromPage: string) {
  return function DocAnchor({ href, children }: AnchorProps) {
    const link = href ? resolveDocLink(fromPage, href) : undefined;

    if (!link) return <span>{children}</span>;
    if (link.kind === 'external') {
      return (
        <a href={link.href} target="_blank" rel="noreferrer">
          {children}
        </a>
      );
    }
    if (link.kind === 'anchor') return <a href={link.hash}>{children}</a>;

    return <Link to={link.route}>{children}</Link>;
  };
}

export function MarkdownView({ markdown, fromPage }: { markdown: string; fromPage: string }) {
  const components = useMemo<Components>(() => ({ a: anchorFor(fromPage) }), [fromPage]);

  return (
    <Markdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeSlug]} components={components}>
      {markdown}
    </Markdown>
  );
}
