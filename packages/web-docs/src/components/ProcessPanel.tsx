import type { ReactNode } from 'react';
import { FILE_MARKS, fileLabel, toneOf } from '../ask/fileStatus';
import type { ProcLine, Process, ReadMark } from '../ask/turn';
import { findPage } from '../docs/doc';
import { SourceNotice, UsageDetails, usageSummary } from './AnswerUsage';
import { SourceLink } from './SourceLink';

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

function PathChips({ paths, files }: { paths: readonly string[]; files?: readonly ReadMark[] }) {
  const marks = new Map((files ?? []).map((file) => [file.path, file]));

  return (
    <span className="proc__paths">
      {paths.map((path) => {
        const mark = marks.get(path);

        return (
          <SourceLink
            key={path}
            path={path}
            className={`proc__path${mark ? ` proc__path--${toneOf(mark)}` : ''}`}
            title={mark ? fileLabel(mark.status, mark.content) : path}
          >
            {findPage(path)?.name ?? path}
            {mark ? <span className="proc__path-mark">{FILE_MARKS[mark.status]}</span> : null}
          </SourceLink>
        );
      })}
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
    /**
     * Файл как «прочитанный» и как «недоступный» одновременно показывать
     * нельзя: это разные состояния одного пути, и раньше они стояли рядом —
     * в чипах и в строке «исходник недоступен».
     */
    const files = line.files ?? [];
    const marked = files.length > 0;
    const missing = files.filter((file) => file.status === 'missing');
    const shown = marked
      ? files.filter((file) => file.status !== 'missing').map((file) => file.path)
      : line.paths.slice(0, 8);
    const broken = marked ? missing.map((file) => file.path) : line.unavailable;
    const full = files.filter(
      (file) => file.content === 'full' && file.status !== 'missing',
    ).length;
    const chunked = files.filter((file) => file.content === 'chunks').length;
    const cut = files.filter((file) => file.content === 'partial').length;
    const editable = files.filter((file) => file.status === 'edit').length;
    const legend = [
      full > 0 ? `целиком ${full}` : '',
      chunked > 0 ? `по частям ${chunked}` : '',
      cut > 0 ? `обрезано ${cut}` : '',
      editable > 0 ? `изменяемо ${editable}` : '',
    ]
      .filter(Boolean)
      .join(', ');

    return (
      <div className={`proc__line${broken.length > 0 ? ' proc__line--alert' : ''}`}>
        <span className="proc__mark">{MARKS.reading}</span>
        <span className="proc__note">
          Читаю {shown.length} {shown.length === 1 ? 'единицу' : 'единиц'}
          <span className="proc__meta"> · {thousands(line.chars)} знаков</span>
          {marked && legend ? <span className="proc__meta"> · {legend}</span> : null}
          {broken.length > 0 ? (
            <span className="proc__meta"> · исходник недоступен: {broken.join(', ')}</span>
          ) : null}
        </span>
        <span />
        {shown.length > 0 ? <PathChips paths={shown} files={marked ? files : undefined} /> : null}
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
  children,
}: {
  value: Process;
  open: boolean;
  onToggle: () => void;
  children?: ReactNode;
}) {
  if (!value.lines.length && !value.usage) return null;

  const state = value.error ? 'error' : value.working ? 'working' : '';
  const latest = value.lines.at(-1);
  const activity =
    latest?.kind === 'stage'
      ? latest.note
      : latest?.kind === 'reading'
        ? `Читаю ${latest.paths.at(-1) ?? 'исходники'}`
        : undefined;

  return (
    <div className="proc">
      <button type="button" className="proc__head" aria-expanded={open} onClick={onToggle}>
        <span className={`proc__dot ${state ? `proc__dot--${state}` : ''}`} />
        {value.working && !open && activity ? (
          <span className="proc__activity">{activity}</span>
        ) : (
          <span>
            {value.working ? 'Работаю' : 'Как получен ответ'}
            {value.usage && ` · ${usageSummary(value.usage)}`}
          </span>
        )}
        <span style={{ marginLeft: 'auto' }}>{open ? '▾' : '▸'}</span>
      </button>
      {value.usage && <SourceNotice usage={value.usage} />}

      {open ? (
        <div className="proc__body">
          {children}
          {value.usage && <UsageDetails usage={value.usage} />}
          {value.lines.map((line, index) => (
            <Line key={index} line={line} />
          ))}
        </div>
      ) : null}
    </div>
  );
}
