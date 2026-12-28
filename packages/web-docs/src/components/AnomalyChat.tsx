import type {
  AnomalyReport,
  AnomalySearchResult,
  AnomalySignal,
  AnomalyTurn,
} from '@cognidoc/contracts';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { loadAnomalies } from '../ask/anomalies';
import {
  AnomalyConflict,
  anomalyHistory,
  searchAnomalies,
  type AnomalyScope,
  type AnomalyThread,
} from '../ask/anomalyChat';
import { sourceLink } from '../world/api';
import { AnomalyAudit } from './AnomalyAudit';
import { AnomalyCard } from './AnomalyCard';
import { usageSummary } from './AnswerUsage';
import { SourceLink } from './SourceLink';

/** У одного узла могут быть разные гипотезы. Открываем только отчёт по этой формулировке. */
function Suggestion({ item, result }: { item: AnomalySignal; result: AnomalySearchResult }) {
  const { projectId, generatedAt, galaxyName } = result;
  const [opened, setOpened] = useState(false);
  const [report, setReport] = useState<AnomalyReport>();
  const [notice, setNotice] = useState('');
  useEffect(() => {
    if (!opened || report) return;
    const controller = new AbortController();
    void loadAnomalies(galaxyName, controller.signal, item.id.slice('node:'.length))
      .then((data) => {
        if (controller.signal.aborted) return;
        if (projectId !== data.projectId || generatedAt !== data.generatedAt)
          setNotice('Граф изменился. Повторите поиск по новой публикации.');
        else
          setReport(
            (current) =>
              current ??
              data.reports.find((r) => r.id === item.id && r.question === item.observation),
          );
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted)
          setNotice(
            reason instanceof Error ? reason.message : 'Не удалось загрузить прошлый отчёт.',
          );
      });
    return () => controller.abort();
  }, [opened, report, item.id, item.observation, projectId, generatedAt, galaxyName]);
  return (
    <>
      <AnomalyCard
        suggestion
        item={item}
        projectId={projectId}
        generatedAt={generatedAt}
        galaxyName={galaxyName}
        report={report}
        onOpen={() => setOpened(true)}
        onResult={setReport}
      />
      {notice && !report && <p role="alert">{notice}</p>}
    </>
  );
}

