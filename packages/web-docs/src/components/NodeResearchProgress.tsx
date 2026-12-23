import { useEffect, useState } from 'react';
import type { ResearchStage } from '../ask/nodeResearch';

function Elapsed() {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const started = Date.now();
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <span>
      Прошло {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
    </span>
  );
}

export function NodeResearchProgress({
  summary,
  pending,
  history,
  failed,
  children,
}: {
  summary: string;
  pending: boolean;
  history: ResearchStage[];
  failed: boolean;
  children?: React.ReactNode;
}) {
  const current = history.at(-1);
  return (
    <>
      <div className="visualization__status">
        <strong role="status">{summary}</strong>
        {pending && <Elapsed />}
      </div>
      {pending && (
        <progress
          aria-label="Ход исследования"
          max={current?.total}
          value={current ? Math.max(0, current.step - 1) : undefined}
        />
      )}
      {children}
      {history.length > 0 && (
        <details
          className="visualization__trace"
          key={pending ? 'work' : 'complete'}
          open={pending || failed}
        >
          <summary>
            Ход исследования {pending && current && `· этап ${current.step} из ${current.total}`}
          </summary>
          <ol>
            {history.map(({ note }, index) => (
              <li key={index}>{note}</li>
            ))}
          </ol>
        </details>
      )}
    </>
  );
}
