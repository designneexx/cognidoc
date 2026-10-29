import { useMemo, type ReactNode } from 'react';
import Markdown, { type Components } from 'react-markdown';
import { Link } from 'react-router-dom';
import rehypeSlug from 'rehype-slug';
import remarkGfm from 'remark-gfm';
import { findPage } from '../docs/doc';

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

/**
 * Упоминание части системы в коде-спане становится ссылкой.
 *
 * Модель называет файлы в обратных кавычках, а не markdown-ссылками, и
 * требовать от неё разметки — значит получать её через раз. Здесь это
 * исправляется сопоставлением с известными частями: ссылка появляется
 * только если такая часть действительно есть.
 */
function DocCode({ children }: { children?: ReactNode }) {
  const text = typeof children === 'string' ? children : '';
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
