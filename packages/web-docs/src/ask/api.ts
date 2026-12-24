/**
 * Клиент планировщика. Пути относительные: dev-сервер Vite проксирует /api
 * на сервис @cognidoc/rag, поэтому для браузера это тот же origin.
 *
 * Разговор живёт отдельно, в `chat.ts`: у него поток событий, а у плана —
 * один готовый объект. Объединять их значило бы тащить в тип плана поля,
 * которых у него никогда не будет.
 */

import {
  isWorldResult,
  type Coverage,
  type Scope,
  type WorldTarget,
  type WorldEvent,
} from '../world/api';
import { readEvents } from './sse';

export type ChatRole = 'user' | 'assistant';

export type PlanOperation = {
  op: string;
  target: string;
  reason: string;
};

/**
 * Шаг плана: где и что менять.
 *
 * Отвечает на вопрос, которого операции не покрывают. Операция говорит
 * «вот новое содержимое файла» — её применяет инструмент. Шаг говорит
 * «в функции X, строки 40–55, добавь проверку, потому что иначе Y» —
 * его читает человек, и он остаётся полезным, даже когда операции
 * составить не удалось.
 */
export type PlanStep = {
  order: number;
  title: string;
  file: string;
  entity: string;
  place: string;
  action: string;
  why: string;
  /**
   * Фрагмент кода, который нужно поставить на месте.
   *
   * Главное, что видит человек, когда операцию применить нельзя: по нему
   * правку делают руками. Без него шаг «добавь проверку» на крупном файле
   * бесполезен — а крупный файл в контекст целиком и не попадает.
   */
  code?: string;
};

/**
 * Правка одного файла: пара «было / стало».
 *
 * Сравнение считает фронт, а не сервер. Серверу для этого пришлось бы
 * держать разбор diff-формата, подсветку и нумерацию строк — всё, что нужно
 * только показу. Здесь же достаточно двух текстов, а всё остальное умеет
 * `@git-diff-view`.
 */
export type FileDiff = {
  path: string;
  /** Текущий текст файла. Пустая строка — файл создаётся. */
  before: string;
  /** Предлагаемый текст. */
  after: string;
  /** Файл новый: сравнивать не с чем, но показать его всё равно надо. */
  added: boolean;
  /** Язык подсветки, определённый по расширению на сервере. */
  language?: string;
};

/**
 * Состояние файла в плане правки.
 *
 * Два факта не смешиваются: что модель увидела и разрешено ли менять. Файл
 * для чтения прочитан, но не изменяем; цель правки может быть передана
 * частями. `status` — слово для показа, `content` — подробность рядом с ним.
 */
export type FileStatus = 'read' | 'partial' | 'edit' | 'missing' | 'create';

/**
 * Что модель увидела по файлу.
 *
 * `chunks` — все фрагменты переданы отдельными запросами, то есть файл
 * прочитан целиком. `partial` — показана только часть, остального модель
 * не увидит. Смешивать их нельзя: первое — нормальная работа с крупным
 * файлом, второе — ограничение, о котором надо сказать честно.
 */
export type FileContent = 'full' | 'chunks' | 'partial' | 'missing' | 'new';

export type FileReport = {
  path: string;
  status: FileStatus;
  content: FileContent;
  editable: boolean;
  source?: 'ok' | 'empty' | 'missing' | 'unreadable' | 'capped';
  chars?: number;
};

export type PlanResult = {
  target?: WorldTarget;
  id: string;
  url?: string;
  summary: string;
  report: string;
  steps: PlanStep[];
  operations: PlanOperation[];
  diffs: FileDiff[];
  /** Чего не хватило при отборе: честная причина неполного плана. */
  missing: string[];
  /** Состояние файлов: прочитаны полностью, частями, недоступны, новые. */
  files?: FileReport[];
};

/**
 * События планировщика.
 *
 * Составление плана длится десятки секунд, и готовый ответ в конце — это
 * десятки секунд пустого экрана. Шаг приходит, как только модель его
 * дописала, поэтому читатель начинает читать план раньше, чем тот готов.
 */
type PlanEntry = {
  id: string;
  url?: string;
  target?: WorldTarget;
  plan: Omit<PlanResult, 'id' | 'url'>;
};

type ProgressEvent =
  | { type: 'stage'; stage: 'select' | 'write' | 'diff'; note: string }
  | { type: 'selection'; edit: string[]; read: string[]; missing: string[]; create?: string[] }
  | {
      type: 'reading';
      path: string;
      chars: number;
      truncated: boolean;
      /** Слово для показа и подробность: старое поле `truncated` остаётся. */
      status?: FileStatus;
      content?: FileContent;
      editable?: boolean;
      source?: { state: string; chars: number };
    }
  | { type: 'summary'; text: string }
  | { type: 'step'; step: PlanStep };
