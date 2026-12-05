import { useEffect } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import {
  categoryRoute,
  findPage,
  kindLabel,
  nodeAnchor,
  nodeTitle,
  routeOf,
  sourceUrl,
  type DocClaim,
  type DocNeighbour,
  type DocNode,
  type DocPage,
} from '../docs/doc';
import { MarkdownView } from './MarkdownView';
import { EntityTooltip } from './EntityTooltip';
import { rememberRecentEntity } from '../docs/recentEntities';

/**
 * Единственный шаблон страницы.
 *
 * Все части системы описаны одинаково не по договорённости, а потому что
 * показывает их один компонент над одним типом данных. Чтобы одна страница
 * отличалась от другой по структуре, пришлось бы править это место — а не
 * просто сгенерировать текст иначе.
 */

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="sec">
      <h2>{title}</h2>
      {children}
    </section>
  );
}

function Bullets({ items }: { items: string[] }) {
  return (
    <ul>
      {items.map((item) => (
        <li key={item}>{item}</li>
      ))}
    </ul>
  );
}

/** Соседи по графу: назначение рядом со ссылкой, чтобы связь читалась сразу. */
function Neighbours({ items }: { items: DocNeighbour[] }) {
  return (
    <ul className="links">
      {items.map((item) => (
        <li key={item.relPath}>
          <Link to={routeOf(item.relPath)}>
            <code>{item.relPath}</code>
          </Link>
          {item.purpose ? <span className="links__why"> — {item.purpose}</span> : null}
        </li>
      ))}
    </ul>
  );
}

