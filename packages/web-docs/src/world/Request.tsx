import { useEffect, useState, type ReactNode } from 'react';

export function Request<T>({
  load,
  children,
  unavailable,
}: {
  load: (signal: AbortSignal) => Promise<T>;
  children: (data: T) => ReactNode;
  unavailable?: string;
}) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  // Родитель задаёт key по адресу и параметрам запроса. При смене страницы
  // прерываем старый запрос и не показываем его данные под именем другой галактики.
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    load(controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setData(result);
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted)
          setError(reason instanceof Error ? reason.message : 'Сервис недоступен.');
      });
    return () => controller.abort();
  }, [revision]);
  if (error)
    return (
      <div className="world-warning" role="alert">
        {unavailable && <strong>{unavailable} </strong>}
        {error}{' '}
        <button type="button" onClick={() => setRevision(revision + 1)}>
          Повторить
        </button>
      </div>
    );
  if (!data)
    return (
      <p className="world-muted" role="status">
        Загружаю данные…
      </p>
    );
  return children(data);
}
