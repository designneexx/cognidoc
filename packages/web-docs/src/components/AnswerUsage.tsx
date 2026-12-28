import type { ChatUsage, SourceCheck } from '../ask/chat';

const statusLabels: Record<SourceCheck['status'], string> = {
  current: 'Актуален',
  stale: 'Документация устарела',
  new: 'Отсутствует в публикации',
  unknown: 'Актуальность не установлена',
  unavailable: 'Недоступен',
};
const dateFormat = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'medium' });
const numbers = new Intl.NumberFormat('ru-RU');

function duration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} мс`;
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds} с` : `${Math.floor(seconds / 60)} мин ${seconds % 60} с`;
}

export function usageSummary(usage: Omit<ChatUsage, 'chars' | 'rounds'>): string {
  const parts = [];
  if (usage.elapsedMs !== undefined) parts.push(duration(usage.elapsedMs));
  if (usage.tokenCeiling !== undefined) {
    const tokens = numbers.format(Math.ceil(usage.tokenCeiling));
    parts.push(`${usage.estimated ? 'оценка до' : 'до'} ${tokens} токенов`);
  }
  if (usage.sourceChecks?.length) parts.push(`файлов ${usage.sourceChecks.length}`);
  return parts.length ? parts.join(' · ') : `${usage.calls} обр. к модели, ${usage.pages} ед.`;
}

function fileName(file: SourceCheck): string {
  return file.galaxyName ? `${file.galaxyName} / ${file.path}` : file.path;
}

/** Существенные изменения видны даже в свёрнутой панели. */
export function SourceNotice({ usage }: { usage: ChatUsage }) {
  const files = usage.sourceChecks ?? [];
  const changed = files.filter((file) => file.changedDuring);
  const stale = files.filter((file) => file.status === 'stale');
  const read = files.filter((file) => file.reread);
  const unavailable = files.filter((file) => file.status === 'unavailable');
  const unchecked = files.filter((file) => file.status === 'unknown' && !file.readAt);
  const notes = [
    changed.length && `Изменились во время анализа · ${changed.length}`,
    stale.length && `Устаревших описаний · ${stale.length}`,
    read.length && `Перечитано файлов · ${read.length}`,
    unavailable.length && `Недоступно файлов · ${unavailable.length}`,
    unchecked.length && `Без сверки с исходником · ${unchecked.length}`,
  ].filter(Boolean);
  if (!usage.unstable && !notes.length) return null;
  return (
    <div className="proc__notice" role={usage.unstable ? 'alert' : 'status'}>
      {usage.unstable && (
        <strong>
          Ответ неполный. Файлы продолжали меняться или стали недоступны. Повторите вопрос после
          сохранения изменений.
        </strong>
      )}
      {notes.join(' / ')}
    </div>
  );
}

function Stamp({ label, value }: { label: string; value?: string }) {
  if (!value || !Number.isFinite(Date.parse(value))) return null;
  return (
    <span>
      {label}{' '}
      <time dateTime={value} title={value}>
        {dateFormat.format(new Date(value))}
      </time>
    </span>
  );
}

export function UsageDetails({ usage }: { usage: ChatUsage }) {
  const files = usage.sourceChecks ?? [];
  return (
    <>
      {usage.tokenCeiling !== undefined && (
        <div>
          Вызовов чат-моделей · {usage.calls}. Показана верхняя оценка токенов за все вызовы без
          эмбеддингов.
        </div>
      )}
      {files.length > 0 && (
        <section>
          <strong>Версии файлов на момент ответа · местное время</strong>
          <ul className="proc__files">
            {files.map((file, index) => (
              <li key={index}>
                <code>{fileName(file)}</code> · {statusLabels[file.status]}
                {file.changedDuring && ' · изменён во время анализа'}
                {file.reread && ' · перечитан'}
                <div className="proc__dates">
                  <Stamp label="Создан" value={file.createdAt} />
                  <Stamp label="Изменён" value={file.modifiedAt} />
                  <Stamp label="Прочитан" value={file.readAt} />
                  <Stamp label="Публикация" value={file.publishedAt} />
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
