import { Link } from 'react-router-dom';
import type { PlanResult } from '../ask/api';
import type { ChatTurn } from '../ask/turn';
import { findPage, routeOf } from '../docs/doc';
import { AnswerSections } from './AnswerSections';
import { DiffView } from './DiffView';
import { MarkdownView } from './MarkdownView';
import { PipelineGraph } from './PipelineGraph';
import { ProcessPanel } from './ProcessPanel';

/**
 * Представления диалога: реплика, источники, план, заставка.
 *
 * Вынесено из AskWiki, чтобы там осталась только логика потока. Смешение
 * представления и потока дорого именно здесь: состояние обновляется по событию
 * на каждый кусок текста, и ошибка в разметке выглядит как ошибка в стриме.
 */

/**
 * Режимов два, а не три: разбор больше не отдельный экран, он подключается
 * сам, когда ответ не влезает в один вызов. Осталось то, что действительно
 * требует другого инструмента, — планировщик правок.
 */
export type Mode = 'ask' | 'plan';

export const EXAMPLES: Record<Mode, string[]> = {
  ask: [
    'Как запустить генерацию документации в этом проекте?',
    'Как система защищается от того, что модель выдумает факт?',
    'Что произойдёт, если разбор одного файла провалится?',
  ],
  plan: [],
};

export const MODE_LABELS: Record<Mode, string> = {
  ask: 'Спроси Вики',
  plan: 'Планировщик правок',
};

export const MODE_PLACEHOLDERS: Record<Mode, string> = {
  ask: 'Вопрос о проекте',
  plan: 'Задача для планировщика',
};

/**
 * Источники кликабельны: ответ без возможности проверить его — половина ответа.
 *
 * «Возможность: …» — не страница, открыть её нельзя, и ссылка вела бы в никуда.
 * В контексте модели она остаётся: именно она даёт связный ответ о назначении,
 * но читателю показывать её как источник нельзя.
 */
export function Sources({ paths }: { paths: readonly string[] }) {
  const readable = paths.filter((path) => !path.startsWith('возможность: '));

  if (readable.length === 0) return null;

  return (
    <p className="ask__sources">
      {readable.map((path) => (
        <Link key={path} to={routeOf(path)} className="ask__source" title={path}>
          {findPage(path)?.name ?? path}
        </Link>
      ))}
    </p>
  );
}

/**
 * План правки: шаги, изменения и — если не вышло — причина.
 *
 * Порядок задан полезностью. Шаги идут первыми и обязательны: именно по ним
 * видно, где и что менять, и они остаются, даже когда операции составить
 * не удалось. Diff вторым: он показывает саму правку. Список операций
 * последним и кратко — это техническая сводка, а не руководство.
 */
export function PlanView({ plan }: { plan: PlanResult }) {
  return (
    <div className="plan">
      <h3>Что менять</h3>

      {plan.steps.length === 0 ? (
        <p className="plan__missing">
          Пошагового руководства нет: модель не смогла назвать, где вносить правку.
        </p>
      ) : (
        <ol className="steps">
          {plan.steps.map((step) => (
            <li className="steps__item" key={`${step.order}-${step.file}`}>
              <p className="steps__head">
                <span className="steps__order">{step.order}</span>
                {step.title}
              </p>
              <p className="steps__where">
                <code>{step.file}</code>
                {step.entity ? ` · ${step.entity}` : ''}
                {step.place ? ` · ${step.place}` : ''}
              </p>
              <p className="steps__action">{step.action}</p>
              {step.why ? <p className="steps__why">Почему: {step.why}</p> : null}
            </li>
          ))}
        </ol>
      )}

      {plan.diffs.length > 0 ? (
        <>
          <h3>Изменения</h3>
          <DiffView diffs={plan.diffs} />
        </>
      ) : null}

      {plan.missing.length > 0 ? (
        <div className="plan__missing">
          Чего не хватило для полного плана:
          <ul>
            {plan.missing.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {plan.operations.length > 0 ? (
        <details className="plan__ops">
          <summary>Операции для применения ({plan.operations.length})</summary>
          <ol>
            {plan.operations.map((operation, index) => (
              <li key={index}>
                <strong>{operation.op}</strong>: <code>{operation.target}</code>
                {operation.reason ? ` — ${operation.reason}` : null}
              </li>
            ))}
          </ol>
        </details>
      ) : (
        <p className="plan__missing">
          Готовых изменений для применения нет — только руководство выше. Пошаговый план остаётся
          полезным: по нему правку можно сделать вручную.
        </p>
      )}

      <p className="steps__why">
        План хранится в памяти сервиса и исчезнет после перезапуска. Полный адрес:{' '}
        <code>{plan.url}</code>
      </p>
    </div>
  );
}

export function Bubble({
  message,
  processOpen,
  onToggleProcess,
}: {
  message: ChatTurn;
  processOpen: boolean;
  onToggleProcess: () => void;
}) {
  const streaming = message.streaming === true && message.process?.working === true;
  const hasSections = (message.sections?.length ?? 0) > 0;

  return (
    <div className={`ask__turn ask__turn--${message.role}`}>
      {message.process ? (
        <ProcessPanel value={message.process} open={processOpen} onToggle={onToggleProcess} />
      ) : null}

      {/* Граф идёт до текста: он отвечает на «что происходит» быстрее слов. */}
      {message.pipeline ? (
        <PipelineGraph nodes={message.pipeline.nodes} edges={message.pipeline.edges} />
      ) : null}

      {hasSections ? (
        <AnswerSections sections={message.sections ?? []} />
      ) : message.content ? (
        <div className={streaming ? 'ask__streaming' : undefined}>
          <MarkdownView markdown={message.content} />
        </div>
      ) : null}

      {message.plan ? <PlanView plan={message.plan} /> : null}
      <Sources paths={message.sources ?? []} />
    </div>
  );
}

export function Intro({
  mode,
  onPick,
  pending,
}: {
  mode: Mode;
  onPick: (question: string) => void;
  pending: boolean;
}) {
  if (mode === 'plan') {
    return (
      <p className="ask__intro">Опишите задачу, чтобы получить предлагаемый план изменений.</p>
    );
  }

  return (
    <div className="ask__intro">
      <p>
        Вики отвечает только по сгенерированному представлению проекта и ссылается на страницы. Если
        материала не хватит, он скажет, чего именно, и поищет ещё раз. Длинный ответ разбивается на
        разделы сам — переключать режим не нужно.
      </p>
      <ul className="ask__examples">
        {EXAMPLES[mode].map((example) => (
          <li key={example}>
            <button type="button" disabled={pending} onClick={() => onPick(example)}>
              {example}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