function Result({ result }: { result: AnomalySearchResult }) {
  const { galaxyName, generatedAt, signals, summary, paths, partial } = result;
  return (
    <section className="anomaly-response">
      <div className="anomaly-row">
        {galaxyName && <strong>{galaxyName}</strong>}
        {generatedAt && (
          <time className="anomaly-note" dateTime={generatedAt}>
            Публикация · {new Date(generatedAt).toLocaleString('ru-RU')}
          </time>
        )}
        {partial && <span className="anomaly-status">Неполная выборка</span>}
      </div>
      <p>{summary}</p>
      <AnomalyAudit result={result} />
      {paths.length > 0 && (
        <details className="anomaly-note">
          <summary>Файлы · {paths.length}</summary>
          <ul>
            {paths.map((path) => (
              <li key={path}>
                {galaxyName ? (
                  <Link to={sourceLink(galaxyName, path)}>{path}</Link>
                ) : (
                  <SourceLink path={path}>{path}</SourceLink>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
      {signals.map((item) => (
        <Suggestion key={item.id} item={item} result={result} />
      ))}
      {!result.audit && !signals.length && !partial && (
        <p className="anomaly-note">
          В этой выборке нет гипотез для проверки. Уточните сценарий или укажите файл.
        </p>
      )}
    </section>
  );
}

export function AnomalyExchange({ turn, latest }: { turn: AnomalyTurn; latest: boolean }) {
  const [visited, setVisited] = useState(latest);
  return (
    <details
      className="anomaly-exchange"
      open={latest}
      onToggle={(event) => {
        if (event.currentTarget.open) setVisited(true);
      }}
    >
      <summary>{turn.question}</summary>
      {visited && (
        <>
          <div className="anomaly-row anomaly-note">
            <time dateTime={turn.createdAt}>
              Поиск · {new Date(turn.createdAt).toLocaleString('ru-RU')}
            </time>
            <span>
              {usageSummary({ ...turn, pages: turn.results.length })} · вызовов модели {turn.calls}
            </span>
          </div>
          {turn.results.map((result) => (
            <Result key={result.galaxyName ?? ''} result={result} />
          ))}
          {!turn.results.length && (
            <p>Нет данных для проверки. Попробуйте указать файл или функцию.</p>
          )}
        </>
      )}
    </details>
  );
}

type Action = 'load' | 'search' | 'clear';

/** История принадлежит серверу. При переключении области родитель меняет key. */
export function AnomalyChat(scope: AnomalyScope) {
  const [thread, setThread] = useState<AnomalyThread>();
  const [question, setQuestion] = useState('');
  const [pending, setPending] = useState<Action>();
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(false);
  const active = useRef<AbortController | undefined>(undefined);
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const canSend = !!thread && !!question.trim() && !pending && !confirm;

  async function run(action: Action) {
    if (active.current || (action === 'search' && !canSend)) return;
    const controller = new AbortController();
    const { signal } = controller;
    active.current = controller;
    setPending(action);
    setConfirm(false);
    setError('');
    setNote(
      action === 'search'
        ? 'Подбираю материалы…'
        : action === 'clear'
          ? 'Очищаю чат…'
          : 'Загружаю чат…',
    );
    try {
      const next =
        action === 'search'
          ? await searchAnomalies(scope, thread!.revision, question, signal, setNote)
          : await anomalyHistory(scope, signal, action === 'clear' ? thread!.revision : undefined);
      if (signal.aborted) return;
      setThread(next);
      setNote('');
      if (action !== 'load') setQuestion('');
      if (action === 'search')
        requestAnimationFrame(() =>
          log.current?.lastElementChild?.scrollIntoView({ block: 'nearest' }),
        );
    } catch (reason) {
      if (signal.aborted) return;
      setNote('');
      if (reason instanceof AnomalyConflict) {
        setError(
          'Чат изменился в другом окне. Обновите историю и проверьте вопрос перед отправкой.',
        );
        setThread(undefined);
      } else setError(reason instanceof Error ? reason.message : 'Не удалось получить ответ.');
    } finally {
      if (active.current === controller) {
        active.current = undefined;
        setPending(undefined);
      }
    }
  }

  useEffect(() => {
    void run('load');
    return () => {
      active.current?.abort();
      active.current = undefined;
    };
  }, []);

  function stop() {
    active.current?.abort();
    active.current = undefined;
    setPending(undefined);
    setNote('Поиск остановлен. Вопрос можно изменить и отправить снова.');
  }

  return (
    <section className="anomaly-chat" aria-label="Чат поиска аномалий">
      <div className="anomaly-row anomaly-chat-top">
        <h2>Поиск с моделью</h2>
        {confirm ? (
          <div className="anomaly-row">
            <span>Удалить всю историю этого чата?</span>
            <button type="button" onClick={() => void run('clear')}>
              Удалить историю
            </button>
            <button type="button" onClick={() => setConfirm(false)}>
              Отмена
            </button>
          </div>
        ) : (
          !!thread?.turns.length && (
            <button type="button" disabled={!!pending} onClick={() => setConfirm(true)}>
              Очистить чат
            </button>
          )
        )}
      </div>
      <div ref={log}>
        {thread?.turns.map((turn, i) => (
          <AnomalyExchange
            key={turn.createdAt}
            turn={turn}
            latest={i === thread.turns.length - 1}
          />
        ))}
      </div>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void run('search');
        }}
      >
        <textarea
          ref={input}
          rows={2}
          maxLength={2000}
          value={question}
          disabled={pending === 'search' || pending === 'clear'}
          onChange={(event) => setQuestion(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void run('search');
            }
          }}
          aria-label="Вопрос о возможной ошибке"
          placeholder={
            thread?.turns.length
              ? 'Уточните условия или попросите проверить другую часть кода'
              : 'Опишите симптом, укажите функцию или спросите, где возможна ошибка'
          }
        />
        <div className="anomaly-row anomaly-chat-bottom">
          {note ? (
            <span role="status" className="anomaly-note">
              {note}
            </span>
          ) : !thread?.turns.length && !question ? (
            <button
              type="button"
              className="anomaly-example"
              onClick={() => {
                setQuestion('Попробуй проанализировать ответы Спроси Вики на возможные баги.');
                input.current?.focus();
              }}
            >
              Пример · Ошибки в ответах Спроси Вики
            </button>
          ) : (
            <span className="anomaly-note">Enter — отправить · Shift + Enter — новая строка</span>
          )}
          {pending === 'search' ? (
            <button key="stop" type="button" onClick={stop}>
              Остановить поиск
            </button>
          ) : (
            <button key="submit" type="submit" className="anomaly-primary" disabled={!canSend}>
              {thread?.turns.length ? 'Продолжить поиск' : 'Найти аномалии'}
            </button>
          )}
        </div>
      </form>
      {error && (
        <div className="anomaly-row" role="alert">
          {error}
          <button type="button" onClick={() => void run('load')}>
            Обновить историю
          </button>
        </div>
      )}
    </section>
  );
}
