import { useEffect, useState, type ReactNode } from 'react';
import type { DocNode } from '../docs/doc';

type EntityTooltipProps = {
  node: DocNode;
  children: ReactNode;
};

type SourceResponse = {
  code?: unknown;
};

export function EntityTooltip({ node, children }: EntityTooltipProps) {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState<string>();
  const [error, setError] = useState(false);

  useEffect(() => {
    if (!open) return;

    const controller = new AbortController();
    const query = new URLSearchParams({
      path: node.relPath,
      name: node.name,
      fromLine: String(node.fromLine),
    });

    setCode(undefined);
    setError(false);

    void fetch(`/api/entity-source?${query}`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error('Не удалось загрузить исходник');
        return (await response.json()) as SourceResponse;
      })
      .then((result) => {
        if (typeof result.code !== 'string') throw new Error('Исходник не найден');
        setCode(result.code);
      })
      .catch((cause: unknown) => {
        if (cause instanceof Error && cause.name === 'AbortError') return;
        setError(true);
      });

    return () => controller.abort();
  }, [open, node.fromLine, node.name, node.relPath]);

  const tooltipId = `entity-tooltip-${node.fromLine}`;

  return (
    <span
      className="entity-tooltip"
      tabIndex={0}
      aria-describedby={open ? tooltipId : undefined}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={() => setOpen(false)}
    >
      <span className="entity-tooltip__trigger">{children}</span>
      {open ? (
        <span className="entity-tooltip__panel" id={tooltipId} role="tooltip">
          <span className="entity-tooltip__title">{node.relPath}:{node.fromLine}–{node.toLine}</span>
          {code !== undefined ? (
            <pre><code>{code || 'Исходный код пуст.'}</code></pre>
          ) : error ? (
            <span className="entity-tooltip__status">Не удалось загрузить исходный код.</span>
          ) : (
            <span className="entity-tooltip__status">Загрузка исходного кода…</span>
          )}
        </span>
      ) : null}
    </span>
  );
}
