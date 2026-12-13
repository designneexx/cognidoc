import type { ReactNode } from 'react';
import { sourceUrl, useDocumentation } from '../docs/doc';

/** Источник открывается в редакторе; пока корень неизвестен, путь остаётся видимым. */
export function SourceLink({
  path,
  line,
  children,
  className,
  title,
}: {
  path: string;
  line?: number;
  children: ReactNode;
  className?: string;
  title?: string;
}) {
  useDocumentation();
  const href = sourceUrl(path, line);
  return href ? (
    <a href={href} className={className} title={title ?? path}>
      {children}
    </a>
  ) : (
    <span className={className} title={title ?? path}>
      {children}
    </span>
  );
}
