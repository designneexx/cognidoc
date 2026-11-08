import { Link } from 'react-router-dom';
import type { PlanResult } from '../ask/api';
import type { ChatTurn } from '../ask/turn';
import { findPage, routeOf } from '../docs/doc';
import { MarkdownView } from './MarkdownView';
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

export function PlanView({ plan }: { plan: PlanResult }) {
  return (
    <div>
      <h3>Операции</h3>
      {plan.operations.length === 0 ? (
        <p>План не содержит операций.</p>
      ) : (
        <ol>
          {plan.operations.map((operation, index) => (
            <li key={index}>
              <strong>{operation.op}</strong>: <code>{operation.target}</code>
              {operation.reason ? ` — ${operation.reason}` : null}
            </li>
          ))}
        </ol>
      )}
      <p>
        Идентификатор плана: <code>{plan.id}</code>
      </p>
      <p>
        Адрес полного плана: <code>{plan.url}</code>
      </p>
      <p>План хранится в памяти сервиса и исчезнет после его перезапуска.</p>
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

  return (
    <div className={`ask__turn ask__turn--${message.role}`}>
      {message.process ? (
        <ProcessPanel value={message.process} open={processOpen} onToggle={onToggleProcess} />
      ) : null}

      {message.content ? (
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
