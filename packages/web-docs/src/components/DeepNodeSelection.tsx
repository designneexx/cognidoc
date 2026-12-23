import type { DeepNodeItem, DeepNodePlan } from '@cognidoc/contracts';
import { useCallback, useMemo, useState } from 'react';
import { DeepNodeGraph } from './DeepNodeGraph';

const pageSize = 80;

function roleLabel(node: DeepNodeItem) {
  if (node.role === 'consumer') return 'Потребитель · ур. ' + node.depth;
  if (node.role === 'context') return 'Смежный вызов потребителя';
  if (node.role === 'direct') return 'Прямая зависимость';
  return 'Зависимость · ур. ' + node.depth;
}

function matches(nodes: DeepNodeItem[], search: string) {
  const query = search.trim().toLowerCase().replaceAll('\\', '/');
  return query
    ? nodes.filter((node) =>
        [node.name, node.relPath, node.kind, roleLabel(node)].some((text) =>
          text.toLowerCase().includes(query),
        ),
      )
    : nodes;
}

function byFile(nodes: DeepNodeItem[]) {
  const groups = new Map<string, DeepNodeItem[]>();
  for (const node of nodes) {
    if (!groups.has(node.relPath)) groups.set(node.relPath, []);
    groups.get(node.relPath)!.push(node);
  }
  return groups;
}

type SelectionProps = {
  plan: DeepNodePlan;
  selected: ReadonlySet<string>;
  onChange?: (next: Set<string>) => void;
};

export function DeepNodeSelection({ plan, selected, onChange }: SelectionProps) {
  const toggle = useCallback(
    (id: string) => {
      const next = new Set(selected);
      if (!next.delete(id)) next.add(id);
      onChange?.(next);
    },
    [selected, onChange],
  );
  return (
    <>
      <div className="deep-node__target">
        <strong>{plan.root.name}</strong>
        <span>
          {plan.root.relPath} · {plan.root.fromLine}–{plan.root.toLine}
        </span>
      </div>
      {!plan.nodes.length ? (
        <p className="deep-node__hint">
          В снимке нет доступных связанных узлов. В плане только основной узел.
        </p>
      ) : (
        onChange && (
          <p className="deep-node__hint">
            Граф показывает зависимости и цепочки потребителей до последних известных вызовов.
            Нажмите узел на графе или отметьте его в списке. Основной узел всегда участвует в
            разборе.
          </p>
        )
      )}
      <DeepNodeGraph plan={plan} selected={selected} onToggle={onChange && toggle} />
      {plan.nodes.length > 0 &&
        (onChange ? (
          <DeepNodeFiles plan={plan} selected={selected} onChange={onChange} />
        ) : (
          <details className="deep-node__list">
            <summary>
              Список по файлам · выбрано {selected.size} из {plan.nodes.length} связанных узлов
            </summary>
            <DeepNodeFiles plan={plan} selected={selected} />
          </details>
        ))}
    </>
  );
}

function DeepNodeFiles({ plan, selected, onChange }: SelectionProps) {
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(pageSize);
  const found = useMemo(() => matches(plan.nodes, query), [plan, query]);
  const groups = useMemo(() => byFile(found), [found]);
  function change(nodes: DeepNodeItem[], add: boolean) {
    const next = new Set(selected);
    for (const { id } of nodes) {
      if (add) next.add(id);
      else next.delete(id);
    }
    onChange?.(next);
  }
  const filtering = !!query.trim();
  const remaining = found.length - limit;
  // Ограничиваем только вывод. Групповое действие распространяется на всю выдачу.
  let count = 0;
  return (
    <>
      <div className="deep-node__toolbar">
        {onChange && (
          <strong>
            Связанные узлы · {selected.size} из {plan.nodes.length}
          </strong>
        )}
        <input
          type="search"
          value={query}
          placeholder="Имя узла или путь"
          aria-label="Поиск среди связанных узлов и файлов"
          onChange={(event) => {
            setQuery(event.target.value);
            setLimit(pageSize);
          }}
        />
        {onChange && (
          <>
            <button type="button" disabled={!found.length} onClick={() => change(found, true)}>
              {filtering ? 'Выбрать найденные' : 'Выбрать все'}
            </button>
            <button type="button" disabled={!found.length} onClick={() => change(found, false)}>
              {filtering ? 'Снять с найденных' : 'Снять все'}
            </button>
          </>
        )}
      </div>
      <div key={query} className="deep-node__files" role="group" aria-label="Узлы по файлам">
        {!found.length && <p>Совпадений нет.</p>}
        {Array.from(groups, ([path, nodes]) => {
          if (count >= limit) return null;
          const visible = nodes.slice(0, limit - count);
          count += visible.length;
          const checked = nodes.filter((node) => selected.has(node.id)).length;
          return (
            <div key={path}>
              <label className="deep-node__file">
                <input
                  type="checkbox"
                  disabled={!onChange}
                  checked={checked === nodes.length}
                  ref={(input) => {
                    if (input) input.indeterminate = checked > 0 && checked < nodes.length;
                  }}
                  onChange={(event) => change(nodes, event.target.checked)}
                />
                <span>{path}</span>
                <small>
                  {checked}/{nodes.length}
                </small>
              </label>
              {visible.map((node) => (
                <label key={node.id} title={node.description} className="deep-node__item">
                  <input
                    type="checkbox"
                    disabled={!onChange}
                    checked={selected.has(node.id)}
                    onChange={(event) => change([node], event.target.checked)}
                  />
                  <span>
                    {node.name}{' '}
                    <small>
                      · {node.fromLine}–{node.toLine}
                    </small>
                  </span>
                  <small>{roleLabel(node)}</small>
                </label>
              ))}
            </div>
          );
        })}
        {remaining > 0 && (
          <button
            type="button"
            className="visualization__more"
            onClick={() => setLimit((current) => current + pageSize)}
          >
            Показать ещё {Math.min(pageSize, remaining)}
          </button>
        )}
      </div>
    </>
  );
}
