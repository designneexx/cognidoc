import { useMemo, type ReactNode } from 'react';
import Markdown, { type Components } from 'react-markdown';
import { Link } from 'react-router-dom';
import rehypeSlug from 'rehype-slug';
import remarkGfm from 'remark-gfm';
import { allPages, findPage, nodeAnchor } from '../docs/doc';

/**
 * Markdown нужен ровно в двух местах: обзор от Писателя и ответы Вики.
 * Разрешение относительных ссылок между страницами отсюда убрано — страниц
 * на диске больше нет, а ссылки на части системы приходят готовыми маршрутами.
 */

type AnchorProps = { href?: string; children?: ReactNode };

function isInternal(href: string): boolean {
  return href.startsWith('/page/') || href.startsWith('/ask');
}

function DocAnchor({ href, children }: AnchorProps) {
  if (!href) return <span>{children}</span>;
  if (isInternal(href)) return <Link to={href}>{children}</Link>;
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
 * Сущность ведёт прямо к её описанию на странице файла. Если имя сущности
 * неоднозначно, фрагмент остаётся обычным кодом, а не ведёт наугад.
 */
function DocCode({ children }: { children?: ReactNode }) {
  const text = typeof children === 'string' ? children : '';
  const node = text ? findNode(text) : undefined;

  if (node) {
    return (
      <Link to={`/page/${encodeURIComponent(node.page.relPath)}#${nodeAnchor(node.node.name)}`}>
        <code>{children}</code>
      </Link>
    );
  }

  const page = text ? findPage(text) : undefined;

  if (!page) return <code>{children}</code>;

  return (
    <Link to={`/page/${encodeURIComponent(page.relPath)}`}>
      <code>{children}</code>
    </Link>
  );
}

export function MarkdownView({ markdown }: { markdown: string }) {
  const components = useMemo<Components>(() => ({ a: DocAnchor, code: DocCode }), []);

  return (
    <Markdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeSlug]} components={components}>
      {markdown}
    </Markdown>
  );
}
