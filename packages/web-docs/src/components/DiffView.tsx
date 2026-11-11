import { lazy, Suspense } from 'react';
import type { FileDiff } from '../ask/api';

/**
 * Правки файлов: ленивая обёртка над тяжёлым просмотрщиком.
 *
 * Сам просмотрщик (`@git-diff-view` с highlight.js внутри) весит около
 * мегабайта. В общем бандле он был бы скачан и разобран всеми и всегда —
 * включая тех, кто открыл обзор проекта и ни разу не запускал планировщик.
 * Отдельный чанк грузится ровно тогда, когда правки действительно есть.
 *
 * Пока чанк едет, показывается скелет тех же размеров: без него появление
 * блока сдвигало бы текст под ним.
 */
const DiffFiles = lazy(() => import('./DiffFile'));

function Skeleton({ diffs }: { diffs: FileDiff[] }) {
  return (
    <div className="diff">
      {diffs.map((diff) => (
        <div className="diff__file diff__file--loading" key={diff.path}>
          <p className="diff__path">
            <code>{diff.path}</code>
            <span className="diff__stat">загрузка изменений…</span>
          </p>
          <div className="diff__placeholder" />
        </div>
      ))}
    </div>
  );
}

export function DiffView({ diffs }: { diffs: FileDiff[] }) {
  // Фильтр здесь же, а не только в ленивом модуле: скелет не должен
  // появляться для файла, который менять не будут.
  const changed = diffs.filter((diff) => diff.added || diff.before !== diff.after);

  if (changed.length === 0) return null;

  return (
    <Suspense fallback={<Skeleton diffs={changed} />}>
      <DiffFiles diffs={changed} />
    </Suspense>
  );
}
