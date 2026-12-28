import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { RunCredentials } from '../ask/chat';
import { researchPrompt } from '../ask/questions';
import type { ChatTurn } from '../ask/turn';
import type { ContinuationRead, Evidence, SourceFragment } from '../ask/verification';
import { sourceLink } from '../world/api';
import { SourceLink } from './SourceLink';
import './AnswerVerification.css';

function Location({ item, world }: { item: ContinuationRead; world: boolean }) {
  const { path, toLine } = item;
  const fromLine = item.fromLine ?? (toLine ? 1 : undefined);
  const label = (
    <code>
      {path}
      {fromLine && ':' + fromLine}
      {toLine && toLine !== fromLine && '–' + toLine}
    </code>
  );
  const separator = path.indexOf(':');
  const file = world ? path.slice(separator + 1) : path;
  // История может быть восстановлена из другого клиента. Внешний или
  // неоднозначный путь оставляем текстом, не открываем его в локальном проекте.
  if (!file || /(^[\\/]|:|(?:^|[\\/])\.\.(?:[\\/]|$))/.test(file)) return label;
  if (world) {
    if (separator <= 0) return label;
    return <Link to={sourceLink(path.slice(0, separator), file, fromLine)}>{label}</Link>;
  }
  return (
    <SourceLink path={file} line={fromLine}>
      {label}
    </SourceLink>
  );
}

function Quote({ item, world }: { item: SourceFragment; world: boolean }) {
  return (
    <div className="verification__quote">
      <Location item={item} world={world} />
      <pre>
        <code>{item.quote}</code>
      </pre>
    </div>
  );
}

