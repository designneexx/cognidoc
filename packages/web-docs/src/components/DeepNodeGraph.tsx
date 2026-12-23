import type { DeepNodePlan } from '@cognidoc/contracts';
import { useEffect, useRef, useState } from 'react';
import type { PlacedNode } from './deepGraphLayout';
import type { mountDeepGraph } from './deepGraphScene';
import { volumeLabel } from './graphVolume';
import './DeepNodeGraph.css';

type Props = {
  plan: DeepNodePlan;
  selected: ReadonlySet<string>;
  /** Без обработчика сцена показывает зафиксированную выборку результата. */
  onToggle?: (id: string) => void;
};

const roleLabel = {
  root: 'Центральный узел',
  direct: 'Прямая зависимость',
  indirect: 'Косвенная зависимость',
  consumer: 'Потребитель',
  context: 'Смежный вызов потребителя',
};

export function DeepNodeGraph(props: Props) {
  const { plan, selected } = props;
  const target = useRef<HTMLDivElement>(null);
  const graph = useRef<ReturnType<typeof mountDeepGraph>>(undefined);
  const latest = useRef(props);
  latest.current = props;
  const [hovered, setHovered] = useState<{ node: PlacedNode; above?: boolean }>();
  const [state, setState] = useState<'loading' | 'ready' | 'unavailable'>('loading');
  useEffect(() => {
    const element = target.current;
    setHovered(undefined);
    if (!element || typeof WebGL2RenderingContext === 'undefined') {
      setState('unavailable');
      return;
    }
    setState('loading');
    let active = true;
    function dispose() {
      graph.current?.dispose();
      graph.current = undefined;
    }
    function fail() {
      if (!active) return;
      dispose();
      setState('unavailable');
    }
    void import('./deepGraphScene')
      .then(({ mountDeepGraph }) => {
        if (!active) return;
        graph.current = mountDeepGraph(element, plan, {
          toggle: (id) => latest.current.onToggle?.(id),
          hover: (node, above) => setHovered(node ? { node, above } : undefined),
          fail,
        });
        graph.current.select(latest.current.selected);
        setState('ready');
      })
      .catch(fail);
    return () => {
      active = false;
      dispose();
    };
  }, [plan]);
  useEffect(() => {
    graph.current?.select(selected);
  }, [selected]);

  const node = hovered?.node;
  const item = node?.item;
  const ready = state === 'ready';
  return (
    <div className="deep-graph" data-readonly={!props.onToggle || undefined}>
      <div className="deep-graph__area" hidden={state === 'unavailable'}>
        <div
          className="deep-graph__scene"
          role="img"
          aria-label="3D-граф зависимостей и потребителей узла"
          ref={target}
        />
        {!ready && <span role="status">Загружаю 3D-граф…</span>}
        {ready && (
          <button type="button" className="visualization__fit" onClick={() => graph.current?.fit()}>
            Весь граф
          </button>
        )}
        {item && ready && (
          <div role="tooltip" className="deep-graph__info" data-above={hovered?.above}>
            <strong>{item.name}</strong>
            {item.role !== 'root' && <b> · {selected.has(item.id) ? 'Выбран' : 'Исключён'}</b>}
            <span>
              {roleLabel[item.role]}
              {item.depth > 0 && ` · уровень ${item.depth}`}
            </span>
            <span>
              {item.relPath} · {item.fromLine}–{item.toLine}
            </span>
            {node.lines !== undefined && node.ownLines !== undefined && (
              <span>{volumeLabel(node.ownLines, node.lines, !!node.estimated)}</span>
            )}
            {item.description && <div>{item.description}</div>}
          </div>
        )}
      </div>
      {state === 'unavailable' && (
        <div role="status">
          3D-граф недоступен.
          {plan.nodes.length > 0 &&
            (props.onToggle
              ? ' Выберите узлы в списке.'
              : ' Состав выборки доступен в списке по файлам.')}
        </div>
      )}
      {ready && (
        <div className="visualization__legend">
          <span>
            Перетаскивание вращает граф, колесо меняет масштаб.
            {selected.size < plan.nodes.length && ' Серые узлы исключены из разбора.'}
          </span>
          <span>
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <circle cx="10" cy="10" r="7" />
              <path d="M5 10a5 5 0 0 1 5-5" />
            </svg>
            Прямые зависимости
          </span>
          <span>
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <ellipse cx="10" cy="5" rx="6" ry="2.6" />
              <path d="M4 5v10a6 2.6 0 0 0 12 0V5" />
            </svg>
            Косвенные зависимости
            {plan.nodes.some((node) => node.role === 'context') && ' и смежные вызовы'}
          </span>
          <span>
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="m10 2 7 4v8l-7 4-7-4V6Zm0 16v-8l7-4M3 6l7 4" />
            </svg>
            Потребители · без учёта строк
          </span>
          <span
            className="visualization__volume"
            title="Собственные строки и все зависимости в графе. Каждая учитывается один раз независимо от выбора для исследования."
          >
            Строки с зависимостями
          </span>
          <span>Стрелка направлена к зависимости</span>
        </div>
      )}
    </div>
  );
}
