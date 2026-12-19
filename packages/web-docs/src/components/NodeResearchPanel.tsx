import type { AtomicNode } from '@cognidoc/contracts';
import { useEffect, useRef, useState } from 'react';
import {
  appendStage,
  researchNode,
  type ResearchStage,
  type ResearchedNode,
} from '../ask/nodeResearch';
import { loadDocumentation, nodeTitle } from '../docs/doc';
import { MarkdownView } from './MarkdownView';
import { SourceLink } from './SourceLink';

type Props = { node: AtomicNode; generatedAt: string; onBack: () => void };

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

export function NodeResearchPanel({ node, generatedAt, onBack }: Props) {
  const [retry, setRetry] = useState(0);
  const [history, setHistory] = useState<ResearchStage[]>([]);
  const [result, setResult] = useState<ResearchedNode>();
  const [error, setError] = useState('');
  const [reconnecting, setReconnecting] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    // При повторном монтировании в StrictMode не запускаем лишний запрос.
    queueMicrotask(() => {
      if (signal.aborted) return;
      heading.current?.focus({ preventScroll: true });
      heading.current?.scrollIntoView({ block: 'nearest' });
      void researchNode(
        { nodeId: node.id, generatedAt },
        signal,
        (event) => {
          if (signal.aborted) return;
          setReconnecting(false);
          setHistory((previous) => appendStage(previous, event));
        },
        () => {
          if (!signal.aborted) setReconnecting(true);
        },
      )
        .then((document) => {
          if (!signal.aborted) setResult(document);
        })
        .catch((reason: unknown) => {
          if (!signal.aborted)
            setError(reason instanceof Error ? reason.message : 'Не удалось получить документ.');
        });
    });
    return () => controller.abort();
  }, [node.id, generatedAt, retry]);

  const current = history.at(-1);
  const pending = !result && !error;
  const summary = result
    ? result.cached
      ? 'Загружено из базы'
      : 'Исследование завершено'
    : error
      ? 'Ошибка исследования'
      : reconnecting
        ? 'Восстанавливаю соединение…'
        : (current?.note ?? 'Запускаю исследование…');
  return (
    <article className="visualization__document" aria-label="Исследование узла">
      <div className="visualization__document-head">
        <button type="button" onClick={onBack}>
          ← К графу
        </button>
        <span>{node.kind}</span>
      </div>
      <h2 tabIndex={-1} ref={heading}>
        {nodeTitle(node)}
      </h2>
      <SourceLink className="visualization__source" path={node.relPath} line={node.fromLine}>
        {node.relPath} · строки графа {node.fromLine}–{node.toLine}
      </SourceLink>
      <div className="visualization__status">
        <strong role="status">{summary}</strong>
        {pending && <Elapsed key={retry} />}
      </div>
      {pending && (
        <progress
          aria-label="Ход исследования"
          max={current?.total}
          value={current ? Math.max(0, current.step - 1) : undefined}
        />
      )}
      {error && (
        <div role="alert">
          <p>{error}</p>
          <button
            type="button"
            onClick={() => {
              setHistory([]);
              setError('');
              setReconnecting(false);
              setRetry((value) => value + 1);
            }}
          >
            Повторить
          </button>{' '}
          <button type="button" onClick={() => void loadDocumentation(true)}>
            Обновить граф
          </button>
        </div>
      )}
      {history.length > 0 && (
        <details
          className="visualization__trace"
          key={pending ? 'work' : 'complete'}
          open={pending || !!error}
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
      {result && (
        <div className="visualization__markdown">
          <MarkdownView markdown={result.markdown} />
        </div>
      )}
    </article>
  );
}