function Findings({
  items,
  world,
  refuted,
}: {
  items: Evidence[];
  world: boolean;
  refuted?: boolean;
}) {
  if (!items.length)
    return (
      <div className="verification__empty">
        {refuted ? 'Нет опровергнутых утверждений.' : 'Нет подтверждённых утверждений.'}
      </div>
    );
  return (
    <div>
      <strong className={refuted ? 'verification__refuted' : 'verification__confirmed'}>
        {refuted ? 'Опровергнуто' : 'Подтверждено'} · {items.length}
      </strong>
      <ul>
        {items.map((item, index) => (
          <li key={index}>
            <div>{item.claim}</div>
            <div className="verification__basis">{item.reason}</div>
            <details>
              <summary>Свидетельства · {1 + (item.additional?.length ?? 0)}</summary>
              <Quote item={item} world={world} />
              {item.additional?.map((extra, i) => (
                <Quote key={i} item={extra} world={world} />
              ))}
            </details>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Notes({ title, items }: { title: string; items: string[] }) {
  if (!items.length) return null;
  return (
    <details>
      <summary>
        {title} · {items.length}
      </summary>
      <ul>
        {items.map((item, i) => (
          <li key={i}>{item}</li>
        ))}
      </ul>
    </details>
  );
}

type RefineProps = {
  disabled?: boolean;
  onRefine?: (question: string, parent?: RunCredentials) => void;
};

function OpenQuestions({
  title,
  items,
  run,
  disabled,
  onRefine,
}: RefineProps & { title: string; items: string[]; run: ChatTurn['run'] }) {
  const [selected, setSelected] = useState<string[]>([]);
  const [note, setNote] = useState('');
  if (!items.length) return null;
  if (!onRefine) return <Notes title={title} items={items} />;
  const chosen = items.filter((item) => selected.includes(item));
  const prompt = researchPrompt(chosen, note);
  return (
    <details className="verification__questions">
      <summary>
        {title} · {items.length}
      </summary>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (disabled || !chosen.length || prompt.length > 120_000) return;
          onRefine(prompt, run?.state === 'completed' ? run : undefined);
          setSelected([]);
          setNote('');
        }}
      >
        {items.map((item, i) => (
          <label key={i}>
            <input
              type="checkbox"
              disabled={disabled}
              checked={chosen.includes(item)}
              onChange={(event) =>
                setSelected(
                  event.target.checked ? [...chosen, item] : chosen.filter((q) => item !== q),
                )
              }
            />
            <span>{item}</span>
          </label>
        ))}
        <label className="ask__question-note">
          Дополнение к выбранным вопросам
          <textarea
            rows={2}
            maxLength={12_000}
            value={note}
            disabled={disabled}
            onChange={(event) => setNote(event.target.value)}
          />
        </label>
        {prompt.length > 120_000 && (
          <span role="alert">Сократите уточнение или выберите меньше вопросов.</span>
        )}
        <button type="submit" disabled={disabled || !chosen.length || prompt.length > 120_000}>
          Исследовать выбранные вопросы
        </button>
      </form>
    </details>
  );
}

export function AnswerVerification({
  message,
  disabled,
  onRefine,
}: RefineProps & { message: ChatTurn }) {
  const report = message.verification;
  if (message.role !== 'assistant' || !report) return null;
  const { confirmed, refuted, unresolved, explanation, basis, details } = report;
  const world = !!message.worldResult;
  // При наличии тела раздела его сводка не отображается в AnswerSections.
  const explained = message.sections?.length
    ? message.sections.some((section) =>
        (section.body.trim() ? section.body : section.summary).includes(explanation),
      )
    : message.content.includes(explanation);
  return (
    <details className="verification">
      <summary>
        <strong>Проверка ответа</strong>
        {!!confirmed.length && (
          <span className="verification__confirmed"> · подтверждено {confirmed.length}</span>
        )}
        {!!refuted.length && (
          <span className="verification__refuted"> · опровергнуто {refuted.length}</span>
        )}
        {(report.status === 'insufficient' ||
          report.status === 'unknown' ||
          !!unresolved.length) && <span className="verification__basis"> · есть замечания</span>}
      </summary>
      <div className="verification__report">
        {!explained && <div>{explanation}</div>}
        {!!basis?.length && (
          <details className="verification__sources">
            <summary>На чём основан ответ · {basis.length}</summary>
            <div className="verification__basis">
              Примеры строк, показанных модели. Оценки выводов приведены отдельно.
            </div>
            {basis.map((item, i) => (
              <div key={i}>
                <span className="verification__basis">
                  {item.kind === 'review' ? 'При уточнении ответа' : 'При подготовке ответа'}
                </span>
                {item.observation && <div>{item.observation}</div>}
                <Quote item={item} world={world} />
              </div>
            ))}
          </details>
        )}
        {details && (
          <div className="verification__basis">
            {details.checked
              ? 'Тезисов с оценкой Критика · ' + details.checked
              : 'Нет оценок Критика по отдельным тезисам.'}
            {!!details.checked && !confirmed.length && !refuted.length && (
              <div>Для вердикта не хватило проверяемых свидетельств.</div>
            )}
          </div>
        )}
        {(!details || !!confirmed.length) && <Findings items={confirmed} world={world} />}
        {(!details || !!refuted.length) && <Findings items={refuted} world={world} refuted />}
        {details ? (
          <>
            <Notes title="Тезисы без вердикта" items={details.claims} />
            {!!details.covered?.length && (
              <details>
                <summary>Вопросы с подтверждённым тезисом · {details.covered.length}</summary>
                <ul>
                  {details.covered.map(({ question, claim }, i) => (
                    <li key={i}>
                      <strong>{question}</strong>
                      <div>{claim}</div>
                    </li>
                  ))}
                </ul>
              </details>
            )}
            <OpenQuestions
              title={
                details.covered
                  ? 'Вопросы без подтверждённого ответа'
                  : 'Вопросы после исследования'
              }
              items={details.questions}
              run={message.run}
              disabled={disabled}
              onRefine={onRefine}
            />
            <Notes title="Журнал Критика" items={details.followUps} />
            <Notes title="Замечания к ссылкам" items={details.citations} />
            <Notes title="Ограничения проверки" items={details.limits} />
            {!!details.read?.length && (
              <details>
                <summary>Предложено дочитать · {details.read.length}</summary>
                <ul>
                  {details.read.map((item, index) => (
                    <li key={index}>
                      <Location item={item} world={world} />
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </>
        ) : unresolved.length ? (
          <div>
            <strong>Осталось проверить · {unresolved.length}</strong>
            <ul>
              {unresolved.map((gap, index) => (
                <li key={index}>{gap}</li>
              ))}
            </ul>
          </div>
        ) : (
          <div className="verification__empty">Нет открытых вопросов по результатам проверки.</div>
        )}
        {!details && (
          <small>
            Критик оценивает отдельные утверждения по коду. Система сверяет цитаты с прочитанными
            строками.
          </small>
        )}
      </div>
    </details>
  );
}
