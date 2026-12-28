import type { AnomalySearchResult, AnomalySearchStep } from '@cognidoc/contracts';
import { Link } from 'react-router-dom';
import { sourceLink } from '../world/api';
import { SourceLink } from './SourceLink';

type Step = AnomalySearchStep;
type Check = Step['checks'][number];
type Read = Step['reads'][number];

const stages = {
  route: 'Выбор файлов',
  inspect: 'Поиск рисков',
  reread: 'Проверка с новым кодом',
  retry: 'Повторная попытка',
};
const failure = {
  budget: 'Материалы не поместились в окно модели.',
  unavailable: 'Вызов модели не удался.',
  truncated: 'Ответ оборвался на лимите токенов.',
  invalid: 'Не удалось разобрать ответ или сверить цитаты.',
};
const readStatus = {
  read: 'Прочитан',
  outside: 'Вне доступного списка',
  stale: 'Версия отличается от публикации',
  unavailable: 'Не удалось прочитать',
  repeat: 'Уже запрашивался',
  empty: 'Не удалось выделить код узла',
  rounds: 'Достигнут лимит кругов',
  limit: 'Достигнут лимит чтения файлов',
};
const via = {
  graph: 'по связям графа',
  request: 'по запросу модели',
  selection: 'первичный отбор',
};
const assessment = {
  supported: 'Подтверждено',
  refuted: 'Опровергнуто',
  unknown: 'Недостаточно данных',
  hypothesis: 'Предварительная гипотеза',
  rejected: 'Отклонено',
};

function Address({
  path,
  from,
  to,
  galaxyName,
}: {
  path: string;
  from: number;
  to: number;
  galaxyName?: string;
}) {
  const label = path + ':' + from + (from === to ? '' : '–' + to);
  return galaxyName ? (
    <Link to={sourceLink(galaxyName, path, from)}>{label}</Link>
  ) : (
    <SourceLink path={path} line={from}>
      {label}
    </SourceLink>
  );
}

function Observation({
  step,
  check,
  galaxyName,
}: {
  step: Step;
  check: Check;
  galaxyName?: string;
}) {
  const { statement, status, reason, evidence } = check;
  const source = step.fragments.find((f) => f.id === evidence?.source);
  return (
    <div className="anomaly-evidence">
      <strong data-status={status}>{assessment[status]}</strong>
      <p>{statement}</p>
      <p>
        {status === 'hypothesis' && 'Что проверить — '}
        {reason}
      </p>
      {source && evidence && (
        <>
          <Address
            path={source.path}
            from={evidence.fromLine}
            to={evidence.toLine}
            galaxyName={galaxyName}
          />
          <pre>
            <code>{evidence.quote}</code>
          </pre>
        </>
      )}
    </div>
  );
}

function Reads({ reads }: { reads: Read[] }) {
  return (
    <ul>
      {reads.map(({ path, status, via: kind }, i) => (
        <li key={i}>
          {path} · {readStatus[status]} ({via[kind]})
        </li>
      ))}
    </ul>
  );
}

export function AnomalyAudit({ result }: { result: AnomalySearchResult }) {
  const { audit, galaxyName, paths } = result;
  if (!audit?.steps.length) return null;
  const { steps, maxFiles, maxRounds } = audit;
  const final = steps.at(-1)!;
  const rounds = steps.filter((s) => s.stage === 'inspect' || s.stage === 'reread').length;
  const observations = final.checks.filter(
    (c) => c.status !== 'rejected' && c.status !== 'hypothesis',
  );
  const missed = steps
    .flatMap((s) => s.reads)
    .filter((r) => r.status !== 'read' && (!paths.includes(r.path) || r.status === 'repeat'));
  const shown = new Set(steps.flatMap((s) => s.fragments.map((f) => f.path))).size;
  return (
    <div className="anomaly-audit anomaly-note">
      <div className="anomaly-row">
        <strong>Ход проверки</strong>
        <span>
          Передано файлов · {shown} (лимит {maxFiles})
        </span>
        <span>
          Кругов анализа · {rounds} из {maxRounds}
        </span>
      </div>
      {observations.length > 0 && (
        <details open={result.signals.length === 0}>
          <summary>Оценки модели по коду · {observations.length}</summary>
          <p>
            Система сверила цитаты. Оценки относятся к поведению кода. Для вывода о дефекте нужно
            отдельное расследование.
          </p>
          {observations.map((c, i) => (
            <Observation key={i} check={c} step={final} galaxyName={galaxyName} />
          ))}
        </details>
      )}
      {!!missed.length && (
        <details open>
          <summary>Ограничения чтения · {missed.length}</summary>
          <Reads reads={missed} />
        </details>
      )}
      <details>
        <summary>Журнал поиска · этапов {steps.length}</summary>
        <p>
          Диапазоны учитывают сокращение кода под окно модели. Оценки до последнего этапа
          предварительные. Отказ принять цитату не опровергает гипотезу.
        </p>
        {steps.map((step, i) => (
          <section key={i}>
            <div className="anomaly-row">
              <strong>
                {i + 1}. {stages[step.stage]}
              </strong>
              <span>Вызовов · {step.calls}</span>
              <span>{step.elapsedMs.toLocaleString('ru-RU')} мс</span>
            </div>
            {step.outcome !== 'ok' && <p className="anomaly-status">{failure[step.outcome]}</p>}
            {step.fragments.length > 0 && (
              <details>
                <summary>Переданные фрагменты · {step.fragments.length}</summary>
                <ul>
                  {step.fragments.map((f) => (
                    <li key={f.id}>
                      {f.id} · {f.node} ·{' '}
                      <Address
                        path={f.path}
                        from={f.fromLine}
                        to={f.toLine}
                        galaxyName={galaxyName}
                      />
                      {' · '}
                      {f.chars.toLocaleString('ru-RU')} знаков{f.partial && ' · часть узла'}
                    </li>
                  ))}
                </ul>
              </details>
            )}
            {!!step.reads.length && <Reads reads={step.reads} />}
            {step.checks
              .filter((c) => step !== final || c.status === 'rejected')
              .map((c, j) => (
                <Observation key={j} check={c} step={step} galaxyName={galaxyName} />
              ))}
          </section>
        ))}
      </details>
    </div>
  );
}
