import type { DeepNodePlan } from '@cognidoc/contracts';
import { estimateDeepNodeResearch } from '@cognidoc/contracts/deep-node';
import { useEffect, useRef, useState } from 'react';
import {
  planDeepNode,
  runDeepNode,
  stopDeepNode,
  type DeepNodeRequest,
  type DeepStage,
} from '../ask/deepNode';
import type { NodeRequest } from '../ask/nodeResearch';
import { loadDocumentation } from '../docs/doc';
import { DeepNodeSelection } from './DeepNodeSelection';
import { MarkdownView } from './MarkdownView';
import { NodeResearchProgress } from './NodeResearchProgress';
import './DeepNodePanel.css';

const number = new Intl.NumberFormat('ru-RU');

function duration(seconds: number) {
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return minutes + ' мин';
  return Math.floor(minutes / 60) + ' ч' + (minutes % 60 ? ' ' + (minutes % 60) + ' мин' : '');
}

function message(error: unknown) {
  return error instanceof Error ? error.message : 'Не удалось выполнить запрос.';
}

type RunProps = {
  plan: DeepNodePlan;
  request: DeepNodeRequest;
  onReset: () => void;
  onRefresh: () => void;
};
type Result = Awaited<ReturnType<typeof runDeepNode>>;

function resultSummary(result: Result) {
  if (result.type === 'stopped') return 'Разбор остановлен';
  if (result.type === 'partial') return 'Проверка глубины разбора не пройдена';
  return result.cached ? 'Глубокий разбор загружен из базы' : 'Глубокий разбор завершён';
}

/** Состав плана сохраняется и при отмене. Выбранный узел не обязательно
 * успел попасть в частичный ответ. */
export function DeepNodeResult({
  plan,
  request,
  result,
}: Pick<RunProps, 'plan' | 'request'> & { result: Result }) {
  return (
    <>
      {result.type === 'stopped' && (
        <p className="deep-node__notice">
          {result.markdown.trim()
            ? 'Частичный результат. Выводы охватывают только обработанные материалы.'
            : 'До остановки сервис не успел собрать материалы.'}
        </p>
      )}
      {result.type === 'partial' && (
        <p className="deep-node__notice">
          Часть выводов не удалось подтвердить по исходникам и связям между узлами. Результат не
          сохранён в кэше готовых статей.
        </p>
      )}
      <details className="deep-node__report" open>
        <summary>3D-граф разбора</summary>
        <DeepNodeSelection plan={plan} selected={new Set(request.selected)} />
      </details>
      {result.markdown.trim() && (
        <div className="visualization__markdown">
          <MarkdownView markdown={result.markdown} />
        </div>
      )}
    </>
  );
}

function DeepRun({ plan, request, onReset, onRefresh }: RunProps) {
  const [history, setHistory] = useState<DeepStage[]>([]);
  const [result, setResult] = useState<Result>();
  const [error, setError] = useState('');
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState('');
  const active = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    // StrictMode может снять первый экземпляр панели до фактической отправки.
    queueMicrotask(() => {
      if (signal.aborted) return;
      void runDeepNode(request, signal, (stage) => {
        if (!signal.aborted) setHistory((previous) => [...previous, stage]);
      })
        .then((document) => {
          if (!signal.aborted) setResult(document);
        })
        .catch((reason: unknown) => {
          if (!signal.aborted) setError(message(reason));
        })
        .finally(() => controller.abort());
    });
    return () => controller.abort();
  }, [request]);

  async function stop() {
    const signal = active.current?.signal;
    if (!signal || signal.aborted || stopping) return;
    setStopError('');
    setStopping(true);
    try {
      // Сервер пришлёт собранный материал по тому же соединению.
      await stopDeepNode(request.runId, signal, request);
    } catch (reason) {
      if (signal.aborted) return;
      setStopError('Не удалось подтвердить остановку. ' + message(reason));
      setStopping(false);
    }
  }

  const pending = !result && !error;
  const current = history.at(-1);
  const tokens = result?.tokens ?? current?.tokens;
  const summary = error
    ? 'Ошибка глубокого разбора'
    : result
      ? resultSummary(result)
      : stopping
        ? 'Останавливаю разбор и получаю собранные материалы…'
        : (current?.note ?? 'Запускаю глубокий разбор…');
  return (
    <>
      <div className="deep-node__actions">
        <strong>Глубокий разбор</strong>
        {pending && (
          <button
            type="button"
            className="deep-node__stop"
            disabled={stopping}
            onClick={() => void stop()}
          >
            {stopping ? 'Останавливаю…' : 'Остановить разбор'}
          </button>
        )}
      </div>
      <NodeResearchProgress summary={summary} pending={pending} failed={!!error} history={history}>
        <div className="deep-node__usage">
          Узлов в плане · {request.selected.length + 1}
          {tokens !== undefined && (
            <span title="Если модель не сообщает расход, он оценивается по объёму текста.">
              Расход токенов · {number.format(tokens)}
            </span>
          )}
        </div>
        {pending && !stopping && (
          <p className="deep-node__hint">
            При уходе со страницы разбор прервётся. Чтобы увидеть собранные материалы, нажмите
            «Остановить разбор».
          </p>
        )}
        {pending && stopError && <p role="alert">{stopError}</p>}
        {error && <p role="alert">{error}</p>}
      </NodeResearchProgress>
      {result && <DeepNodeResult plan={plan} request={request} result={result} />}
      {!pending && (
        <div className="deep-node__footer">
          <button type="button" onClick={onReset}>
            Изменить выбор
          </button>
          {error && (
            <button type="button" onClick={onRefresh}>
              Обновить граф
            </button>
          )}
        </div>
      )}
    </>
  );
}

