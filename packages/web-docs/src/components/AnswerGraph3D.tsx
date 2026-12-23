import { Component, lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import type { AnswerResearchGraph } from '../ask/researchGraph';
import { answerNodeDescription, answerNodeStage } from './answerGraphPresentation';
import { MarkdownView } from './MarkdownView';
import './AnswerGraph3D.css';

const Scene = lazy(() =>
  import('./ProjectGraph3D').then((module) => ({ default: module.ProjectGraph3D })),
);

export class GraphBoundary extends Component<
  { children: ReactNode; onUnavailable: () => void },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch() {
    this.props.onUnavailable();
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

/** The textual trace remains usable when the browser cannot create a 3D canvas. */
export function AnswerGraph3D({
  graph,
  working = false,
}: {
  graph?: AnswerResearchGraph;
  working?: boolean;
}) {
  const [mounted, setMounted] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const sectionRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const section = sectionRef.current;
    if (!section || typeof IntersectionObserver === 'undefined') {
      setMounted(true);
      return;
    }
    // Long conversations need only the visible scenes, not one WebGL context per old reply.
    const observer = new IntersectionObserver(
      ([entry]) => setMounted(entry?.isIntersecting ?? false),
      { rootMargin: '200px' },
    );
    observer.observe(section);
    return () => observer.disconnect();
  }, []);
  const nodes = [...(graph?.nodes ?? [])].sort((a, b) => a.order - b.order);
  return (
    <section ref={sectionRef} className="answer-graph" aria-label="3D граф ответа">
      <h3>3D граф ответа</h3>
      {!nodes.length ? (
        <p className="answer-graph__empty">
          {working
            ? 'Здесь появятся файлы по мере чтения.'
            : 'В этом ответе нет прочитанных файлов для графа.'}
        </p>
      ) : (
        <>
          <p className="answer-graph__hint">
            Номера — порядок чтения. Наведите на узел, чтобы прочитать описание файла.
            Перетаскивайте фон для вращения.
          </p>
          <div className="answer-graph__legend">
            <span>→ Порядок чтения</span>
            <span>→ Зависимости файлов</span>
            <span
              className="visualization__volume"
              title="Размер и цвет учитывают код файла и всех его зависимостей в графе ответа. Каждый файл учитывается один раз. Порядок чтения на расчёт не влияет."
            >
              Строки с зависимостями
            </span>
          </div>
          {mounted && graph && !unavailable && (
            <GraphBoundary onUnavailable={() => setUnavailable(true)}>
              <Suspense fallback={<p>Загружаю 3D-граф…</p>}>
                <Scene answerGraph={graph} onUnavailable={() => setUnavailable(true)} />
              </Suspense>
            </GraphBoundary>
          )}
          {!mounted && !unavailable && <div className="answer-graph__canvas" aria-hidden="true" />}
          {unavailable && (
            <p role="status">
              3D недоступен в этом браузере. Порядок чтения и описания доступны ниже.
            </p>
          )}
          <details className="answer-graph__files" open={unavailable || undefined}>
            <summary>Файлы и описания ({nodes.length})</summary>
            <ol>
              {nodes.map((node) => (
                <li key={node.id} value={node.order}>
                  <strong>{node.path}</strong>
                  <span className="answer-graph__stage">{answerNodeStage(node)}</span>
                  <MarkdownView markdown={answerNodeDescription(node)} />
                </li>
              ))}
            </ol>
          </details>
        </>
      )}
    </section>
  );
}
