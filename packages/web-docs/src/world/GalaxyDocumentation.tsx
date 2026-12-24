import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { MarkdownView } from '../components/MarkdownView';
import type { Documentation, DocPage } from '../docs/doc';
import { galaxyLink } from './api';

function FilePage({ page, galaxyName }: { page: DocPage; galaxyName: string }) {
  const link = (path: string) => galaxyLink(galaxyName, path);
  const [params] = useSearchParams();
  const line = Number(params.get('line'));
  return (
    <section className="world-file">
      <h2>{page.title || page.name}</h2>
      <code>{page.relPath}</code>
      <MarkdownView markdown={page.purpose} />
      {page.responsibilities?.length > 0 && (
        <ul>
          {page.responsibilities.map((item, i) => (
            <li key={i}>{item}</li>
          ))}
        </ul>
      )}
      {page.placement && <p>{page.placement}</p>}
      {page.nodes?.length > 0 && (
        <>
          <h3>Узлы · {page.nodes.length}</h3>
          {page.nodes.map((node, i) => (
            <details key={i} open={node.fromLine === line}>
              <summary>
                <code>
                  {node.owner ? node.owner + '.' : ''}
                  {node.name}
                </code>{' '}
                · {node.kind} · {node.fromLine}–{node.toLine}
              </summary>
              <MarkdownView
                markdown={[node.description, node.detail, node.implementationDetails]
                  .filter(Boolean)
                  .join('\n\n')}
              />
              {[...(node.dependencies ?? []), ...(node.dependents ?? [])].map((item, j) => (
                <div key={j}>
                  {j < (node.dependencies?.length ?? 0) ? 'Зависит от ' : 'Используется в '}
                  <Link to={link(item.relPath)}>
                    {item.name} · {item.relPath}:{item.fromLine}
                  </Link>
                </div>
              ))}
            </details>
          ))}
        </>
      )}
      {(
        [
          ['Зависимости', page.dependsOn, page.whyDepends],
          ['Потребители', page.usedBy, page.howUsed],
        ] as const
      ).map(([label, items, note]) =>
        items?.length || note ? (
          <section key={label}>
            <h3>{label}</h3>
            {note && <p>{note}</p>}
            {items?.map(({ relPath, purpose }) => (
              <div key={relPath}>
                <Link to={link(relPath)}>{relPath}</Link> {purpose}
              </div>
            ))}
          </section>
        ) : null,
      )}
      {page.whatPresupposed && <p>{page.whatPresupposed}</p>}
      {page.connections?.map((item, i) => (
        <details key={i}>
          <summary>{item.question}</summary>
          <p>{item.answer}</p>
          {item.evidence.map((ref, j) => (
            <div key={j}>
              <Link to={link(ref.relPath)}>
                {ref.relPath}:{ref.fromLine}–{ref.toLine}
              </Link>
            </div>
          ))}
        </details>
      ))}
      {page.claims?.map((item, i) => (
        <div key={i}>
          <p>{item.statement}</p>
          {item.evidence.map((ref, j) => (
            <div key={j}>
              <Link to={link(ref.relPath)}>
                {ref.relPath}:{ref.fromLine}–{ref.toLine}
              </Link>
            </div>
          ))}
        </div>
      ))}
    </section>
  );
}

export function GalaxyDocumentation({
  galaxyName,
  doc,
}: {
  galaxyName: string;
  doc: Documentation;
}) {
  const [params] = useSearchParams();
  const file = params.get('file');
  const category = params.get('category');
  const [filter, setFilter] = useState('');
  const files = Object.values(doc.pages);
  const page = files.find((item) => item.relPath === file);
  const selected = files.filter((item) =>
    item.relPath.toLowerCase().includes(filter.trim().toLowerCase()),
  );
  return (
    <>
      {file ? (
        <>
          <Link to={galaxyLink(galaxyName)}>← Обзор галактики</Link>
          {page ? (
            <FilePage galaxyName={galaxyName} page={page} />
          ) : (
            <p className="world-warning" role="alert">
              В текущей документации {galaxyName} нет файла {file}.
            </p>
          )}
        </>
      ) : (
        <>
          <h2>Обзор галактики</h2>
          <MarkdownView
            markdown={[...new Set([doc.purpose, doc.overview])].filter(Boolean).join('\n\n')}
          />
          {doc.categories?.length > 0 && (
            <details open={!!category}>
              <summary>Категории · {doc.categories.length}</summary>
              {doc.categories
                .filter((group) => !category || group.name === category)
                .map((group) => (
                  <section key={group.name}>
                    <h3>{group.name}</h3>
                    <p>{group.summary || group.rationale}</p>
                    {group.coveredParts?.map((path) => (
                      <div key={path}>
                        <Link to={galaxyLink(galaxyName, path)}>{path}</Link>
                      </div>
                    ))}
                  </section>
                ))}
              {category && <Link to={galaxyLink(galaxyName)}>Все категории</Link>}
            </details>
          )}
        </>
      )}
      <div className="world-row">
        <h2>Файлы · {selected.length}</h2>
        <input
          type="search"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          aria-label="Фильтр файлов"
          placeholder="Фильтр по пути"
        />
      </div>
      <div className="world-files">
        {selected.map((item) => (
          <Link
            key={item.relPath}
            to={galaxyLink(galaxyName, item.relPath)}
            aria-current={file === item.relPath ? 'page' : undefined}
          >
            <code>{item.relPath}</code>
            <span>{item.title || item.purpose || item.name}</span>
          </Link>
        ))}
      </div>
    </>
  );
}