function Claims({ items }: { items: DocClaim[] }) {
  return (
    <ul className="claims">
      {items.map((claim) => (
        <li key={claim.statement}>
          {claim.statement}
          <span className="claims__where">
            {claim.evidence.map((item, index) => (
              <span key={`${item.relPath}:${item.fromLine}:${index}`}>
                {index > 0 ? ', ' : ''}
                {sourceUrl(item.relPath, item.fromLine) ? (
                  <a href={sourceUrl(item.relPath, item.fromLine)}>
                    {item.relPath}:{item.fromLine}–{item.toLine}
                  </a>
                ) : (
                  `${item.relPath}:${item.fromLine}–${item.toLine}`
                )}
              </span>
            ))}
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Сущность файла. Краткое описание видно сразу, развёрнутое — по раскрытию:
 * на странице с десятком узлов полный текст каждого превращает её в стену.
 */
function Node({ node }: { node: DocNode }) {
  return (
    <div className="node" id={nodeAnchor(node.name)}>
      <h3 className="node__name">
        <EntityTooltip node={node}>{nodeTitle(node)}</EntityTooltip>
        <span className="node__kind">{node.kind}</span>
        <span className="node__lines">
          {sourceUrl(node.relPath, node.fromLine) ? (
            <a href={sourceUrl(node.relPath, node.fromLine)}>
              {node.relPath}:{node.fromLine}–{node.toLine}
            </a>
          ) : (
            <>{node.relPath}:{node.fromLine}–{node.toLine}</>
          )}
        </span>
      </h3>

      {node.tags.length > 0 ? (
        <p className="node__tags">
          {node.tags.map((tag) => (
            <span key={tag} className="node__tag">
              {tag}
            </span>
          ))}
        </p>
      ) : null}

      <p>{node.description}</p>

      {node.detail ? (
        <details className="node__more">
          <summary>Подробно: роль в системе</summary>
          <div>
            <MarkdownView markdown={node.detail} />
          </div>
        </details>
      ) : null}
    </div>
  );
}

function Header({ page }: { page: DocPage }) {
  return (
    <header className="page__head">
      <h1>{page.title}</h1>
      <p className="page__path">
        {sourceUrl(page.relPath) ? (
          <a href={sourceUrl(page.relPath)}>{page.relPath}</a>
        ) : page.relPath}
      </p>
      <p className="page__facts">
        {page.groups.map((group) => (
          <Link key={group} to={categoryRoute(group)} className="page__group">
            {group}
          </Link>
        ))}
        <span>{kindLabel(page.kind)}</span>
        <span>слой {page.layer}</span>
      </p>
      <p className="page__purpose">{page.purpose}</p>
    </header>
  );
}

/** Переход к сущности из навигации ведёт к её разделу, а не в начало файла. */
function useScrollToNode(relPath: string, hash: string): void {
  useEffect(() => {
    const target = hash ? document.getElementById(decodeURIComponent(hash.slice(1))) : null;

    if (target) target.scrollIntoView();
    else window.scrollTo(0, 0);
  }, [relPath, hash]);
}

function useTrackViewedNodes(page: DocPage | undefined): void {
  useEffect(() => {
    if (!page || typeof IntersectionObserver === 'undefined') return;

    const nodesById = new Map(page.nodes.map((node) => [nodeAnchor(node.name), node]));
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;

        const node = nodesById.get((entry.target as HTMLElement).id);
        if (!node) continue;

        rememberRecentEntity({
          relPath: page.relPath,
          name: node.name,
          owner: node.owner,
          title: nodeTitle(node),
        });
      }
    });

    for (const id of nodesById.keys()) {
      const element = document.getElementById(id);
      if (element) observer.observe(element);
    }

    return () => observer.disconnect();
  }, [page]);
}

export function PageView() {
  const relPath = decodeURIComponent(useParams().relPath ?? '');
  const { hash } = useLocation();
  const page = findPage(relPath);

  useScrollToNode(relPath, hash);
  useTrackViewedNodes(page);

  if (!page) {
    return (
      <article className="page">
        <h1>Части нет</h1>
        <p>
          В документации нет <code>{relPath}</code>.
        </p>
      </article>
    );
  }

  return (
    <article className="page">
      <Header page={page} />

      {page.cycleWith.length > 0 ? (
        <p className="page__cycle">
          Цикл зависимостей с {page.cycleWith.join(', ')}: эти части разбирались вместе, порознь они
          не объяснимы.
        </p>
      ) : null}

      {page.connections.length > 0 ? (
        <Section title="Что известно по связям">
          <p className="cat__hint">
            Это не видно из самого файла — выяснено по графу зависимостей и подтверждено кодом.
          </p>
          {page.connections.map((item) => (
            <div key={item.question} className="conn">
              <p className="conn__q">{item.question}</p>
              <p>{item.answer}</p>
            </div>
          ))}
        </Section>
      ) : null}

      {page.responsibilities.length > 0 ? (
        <Section title="Что делает">
          <Bullets items={page.responsibilities} />
        </Section>
      ) : null}

      {page.nodes.length > 0 ? (
        <Section title="Из чего состоит">
          {page.nodes.map((node) => (
            <Node key={nodeTitle(node)} node={node} />
          ))}
        </Section>
      ) : null}

      {page.dependsOn.length > 0 ? (
        <Section title={page.whyDepends ? 'Почему зависит от этих модулей' : 'Опирается на'}>
          {page.whyDepends ? <p>{page.whyDepends}</p> : null}
          <Neighbours items={page.dependsOn} />
        </Section>
      ) : null}

      {page.usedBy.length > 0 ? (
        <Section title={page.howUsed ? 'Как используется в системе' : 'Чему служит'}>
          {page.howUsed ? <p>{page.howUsed}</p> : null}
          <Neighbours items={page.usedBy} />
        </Section>
      ) : null}

      {page.externals.length > 0 ? (
        <Section title="Внешние зависимости">
          <p className="externals">{page.externals.join(', ')}</p>
        </Section>
      ) : null}

      {page.claims.length > 0 ? (
        <Section title="Проверено против кода">
          <Claims items={page.claims} />
        </Section>
      ) : null}

      {page.whatPresupposed || page.placement ? (
        <Section title="Что нужно понимать до этого">
          {page.whatPresupposed ? <p>{page.whatPresupposed}</p> : <p>{page.placement}</p>}
          {page.presupposes.length > 0 ? (
            <p className="page__pre">Опирается на понимание: {page.presupposes.join(', ')}</p>
          ) : null}
        </Section>
      ) : null}
    </article>
  );
}
