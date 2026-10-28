import { useEffect } from 'react';
import { useLocation, useParams } from 'react-router-dom';
import { findPage, MAIN_PAGE, PAGES } from '../docs/source';
import { MarkdownView } from './MarkdownView';

function NotFound({ pagePath }: { pagePath: string }) {
  return (
    <article className="page page--empty">
      <h1>Страницы нет</h1>
      <p>
        В представлении не найдено <code>{pagePath}</code>. Сейчас загружено страниц:{' '}
        {PAGES.size}. Если их ноль — представление ещё не сгенерировано.
      </p>
    </article>
  );
}

/** Переход по ссылке должен вести к началу страницы или к нужному заголовку. */
function useScrollToTarget(pagePath: string, hash: string): void {
  useEffect(() => {
    const target = hash ? document.getElementById(decodeURIComponent(hash.slice(1))) : null;

    if (target) target.scrollIntoView();
    else window.scrollTo(0, 0);
  }, [pagePath, hash]);
}

export function PageView() {
  const params = useParams();
  const { hash } = useLocation();
  const pagePath = params['*'] || MAIN_PAGE;
  const page = findPage(pagePath);

  useScrollToTarget(pagePath, hash);

  if (!page) return <NotFound pagePath={pagePath} />;

  return (
    <article className="page">
      <p className="page__path">{page.path}</p>
      <MarkdownView markdown={page.markdown} fromPage={page.path} />
    </article>
  );
}
