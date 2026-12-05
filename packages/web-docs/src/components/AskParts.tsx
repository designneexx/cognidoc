import { Link } from 'react-router-dom';
import type { FileDiff, FileReport, PlanResult, PlanStep } from '../ask/api';
import { fileLabel, toneOf } from '../ask/fileStatus';
import type { ChatTurn, PlanDraft } from '../ask/turn';
import { findPage, routeOf } from '../docs/doc';
import { AnswerSections } from './AnswerSections';
import { CallTraceGraph } from './CallTraceGraph';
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
export type Mode = 'ask' | 'plan' | 'askShort';

export type AskExamples = readonly string[];

export const MODE_LABELS: Record<Mode, string> = {
  ask: 'Спроси Вики',
  plan: 'Планировщик правок',
  askShort: 'Спроси Вики (коротко)',
};

export const MODE_PLACEHOLDERS: Record<Mode, string> = {
  ask: 'Вопрос о проекте',
  plan: 'Задача для планировщика',
  askShort: 'Спроси Вики (коротко)',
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
 * Изменения файла, относящиеся к шагу.
 *
 * Сопоставление по пути: шаг называет файл, diff — тоже. Точнее связать их
 * нельзя и не нужно: правок в одном файле обычно одна-две, и показать обе
 * рядом со шагом полезнее, чем прятать их в общий блок.
 */
function diffFor(diffs: FileDiff[], path: string): FileDiff[] {
  return diffs.filter((diff) => diff.path === path);
}

/**
 * Карточка шага: что, где и — если получилось — каким кодом.
 *
 * Код стоит внутри шага, а не отдельным блоком ниже. Смысл шага — «здесь
 * поменять вот так»; разносить это на два экрана значит заставлять читателя
 * сопоставлять их в уме.
 */
function StepCard({ step, diffs }: { step: PlanStep; diffs: FileDiff[] }) {
  const own = diffFor(diffs, step.file);

  return (
    <li className="steps__item">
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
      {step.code ? (
        <pre className="steps__code">
          <code>{step.code}</code>
        </pre>
      ) : null}
      {step.why ? <p className="steps__why">Почему: {step.why}</p> : null}
      {own.length > 0 ? (
        <div className="steps__diff">
          <DiffView diffs={own} />
        </div>
      ) : null}
    </li>
  );
}

/** Шагы, не привязанные к файлам: установка пакетов, удаление. */
function OrphanDiffs({ diffs, steps }: { diffs: FileDiff[]; steps: PlanStep[] }) {
  const claimed = new Set(steps.map((step) => step.file));
  const rest = diffs.filter((diff) => !claimed.has(diff.path));

  if (rest.length === 0) return null;

  return (
    <>
      <h3>Изменения без отдельного шага</h3>
      <DiffView diffs={rest} />
    </>
  );
}

function MissingList({ missing }: { missing: string[] }) {
  if (missing.length === 0) return null;

  return (
    <div className="plan__missing">
      Чего не хватило для полного плана:
      <ul>
        {missing.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Черновик плана: он ещё пишется.
 *
 * Показывается то же, что у готового, но по частям: сводка появляется, как
 * только модель её дописала, шаги — по одному. Код и операций здесь нет:
 * они придут одним готовым планом, потому что diff считается по всему файлу
 * целиком, а не по куску ответа.
 */
export function PlanDraftView({ draft }: { draft: PlanDraft }) {
  return (
    <div className="plan">
      {draft.summary ? (
        <p className="plan__summary">
          <MarkdownView markdown={draft.summary} />
        </p>
      ) : draft.writing ? (
        <p className="ask__pending">Составляю план…</p>
      ) : null}

      {draft.files.length > 0 ? (
        <PlanFiles files={draft.files} />
      ) : draft.edit.length > 0 || draft.read.length > 0 ? (
        <p className="plan__files">
          {draft.edit.length > 0 ? (
            <>
              Меняю: <Files paths={draft.edit} />
            </>
          ) : null}
          {draft.read.length > 0 ? (
            <>
              Читаю: <Files paths={draft.read} />
            </>
          ) : null}
        </p>
      ) : null}

      {draft.steps.length > 0 ? (
        <>
          <h3>Что менять</h3>
          <p className="plan__preliminary">
            Шаги предварительные: план ещё проверяется, итоговый набор может отличаться.
          </p>
          <ol className="steps">
            {draft.steps.map((step) => (
              <StepCard key={`${step.order}-${step.file}`} step={step} diffs={[]} />
            ))}
          </ol>
        </>
      ) : null}

      <MissingList missing={draft.missing} />

      {draft.writing ? (
        <p className="plan__missing">План дописывается: ниже появятся изменения по файлам.</p>
      ) : null}
    </div>
  );
}

function Files({ paths }: { paths: readonly string[] }) {
  return (
    <>
      {paths.map((path) => (
        <code key={path} className="plan__file">
          {path}
        </code>
      ))}
    </>
  );
}

/** Файл со знаком состояния: прочитан, частями, изменяется, недоступен. */
function FileChips({ files }: { files: readonly FileReport[] }) {
  return (
    <>
      {files.map((file) => (
        <code
          key={file.path}
          className={`plan__file plan__file--${toneOf(file)}`}
          title={fileLabel(file.status, file.content)}
        >
          {file.path}
          {file.content === 'partial' ? (
            <span className="plan__file-mark"> · фрагмент</span>
          ) : file.content === 'chunks' ? (
            <span className="plan__file-mark"> · по частям</span>
          ) : null}
        </code>
      ))}
    </>
  );
}

/**
 * Состояние файлов плана.
 *
 * Цель правки и чтение — разные роли, поэтому списки раздельные: файл,
 * прочитанный для контекста, не выглядит как изменяемый. Недоступные файлы
 * не попадают ни в один из них — иначе один и тот же путь стоял бы и в
 * «читаю», и в «недоступно».
 */
function PlanFiles({ files }: { files: readonly FileReport[] }) {
  const editable = files.filter((file) => file.editable && file.status !== 'missing');
  const context = files.filter((file) => !file.editable && file.status !== 'missing');
  const missing = files.filter((file) => file.status === 'missing');
  const chunked = files.filter((file) => file.content === 'chunks');
  const cut = files.filter((file) => file.content === 'partial');

  if (editable.length + context.length + missing.length === 0) return null;

  return (
    <>
      <p className="plan__files">
        {editable.length > 0 ? (
          <>
            Меняю: <FileChips files={editable} />
          </>
        ) : null}
        {context.length > 0 ? (
          <>
            Читаю: <FileChips files={context} />
          </>
        ) : null}
        {missing.length > 0 ? (
          <>
            Недоступно: <FileChips files={missing} />
          </>
        ) : null}
      </p>
      {chunked.length > 0 ? (
        <p className="plan__note">
          Крупные исходники прочитаны по частям: модели переданы все фрагменты.
        </p>
      ) : null}
      {cut.length > 0 ? (
        <p className="plan__note plan__note--warn">
          Часть исходников показана фрагментами бюджета: правки по ним — по видимой части.
        </p>
      ) : null}
    </>
  );
}

/**
 * План правки: шаги с кодом и — если не вышло — причина.
 *
 * Шаги идут первыми и обязательны: именно по ним видно, где и что менять,
 * и они остаются, даже когда операции составить не удалось. Код встроен
 * в шаг, а не вынесен в общий блок: правка относится к месту, о котором
 * говорит шаг. Список операций последним и кратко — это техническая сводка,
 * а не руководство.
 */
export function PlanView({ plan }: { plan: PlanResult }) {
  return (
    <div className="plan">
      {plan.summary ? (
        <p className="plan__summary">
          <MarkdownView markdown={plan.summary} />
        </p>
      ) : null}

      {plan.report ? (
        <section className="plan__report">
          <h3>Отчёт о работе</h3>
          <MarkdownView markdown={plan.report} />
        </section>
      ) : null}

      {plan.files && plan.files.length > 0 ? <PlanFiles files={plan.files} /> : null}

      <h3>Что менять</h3>

      {plan.steps.length === 0 ? (
        <p className="plan__missing">
          Пошагового руководства нет: модель не смогла назвать, где вносить правку.
        </p>
      ) : (
        <ol className="steps">
          {plan.steps.map((step) => (
            <StepCard key={`${step.order}-${step.file}`} step={step} diffs={plan.diffs} />
          ))}
        </ol>
      )}

      <OrphanDiffs diffs={plan.diffs} steps={plan.steps} />

      <MissingList missing={plan.missing} />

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
          Применить автоматически нечего: операции не составились. Причина — в списке выше; если её
          там нет, значит модель не назвала ни одного участка, который можно заменить. Правка по
          шагам остаётся ручной.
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

      {/*
        Дерево вызовов — отдельно от графа: граф говорит «из чего состоит
        система», дерево — «что выполняется по порядку». Показывать вместо
        одного другое значит отвечать не на тот вопрос.
      */}
      {message.callFlow ? (
        <>
          <CallTraceGraph flow={message.callFlow} />
          {message.callFlow.explanation ? (
            <MarkdownView markdown={message.callFlow.explanation} />
          ) : null}
        </>
      ) : null}

      {hasSections ? (
        <AnswerSections
          sections={message.sections ?? []}
          summary={message.summary}
          streaming={streaming}
        />
      ) : message.content ? (
        <div className={streaming ? 'ask__streaming' : undefined}>
          <MarkdownView markdown={message.content} />
        </div>
      ) : null}

      {message.planDraft ? <PlanDraftView draft={message.planDraft} /> : null}
      {message.plan ? <PlanView plan={message.plan} /> : null}
      <Sources paths={message.sources ?? []} />
    </div>
  );
}

export function Intro({
  mode,
  onPick,
  pending,
  examples,
}: {
  mode: Mode;
  onPick: (question: string) => void;
  pending: boolean;
  examples: AskExamples;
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
        {examples.map((example) => (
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