export function DeepPreview({
  plan,
  selected,
  onChange,
  onCancel,
  onStart,
}: {
  plan?: DeepNodePlan;
  selected: ReadonlySet<string>;
  onChange: (next: Set<string>) => void;
  onCancel: () => void;
  onStart: (version: string) => void;
}) {
  const estimate = plan && estimateDeepNodeResearch(plan, selected);
  return (
    <>
      <div className="deep-node__actions">
        <button
          type="button"
          className="deep-node__confirm"
          disabled={!plan}
          onClick={(event) => {
            // Двойной щелчок по первой кнопке не должен подтверждать расходы.
            if (plan && event.detail <= 1) onStart(plan.version);
          }}
        >
          Все равно продолжить
        </button>
        <button type="button" onClick={onCancel}>
          Отмена
        </button>
        {estimate && (
          <span className="deep-node__estimate" aria-hidden="true">
            ≈ {duration(estimate.seconds)} · {number.format(estimate.tokens)} токенов
          </span>
        )}
      </div>
      <div className="deep-node__notice">
        <strong>Глубокий разбор может занять много времени и стоить дорого.</strong>
        {!estimate ? (
          <p role="status">Собираю граф и оцениваю расход…</p>
        ) : (
          <>
            <dl aria-live="polite">
              <div>
                <dt>Время</dt>
                <dd>≈ {duration(estimate.seconds)}</dd>
              </div>
              <div>
                <dt>Токены</dt>
                <dd>≈ {number.format(estimate.tokens)}</dd>
              </div>
              <div>
                <dt>Узлы</dt>
                <dd>{number.format(selected.size + 1)}</dd>
              </div>
              <div>
                <dt>Файлы</dt>
                <dd>{number.format(estimate.files)}</dd>
              </div>
            </dl>
            <details>
              <summary>Как рассчитана оценка</summary>
              <p>
                Ориентировочное число запросов к модели — {number.format(estimate.calls)}. Учтены
                входные данные и ответы при чтении исходников, подготовке плана, написании и
                проверке глав. Объём зависит от числа строк и состава выбранных узлов в графе. Время
                зависит от модели. В расчёте заложены 30 токенов ответа в секунду и 2 секунды на
                каждый запрос. Кэш может сократить расходы, а повторные попытки увеличивают их.
              </p>
            </details>
          </>
        )}
      </div>

      {plan && (
        <>
          {plan.limitations.length > 0 && (
            <details className="deep-node__limits">
              <summary>Ограничения графа</summary>
              <ul>
                {plan.limitations.map((text, index) => (
                  <li key={index}>{text}</li>
                ))}
              </ul>
            </details>
          )}
          <DeepNodeSelection plan={plan} selected={selected} onChange={onChange} />
        </>
      )}
    </>
  );
}

export function DeepNodePanel({
  nodeId,
  generatedAt,
  galaxyName,
  generation,
  onRefresh = () => void loadDocumentation(true),
}: NodeRequest & { onRefresh?: () => void }) {
  const [open, setOpen] = useState(false);
  const [plan, setPlan] = useState<DeepNodePlan>();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [request, setRequest] = useState<DeepNodeRequest>();
  const [error, setError] = useState('');
  const panel = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!open || plan) return;
    const controller = new AbortController();
    const { signal } = controller;
    void planDeepNode({ nodeId, generatedAt, galaxyName, generation }, signal)
      .then((data) => {
        if (signal.aborted) return;
        setSelected(new Set(data.nodes.map((node) => node.id)));
        setPlan(data);
      })
      .catch((reason: unknown) => {
        if (signal.aborted) return;
        setError(message(reason));
        setOpen(false);
      });
    return () => controller.abort();
  }, [open, plan, nodeId, generatedAt, galaxyName, generation]);

  useEffect(() => {
    if (open || error) panel.current?.scrollIntoView({ block: 'start' });
  }, [open, plan, request, error]);

  return (
    <section className="deep-node" aria-label="Глубокий разбор" ref={panel}>
      {request && plan ? (
        <DeepRun
          plan={plan}
          request={request}
          onReset={() => setRequest(undefined)}
          onRefresh={onRefresh}
        />
      ) : open ? (
        <DeepPreview
          plan={plan}
          selected={selected}
          onChange={setSelected}
          onCancel={() => {
            setOpen(false);
            setPlan(undefined);
          }}
          onStart={(version) =>
            setRequest({
              nodeId,
              generatedAt,
              generation,
              galaxyName,
              version,
              selected: [...selected],
              runId: crypto.randomUUID(),
            })
          }
        />
      ) : (
        <>
          <div className="deep-node__actions">
            <button
              type="button"
              className="deep-node__open"
              onClick={() => {
                setError('');
                setOpen(true);
              }}
            >
              Глубокий разбор
            </button>
          </div>
          {error && (
            <div role="alert">
              <p>{error}</p>
              <button type="button" onClick={onRefresh}>
                Обновить граф
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