export type PlanEvent =
  | WorldEvent
  | (ProgressEvent & { galaxyName?: string })
  | { type: 'galaxies'; galaxies: string[] }
  | ({ type: 'galaxy-plan'; galaxyName: string } & PlanEntry)
  | { type: 'galaxy-error'; galaxyName: string; error: string }
  | ({ type: 'done' } & PlanEntry)
  | ({ type: 'done'; plans: PlanEntry[] } & Coverage)
  | { type: 'error'; message: string };

export type PlanScope = {
  scope: Scope;
  universe: string;
  galaxies?: string[];
  targetGalaxy?: string;
  target?: WorldTarget;
  targets?: WorldTarget[];
  context?: string;
};

/** Сервис не поднят — это отдельный случай, и подсказка нужна конкретная. */
function offlineMessage(): string {
  return (
    'Сервис «Спроси Вики» не отвечает. Поднимите его командой `npm run docs:serve` ' +
    'в корне галактики — она запускает и фронт, и сервис ответов.'
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sameTarget(first: WorldTarget, second: WorldTarget): boolean {
  return (
    first.universe === second.universe &&
    first.galaxyName === second.galaxyName &&
    first.projectId === second.projectId &&
    first.rootId === second.rootId
  );
}

/**
 * План правки потоком.
 *
 * EventSource не подходит: он умеет только GET, а задача — тело запроса.
 * Поэтому тот же приём, что у разговора: fetch, читатель тела, разбор
 * блоков `data:`.
 */
export async function planTask(
  task: string,
  onEvent: (event: PlanEvent) => void,
  signal?: AbortSignal,
  world?: PlanScope,
): Promise<void> {
  let response: Response;

  try {
    response = await fetch('/api/plan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        task,
        ...(world
          ? {
              scope: world.scope,
              context: world.context || undefined,
              targetGalaxy: world.targetGalaxy || undefined,
              target: world.target,
              targets: world.targets?.length ? world.targets : undefined,
            }
          : {}),
      }),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw error;
    }
    throw new Error(offlineMessage());
  }

  if (!response.ok || !response.body) {
    const details: unknown = await response.json().catch(() => ({}));
    const message =
      isRecord(details) && typeof details.error === 'string'
        ? details.error
        : `Сервис ответил ${response.status}`;
    throw new Error(message);
  }

  const known = new Map(world?.targets?.map((target) => [target.galaxyName, target]));
  if (world?.target) known.set(world.target.galaxyName, world.target);
  const forced =
    world?.targetGalaxy || (world && world.scope !== 'all' ? world.scope.galaxyName : undefined);
  const allowed = (name: string) =>
    !!world &&
    !!name &&
    (!forced || forced === name) &&
    (!world.galaxies || world.galaxies.includes(name));
  function validate(entry: PlanEntry, name?: string) {
    const target = entry.target;
    const previous = target && known.get(target.galaxyName);
    if (
      !world ||
      !target ||
      !allowed(target.galaxyName) ||
      (name && target.galaxyName !== name) ||
      target.universe !== world.universe ||
      typeof target.projectId !== 'string' ||
      !target.projectId.trim() ||
      !/^[0-9a-f]{64}$/.test(target.rootId) ||
      (previous && !sameTarget(previous, target)) ||
      !entry.plan?.target ||
      !sameTarget(entry.plan.target, target)
    )
      throw new Error('Галактика полученного плана не совпадает с выбранной целью.');
    known.set(target.galaxyName, target);
  }
  for await (const raw of readEvents(response.body)) {
    const event = raw as PlanEvent;
    if (event.type === 'world' && (!world || !isWorldResult(event)))
      throw new Error('Некорректный контекст вселенной.');
    if (
      event.type === 'galaxies' &&
      (!Array.isArray(event.galaxies) || !event.galaxies.every(allowed))
    )
      throw new Error('Сервис выбрал неизвестную галактику.');
    if ('galaxyName' in event && event.galaxyName && !allowed(event.galaxyName))
      throw new Error('Неизвестная галактика в ходе планирования.');
    if (event.type === 'galaxy-plan') validate(event, event.galaxyName);
    if (event.type === 'done') {
      if ('plans' in event) {
        if (!world || !Array.isArray(event.plans) || !Array.isArray(event.failures))
          throw new Error('Некорректный результат планирования.');
        for (const entry of event.plans) validate(entry);
        if (
          new Set(event.plans.map((entry) => entry.target?.galaxyName)).size !== event.plans.length
        )
          throw new Error('Повторяющаяся цель в плане.');
      } else if (world) validate(event);
    }
    onEvent(event);
    if (event.type === 'done' || event.type === 'error') return;
  }
  throw new Error('Соединение прервано до завершения плана.');
}
