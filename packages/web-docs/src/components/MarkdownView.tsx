import { useMemo, type ReactNode } from 'react';
import Markdown, { type Components } from 'react-markdown';
import { Link } from 'react-router-dom';
import rehypeSlug from 'rehype-slug';
import remarkGfm from 'remark-gfm';
import { allPages, findPage, useDocumentation } from '../docs/doc';
import { SourceLink } from './SourceLink';

/**
 * Ответы Вики могут содержать ссылки прежнего формата /page/.
 * Они открывают исходник, сохраняя возможность проверить ответ.
 */

type AnchorProps = { href?: string; children?: ReactNode };

function DocAnchor({ href, children }: AnchorProps) {
  if (!href) return <span>{children}</span>;
  if (href.startsWith('/page/')) {
    try {
      const [path = '', anchor = ''] = href.slice('/page/'.length).split('#');
      const relPath = decodeURIComponent(path);
      const name = decodeURIComponent(anchor.replace(/^node-/, ''));
      const line = findPage(relPath)?.nodes.find((node) => node.name === name)?.fromLine;
      return (
        <SourceLink path={relPath} line={line}>
          {children}
        </SourceLink>
      );
    } catch {
      return <span>{children}</span>;
    }
  }
  if (href === '/ask' || href === '/') return <Link to="/ask">{children}</Link>;
  if (href.startsWith('/category/')) return <span>{children}</span>;
  if (href.startsWith('#')) return <a href={href}>{children}</a>;

  return (
    <a href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  );
}

/** Находит узел только при однозначном совпадении его имени. */
function findNode(name: string) {
  const matches = allPages().flatMap((page) =>
    page.nodes.filter((node) => node.name === name).map((node) => ({ page, node })),
  );

  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Упоминания частей системы и сущностей в код-спанах становятся ссылками.
 * Сущность ведёт прямо к её строке в исходнике. Если имя сущности
 * неоднозначно, фрагмент остаётся обычным кодом, а не ведёт наугад.
 */
function DocCode({ children }: { children?: ReactNode }) {
  const text = typeof children === 'string' ? children : '';
  const node = text ? findNode(text) : undefined;

  if (node) {
    return (
      <SourceLink path={node.page.relPath} line={node.node.fromLine}>
        <code>{children}</code>
      </SourceLink>
    );
  }

  const page = text ? findPage(text) : undefined;

  if (!page) return <code>{children}</code>;

  return (
    <SourceLink path={page.relPath}>
      <code>{children}</code>
    </SourceLink>
  );
}

export function MarkdownView({ markdown }: { markdown: string }) {
  useDocumentation();
  const components = useMemo<Components>(() => ({ a: DocAnchor, code: DocCode }), []);

  return (
    <Markdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeSlug]} components={components}>
      {markdown}
    </Markdown>
  );
}
