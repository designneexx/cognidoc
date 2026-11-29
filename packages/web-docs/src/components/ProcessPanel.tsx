import { Link } from 'react-router-dom';
import type { ProcLine, Process } from '../ask/turn';
import { findPage, routeOf } from '../docs/doc';

/**
 * Панель процесса: что делает система, что нашла и чего ей не хватило.
 *
 * Блок нужен не для отладки. Разговор теперь может идти дольше прежнего —
 * поиск в несколько кругов, проверка достаточности, разделы, — и без видимого
 * процесса ожидание неотличимо от зависания. Отдельно важна строка «не
 * хватает»: она объясняет уклончивость ответа раньше, чем читатель успеет
 * решить, что система не справилась.
 *
 * Панель остаётся после ответа: она же показывает, на чём ответ основан.
 */

const MARKS: Record<ProcLine['kind'], string> = {
  stage: '●',
  search: '⌕',
  missing: '⚠',
  reading: '▤',
  shape: '◆',
};

function thousands(value: number): string {
  return value >= 1000 ? `${Math.round(value / 100) / 10} тыс.` : String(value);
}

function PathChips({ paths }: { paths: readonly string[] }) {
  return (
    <span className="proc__paths">
      {paths.map((path) => (
        <Link key={path} to={routeOf(path)} className="proc__path" title={path}>
          {findPage(path)?.name ?? path}
        </Link>
      ))}
    </span>
  );
}

function Line({ line }: { line: ProcLine }) {
  if (line.kind === 'search') {
    return (
      <div className="proc__line">
        <span className="proc__mark">{MARKS.search}</span>
        <span>
          <span className="proc__note">{line.query}</span>
          <span className="proc__meta">
            {' '}
            — просмотрено {line.scanned}, отобрано {line.hits.length}
          </span>
        </span>
        <span />
        {line.hits.length > 0 ? (
          <PathChips paths={line.hits.slice(0, 8).map((hit) => hit.path)} />
        ) : null}
      </div>
    );
  }

  if (line.kind === 'missing') {
    return (
      <div className="proc__line proc__line--alert">
        <span className="proc__mark">{MARKS.missing}</span>
        <span>
          {/* Формулировка от документации: человек ничего не предоставлял. */}В документации не
          нашлось: {line.items.map((item) => item.what).join('; ')}
          {line.round > 1 ? ` (круг ${line.round})` : ''}
        </span>
        <span />
        {line.items.some((item) => item.candidates.length > 0) ? (
          <>
            <span className="proc__paths-label">ищу здесь:</span>
            <PathChips paths={line.items.flatMap((item) => item.candidates).slice(0, 8)} />
          </>
        ) : null}
      </div>
    );
  }

  if (line.kind === 'reading') {
    const broken = line.unavailable;

    return (
      <div className={`proc__line${broken.length > 0 ? ' proc__line--alert' : ''}`}>
        <span className="proc__mark">{MARKS.reading}</span>
        <span className="proc__note">
          Читаю {line.paths.length} {line.paths.length === 1 ? 'единицу' : 'единиц'}
          <span className="proc__meta"> · {thousands(line.chars)} знаков</span>
          {broken.length > 0 ? (
            <span className="proc__meta">
              {' '}
              · исходник недоступен: {broken.join(', ')}
            </span>
          ) : null}
        </span>
        <span />
        <PathChips paths={line.paths.slice(0, 8)} />
      </div>
    );
  }

  if (line.kind === 'shape') {
    return (
      <div className="proc__line">
        <span className="proc__mark">{MARKS.shape}</span>
        <span className="proc__note">{line.note}</span>
        <span />
      </div>
    );
  }

  return (
    <div className="proc__line">
      <span className="proc__mark">{MARKS.stage}</span>
      <span className="proc__note">{line.note}</span>
      <span className="proc__meta">{line.done ? '' : 'идёт'}</span>
    </div>
  );
}

export function ProcessPanel({
  value,
  open,
  onToggle,
}: {
  value: Process;
  open: boolean;
  onToggle: () => void;
}) {
  if (value.lines.length === 0) return null;

  const state = value.error ? 'error' : value.working ? 'working' : '';

  return (
    <div className="proc">
      <button type="button" className="proc__head" onClick={onToggle}>
        <span className={`proc__dot ${state ? `proc__dot--${state}` : ''}`} />
        {value.working ? 'Работаю' : 'Как получен ответ'}
        {value.usage ? ` · ${value.usage.calls} обр. к модели, ${value.usage.pages} ед.` : ''}
        <span style={{ marginLeft: 'auto' }}>{open ? '▾' : '▸'}</span>
      </button>

      {open ? (
        <div className="proc__body">
          {value.lines.map((line, index) => (
            <Line key={index} line={line} />
          ))}
        </div>
      ) : null}
    </div>
  );
}
