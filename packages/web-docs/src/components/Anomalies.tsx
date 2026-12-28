import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { loadAnomalies, type AnomalyList } from '../ask/anomalies';
import { visualizationLink, type World } from '../world/api';
import { Request } from '../world/Request';
import { AnomalyCard } from './AnomalyCard';
import { AnomalyChat } from './AnomalyChat';
import './Anomalies.css';

const PAGE_SIZE = 20;
function Signals({
  data,
  query,
  galaxyName,
}: {
  data: AnomalyList;
  query: string;
  galaxyName?: string;
}) {
  const [reports, setReports] = useState(() => new Map(data.reports.map((r) => [r.id, r])));
  const [limit, setLimit] = useState(PAGE_SIZE);
  const matches = query
    ? data.signals.filter((item) =>
        [
          item.title,
          item.observation,
          item.expectation,
          ...item.evidence.map((e) => e.relPath),
        ].some((value) => value.toLowerCase().includes(query)),
      )
    : data.signals;
  if (!data.signals.length)
    return (
      <p className="anomaly-note">
        {data.collected
          ? 'В этой публикации сигналы не найдены.'
          : 'Сигналы ещё не собраны. Обновите документацию в режиме с узловым графом.'}
      </p>
    );
  return (
    <>
      <p className="anomaly-note">
        Сигналов · {matches.length}
        {query && ' из ' + data.signals.length}
        {'　'}Публикация ·{' '}
        <time dateTime={data.generatedAt}>
          {new Date(data.generatedAt).toLocaleString('ru-RU')}
        </time>
      </p>
      {matches.slice(0, limit).map((item) => (
        <AnomalyCard
          key={item.id}
          item={item}
          projectId={data.projectId}
          galaxyName={galaxyName}
          generatedAt={data.generatedAt}
          report={reports.get(item.id)}
          onResult={(report) => setReports((prev) => new Map(prev).set(item.id, report))}
        />
      ))}
      {matches.length > limit && (
        <button type="button" onClick={() => setLimit(limit + PAGE_SIZE)}>
          Показать ещё
        </button>
      )}
    </>
  );
}

/** Данные каждой галактики и отчёты одного поколения живут в отдельном экземпляре списка. */
export function Anomalies({ world }: { world?: World }) {
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState('');
  const [revision, setRevision] = useState(0);
  const nodeId = params.get('nodeId');
  if (nodeId) {
    const galaxyName = params.get('galaxyName') || undefined;
    const generatedAt = params.get('generatedAt');
    const valid = world ? world.galaxies.some((g) => g.galaxyName === galaxyName) : !galaxyName;
    return (
      <section className="anomalies" aria-label="Проверка гипотезы">
        <Link
          to={
            valid && galaxyName
              ? '/anomalies?galaxy=' + encodeURIComponent(galaxyName)
              : '/anomalies'
          }
        >
          ← Все аномалии
        </Link>
        <h1>Проверка гипотезы</h1>
        {galaxyName && <h2>{galaxyName}</h2>}
        {!valid || !generatedAt ? (
          <p role="alert">
            Не удалось определить галактику или публикацию. Выберите узел в актуальном графе.
          </p>
        ) : (
          <Request
            key={JSON.stringify([nodeId, generatedAt, galaxyName])}
            load={(signal) => loadAnomalies(galaxyName, signal, nodeId)}
          >
            {(data) =>
              data.generatedAt === generatedAt &&
              data.signals.length === 1 &&
              data.signals[0]?.kind === 'manual' &&
              data.signals[0]?.id === 'node:' + nodeId ? (
                <Signals data={data} galaxyName={galaxyName} query="" />
              ) : (
                <p role="alert">
                  Публикация изменилась или узел недоступен.{' '}
                  <Link to={galaxyName ? visualizationLink(galaxyName) : '/visualization'}>
                    Выберите узел в актуальном графе
                  </Link>
                </p>
              )
            }
          </Request>
        )}
      </section>
    );
  }
  const selected = world ? params.get('galaxy') || '' : '';
  const galaxies = world
    ? world.galaxies.map((g) => g.galaxyName).filter((name) => !selected || selected === name)
    : [undefined];
  return (
    <section className="anomalies" aria-label="Аномалии">
      <div className="anomaly-row anomaly-page-top">
        <h1>Аномалии</h1>
        {world && (
          <select
            aria-label="Галактика"
            value={selected}
            onChange={(event) =>
              setParams(event.target.value ? { galaxy: event.target.value } : {})
            }
          >
            <option value="">Вся вселенная</option>
            {world.galaxies.map(({ galaxyName }) => (
              <option key={galaxyName}>{galaxyName}</option>
            ))}
          </select>
        )}
      </div>
      <p className="anomaly-note">
        Опишите проблему в чате или выберите узел в{' '}
        <Link to={world ? visualizationLink(selected) : '/visualization'}>визуализации</Link>.{' '}
        Каждую гипотезу можно отдельно проверить по исходникам.
      </p>
      {galaxies.length ? (
        <AnomalyChat
          key={JSON.stringify([world?.universe, selected])}
          world={world}
          galaxyName={selected || undefined}
        />
      ) : (
        <p role="alert">Галактика недоступна. Выберите другую область поиска.</p>
      )}
      <h2>Сигналы при генерации</h2>
      <p className="anomaly-note">
        Автоматические правила ищут несовпадение HTTP-методов и рост суммы при расчёте скидки.
        Другие сценарии можно проверить в чате выше.
      </p>
      <div className="anomaly-row anomaly-filters">
        <input
          type="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          aria-label="Поиск по аномалиям"
          placeholder="Фильтр по описанию или пути"
        />
        <button type="button" onClick={() => setRevision((value) => value + 1)}>
          Обновить список
        </button>
      </div>
      {galaxies.map((galaxyName) => (
        <section key={JSON.stringify([revision, galaxyName])}>
          {galaxyName && <h2>{galaxyName}</h2>}
          <Request load={(signal) => loadAnomalies(galaxyName, signal)}>
            {(data) => (
              <Signals data={data} query={search.trim().toLowerCase()} galaxyName={galaxyName} />
            )}
          </Request>
        </section>
      ))}
    </section>
  );
}
