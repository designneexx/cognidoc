import type { ResearchFinding } from '../ask/chat';
import { collectResearchProgress } from '../ask/progress';
import { SourceLink } from './SourceLink';

/** Найденные основания показываются сразу и отдельно от окончательного ответа. */
export function ResearchProgress({ findings }: { findings: readonly ResearchFinding[] }) {
  if (!findings.length) return null;
  const progress = collectResearchProgress(findings);
  return (
    <section className="ask__research" aria-label="Ход исследования" aria-live="polite">
      <h3>Найдено по ходу исследования</h3>
      {progress.sources.length ? (
        <div className="ask__sources" aria-label="Исследованные файлы">
          {progress.sources.map((path) => (
            <SourceLink key={path} path={path} className="ask__source">
              {path}
            </SourceLink>
          ))}
        </div>
      ) : null}
      {progress.findings.length ? (
        <ol>
          {progress.findings.map((finding, index) => (
            <li key={index}>
              <p>{finding.note}</p>
              <div className="ask__sources">
                {finding.paths.map((path) => (
                  <SourceLink key={path} path={path} className="ask__source">
                    {path}
                  </SourceLink>
                ))}
              </div>
            </li>
          ))}
        </ol>
      ) : null}
      {progress.edges.length ? (
        <ul className="ask__research-edges" aria-label="Найденные связи">
          {progress.edges.map((edge, index) => (
            <li key={index}>
              <SourceLink path={edge.from}>{edge.from}</SourceLink>
              {' → '}
              <SourceLink path={edge.to}>{edge.to}</SourceLink>: {edge.reason}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
