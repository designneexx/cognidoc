import type { AnomalyEvidence, AnomalyReport, AnomalySignal } from '@cognidoc/contracts';
import { useEffect, useId, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { investigateAnomaly } from '../ask/anomalies';
import { chatActions } from '../ask/sessions';
import { sourceLink, visualizationLink } from '../world/api';
import { usageSummary } from './AnswerUsage';
import { SourceLink } from './SourceLink';

const basis = { naming: 'по именам в коде', contract: 'по контракту', usage: 'по использованию' };
const kinds = { arithmetic: 'Вычисления', 'http-method': 'Метод HTTP', manual: 'Своя гипотеза' };
const roles = {
  observation: 'Наблюдение',
  expectation: 'Ожидание',
  counterexample: 'Контрпример',
  context: 'Контекст',
};
const freshness = {
  current: 'Проверен',
  stale: 'Устарел',
  unavailable: 'Недоступен',
  unknown: 'Актуальность неизвестна',
};
const verdicts = {
  supported: 'Подтверждено',
  refuted: 'Опровергнуто',
  insufficient_evidence: 'Мало данных',
  unverified: 'Не проверено',
};
const statuses = {
  inconclusive: 'Остались вопросы',
  refuted: 'Гипотеза отклонена',
  intentional: 'Соответствует требованию',
  confirmed: 'Дефект подтверждён',
};

type Scope = { projectId: string; galaxyName?: string };

function Evidence({
  source,
  projectId,
  galaxyName,
  anchor,
  index,
}: Scope & {
  source: AnomalyEvidence & { freshness?: keyof typeof freshness };
  anchor: string;
  index: number;
}) {
  const { relPath, fromLine, toLine } = source;
  const path = relPath + ':' + fromLine + (fromLine === toLine ? '' : '–' + toLine);
  // У соседнего контракта может быть точно такой же путь в другой галактике.
  const local = source.projectId === projectId;
  const graph = galaxyName ? visualizationLink(galaxyName) + '&inside=1&' : '/visualization?';
  return (
    <div className="anomaly-evidence" id={anchor + index} tabIndex={-1}>
      <div className="anomaly-row">
        <code title={source.id}>E{index + 1}</code>
        <strong>{roles[source.role]}</strong>
        {source.freshness && (
          <span data-status={source.freshness}>{freshness[source.freshness]}</span>
        )}
      </div>
      <div className="anomaly-row">
        {!local ? (
          <code>
            {source.projectId} / {path}
          </code>
        ) : galaxyName ? (
          <Link to={sourceLink(galaxyName, relPath, fromLine)}>{path}</Link>
        ) : (
          <SourceLink path={relPath} line={fromLine}>
            {path}
          </SourceLink>
        )}
        {local && <Link to={graph + 'file=' + encodeURIComponent(relPath)}>Граф файла ↗</Link>}
      </div>
      {source.excerpt && <pre>{source.excerpt}</pre>}
    </div>
  );
}

function reveal(id: string) {
  const row = document.getElementById(id);
  const details = row?.closest('details');
  if (details) details.open = true;
  row?.focus();
}

function Review({
  report,
  anchor,
  manual,
}: {
  report: AnomalyReport;
  anchor: string;
  manual: boolean;
}) {
  const findings = [
    ['Поведение', report.behavior],
    ['Ожидание', report.expectation],
    ['Дефект', report.defect],
    ['Причина сбоя', report.cause],
  ] as const;
  return (
    <section className="anomaly-review" aria-label="Итоги расследования">
      <h3>Последняя проверка</h3>
      <p className="anomaly-note">
        <time dateTime={report.checkedAt}>
          {new Date(report.checkedAt).toLocaleString('ru-RU')}
        </time>
        {' · '}
        {usageSummary({ ...report, pages: report.evidence.length })} · вызовов модели {report.calls}
      </p>
      <p className="anomaly-note">Выводы и актуальность источников указаны на момент проверки.</p>
      {report.question && (
        <p>
          <strong>{manual ? 'Гипотеза' : 'Вопрос'}</strong> · {report.question}
        </p>
      )}
      {report.requirement && (
        <p>
          <strong>Требование</strong> · {report.requirement}
        </p>
      )}
      {findings.map(([title, finding]) => (
        <div className="anomaly-finding" key={title}>
          <div className="anomaly-row">
            <strong>{title}</strong>
            <span data-status={finding.status}>{verdicts[finding.status]}</span>
            {finding.evidence.map((key) => {
              const index = report.evidence.findIndex((e) => e.id === key);
              return index < 0 ? null : (
                <button
                  type="button"
                  key={key}
                  aria-controls={anchor + index}
                  title={key}
                  onClick={() => reveal(anchor + index)}
                >
                  E{index + 1}
                </button>
              );
            })}
          </div>
          <p>{finding.statement}</p>
          {finding.reason !== finding.statement && <p className="anomaly-note">{finding.reason}</p>}
        </div>
      ))}
    </section>
  );
}

function Notes({ title, items }: { title: string; items: string[] }) {
  if (!items.length) return null;
  return (
    <div>
      <h3>{title}</h3>
      <ul>
        {items.map((text, i) => (
          <li key={i}>{text}</li>
        ))}
      </ul>
    </div>
  );
}

type CardProps = Scope & {
  generatedAt: string;
  item: AnomalySignal;
  report?: AnomalyReport;
  suggestion?: boolean;
  onOpen?: () => void;
  onResult: (report: AnomalyReport) => void;
};

export function AnomalyCard({
  item,
  generatedAt,
  projectId,
  galaxyName,
  report,
  suggestion,
  onOpen,
  onResult,
}: CardProps) {
  const navigate = useNavigate();
  const manual = item.kind === 'manual';
  const [question, setQuestion] = useState(
    report?.question ?? (suggestion ? item.observation : ''),
  );
  const [expectation, setExpectation] = useState(report?.requirement ?? '');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [cancelled, setCancelled] = useState(false);
  const active = useRef<AbortController | undefined>(undefined);
  const result = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(
    () => () => {
      active.current?.abort();
      active.current = undefined;
    },
    [],
  );

  async function investigate() {
    if (active.current || (manual && !question.trim())) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(true);
    setCancelled(false);
    setError('');
    try {
      const next = await investigateAnomaly(
        { galaxyName, generatedAt, id: item.id, question, expectation },
        controller.signal,
      );
      if (!controller.signal.aborted) {
        onResult(next);
        requestAnimationFrame(() => result.current?.focus());
      }
    } catch (reason) {
      if (!controller.signal.aborted)
        setError(reason instanceof Error ? reason.message : 'Не удалось выполнить проверку.');
    } finally {
      if (active.current === controller) {
        active.current = undefined;
        setPending(false);
      }
    }
  }

  function openChat(mode: 'ask' | 'plan') {
    const chatId = chatActions.create(mode, galaxyName ? { scope: { galaxyName } } : undefined);
    const task =
      mode === 'ask'
        ? 'Проверь гипотезу и найди возможные контрпримеры.'
        : 'Перепроверь гипотезу и подготовь план правок, только если нарушение требования подтвердится.';
    const paths = item.evidence
      .filter((e) => e.projectId === projectId)
      .map((e) => e.relPath + ':' + e.fromLine);
    chatActions.setDraft(
      chatId,
      [
        task,
        item.title,
        !manual && item.observation,
        [...new Set(paths)].join(', '),
        expectation.trim() && 'Ожидание пользователя — ' + expectation.trim(),
        manual && question.trim() ? 'Проверяемая гипотеза — ' + question.trim() : question.trim(),
      ]
        .filter(Boolean)
        .join('\n'),
    );
    navigate('/ask/' + encodeURIComponent(chatId));
  }

  const evidence = report?.evidence ?? item.evidence;
  return (
    <details
      className="anomaly-card"
      open={(manual && !suggestion) || undefined}
      onToggle={(event) => {
        if (event.currentTarget.open) onOpen?.();
      }}
    >
      <summary>
        <div>
          <span className="anomaly-note">
            {suggestion && item.evidence[0]
              ? item.evidence[0].relPath + ':' + item.evidence[0].fromLine
              : kinds[item.kind]}
          </span>
          <strong>{item.title}</strong>
        </div>
        <span className="anomaly-status" data-status={report?.status}>
          {pending
            ? 'Идёт проверка…'
            : report
              ? statuses[report.status]
              : manual && !suggestion
                ? 'Узел'
                : 'Гипотеза'}
        </span>
      </summary>
      <div className="anomaly-body">
        {(!manual || suggestion) && (
          <div className="anomaly-compare">
            <div>
              <h3>{suggestion ? 'Что проверить' : 'По исходному коду'}</h3>
              <p>{item.observation}</p>
            </div>
            {!suggestion && (
              <div>
                <h3>
                  Ожидание <span className="anomaly-note">{basis[item.basis]}</span>
                </h3>
                <p>{item.expectation}</p>
              </div>
            )}
          </div>
        )}
        <div tabIndex={-1} ref={result}>
          {report && <Review report={report} anchor={id} manual={manual} />}
        </div>
        <Notes title="Другие объяснения" items={report?.alternatives ?? item.alternatives} />
        <Notes title="Что осталось проверить" items={report?.missing ?? item.missing} />
        <details className="anomaly-sources" open={(manual && !report) || undefined}>
          <summary>Свидетельства · {evidence.length}</summary>
          {evidence.map((source, index) => (
            <Evidence
              key={source.id}
              anchor={id}
              index={index}
              source={source}
              projectId={projectId}
              galaxyName={galaxyName}
            />
          ))}
        </details>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void investigate();
          }}
        >
          <div className="anomaly-compare">
            <label>
              {manual ? 'Проверяемое утверждение' : 'Наблюдение или вопрос'}
              <textarea
                maxLength={1000}
                required={manual}
                value={question}
                disabled={pending}
                onChange={(event) => setQuestion(event.target.value)}
                placeholder={
                  manual
                    ? 'При каких входных данных и что делает узел?'
                    : 'При каких условиях проявился сбой?'
                }
              />
            </label>
            <label>
              Ожидаемое поведение
              <textarea
                maxLength={1000}
                value={expectation}
                disabled={pending}
                aria-label="Ожидаемое поведение"
                aria-describedby={id + '-requirement'}
                onChange={(event) => setExpectation(event.target.value)}
                placeholder="Укажите входные данные и ожидаемый результат"
              />
              <span className="anomaly-note" id={id + '-requirement'}>
                Для подтверждения дефекта укажите здесь действующее требование для этих входных
                данных. Без него можно проверить только поведение кода.
              </span>
            </label>
          </div>
          <p className="anomaly-note" id={id}>
            {suggestion
              ? 'Проверьте формулировку гипотезы перед запуском.'
              : manual
                ? 'Сформулируйте гипотезу как утверждение. Например, «при скидке 0,25 цена 1000 возрастает до 4000».'
                : 'Оба поля необязательны.'}{' '}
            Расследование может потребовать вызовов модели.
          </p>
          <div className="anomaly-row">
            {pending ? (
              <>
                <span role="status">Проверяю свидетельства и возможные объяснения…</span>
                <button
                  type="button"
                  onClick={() => {
                    active.current?.abort();
                    active.current = undefined;
                    setPending(false);
                    setCancelled(true);
                  }}
                >
                  Остановить
                </button>
              </>
            ) : (
              <>
                <button
                  type="submit"
                  disabled={manual && !question.trim()}
                  className="anomaly-primary"
                  aria-describedby={id}
                >
                  {report ? 'Проверить снова' : 'Расследовать'}
                </button>
                <button type="button" onClick={() => openChat('ask')}>
                  Спросить Вики
                </button>
                <button type="button" onClick={() => openChat('plan')}>
                  В Планировщик правок
                </button>
              </>
            )}
          </div>
          {cancelled && <p role="status">Запрос остановлен.</p>}
          {error && <p role="alert">{error}</p>}
        </form>
      </div>
    </details>
  );
}
