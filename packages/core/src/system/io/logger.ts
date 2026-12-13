import { AsyncLocalStorage } from 'node:async_hooks';
import winston from 'winston';

import { logMessages } from '../../logMessages';

/**
 * SystemModel. Трассировка прогона. Ничего не решает — только показывает,
 * что Дирижёр делает прямо сейчас, чтобы длинный пайплайн не выглядел зависанием.
 *
 * Прогресс здесь двухуровневый, и оба уровня нужны по разным причинам.
 * Внутри фазы счётчик точный: столько-то файлов из столько-то, и видно, какой
 * именно файл разбирается. Общий процент — оценка по весам фаз: сколько времени
 * и вызовов какая фаза стоит, известно заранее и от проекта почти не зависит.
 * Оценка сознательно грубая, но монотонная: показанный процент никогда не
 * уменьшается, потому что убывающий прогресс хуже отсутствующего.
 */

const logOptions = {
  level: 'debug',
  format: winston.format.printf(({ message }) => String(message)),
};
const log = winston.createLogger({
  ...logOptions,
  transports: [new winston.transports.Console()],
});
const stderrLog = winston.createLogger({
  ...logOptions,
  transports: [
    new winston.transports.Console({ stderrLevels: Object.keys(winston.config.npm.levels) }),
  ],
});
const scopedLogger = new AsyncLocalStorage<typeof log>();
const logger = (): typeof log => scopedLogger.getStore() ?? log;

/** Встроенный прогон не примешивает журнал ядра к stdout команды «ask». */
export function withStderrLogger<T>(task: () => Promise<T>): Promise<T> {
  return scopedLogger.run(stderrLog, task);
}

let verbose = false;
const freshProgress = () => ({
  phaseStartedAt: 0,
  currentPhase: '',
  phaseWeights: [] as number[],
  weightTotal: 0,
  weightBefore: 0,
  currentWeight: 0,
  currentIndex: -1,
  unitsTotal: 0,
  unitsDone: 0,
  shownPercent: 0,
});
const defaultProgress = freshProgress();
const scopedProgress = new AsyncLocalStorage<ReturnType<typeof freshProgress>>();
const progress = () => scopedProgress.getStore() ?? defaultProgress;

/** Адресные и параллельные прогоны не наследуют счётчики друг друга. */
export function withProgressScope<T>(task: () => Promise<T>): Promise<T> {
  return scopedProgress.run(freshProgress(), task);
}

export function configureLogger(options: { verbose: boolean }): void {
  verbose = options.verbose;
}

/**
 * Веса фаз для общего процента. Сумма нормируется сама, поэтому веса можно
 * задавать в удобных единицах — например, в ожидаемом числе вызовов модели.
 */
export function configureProgress(weights: number[]): void {
  const state = progress();
  Object.assign(state, freshProgress());
  state.phaseWeights = weights.map((weight) =>
    Number.isFinite(weight) && weight > 0 ? weight : 0,
  );
  state.weightTotal = state.phaseWeights.reduce((sum, weight) => sum + weight, 0);
}

function stamp(): string {
  return new Date().toISOString().slice(11, 19);
}

/**
 * Начало фазы. `units` — сколько отдельных работ в ней будет, если известно:
 * файлов, групп, утверждений. Без него фаза считается неделимой.
 */
export function phase(index: number, title: string, units = 0): void {
  const state = progress();
  if (state.currentPhase) {
    const elapsed = ((Date.now() - state.phaseStartedAt) / 1000).toFixed(1);
    logger().info(logMessages.phaseEnd(state.currentPhase, elapsed));
    if (state.currentIndex >= 0) state.weightBefore += state.currentWeight;
  }

  state.currentPhase = title;
  state.currentIndex = index;
  state.currentWeight = state.phaseWeights[index] ?? 0;
  state.phaseStartedAt = Date.now();
  state.unitsTotal = units;
  state.unitsDone = 0;

  const overallPercent = percent();
  const overall = overallPercent === undefined ? '' : logMessages.overall(overallPercent);
  logger().info(logMessages.phaseStart(stamp(), index, title, units, overall));
}

/**
 * Уточнить число работ уже начатой фазы. Нужно там, где оно выясняется
 * не сразу: сколько утверждений пойдёт на проверку, видно только после отбора.
 */
export function setUnits(units: number): void {
  progress().unitsTotal = units;
}

export function endPhases(): void {
  const state = progress();
  if (!state.currentPhase) return;
  const elapsed = ((Date.now() - state.phaseStartedAt) / 1000).toFixed(1);
  logger().info(logMessages.phaseEnd(state.currentPhase, elapsed));
  if (state.currentIndex >= 0) state.weightBefore += state.currentWeight;
  state.currentPhase = '';
  state.currentIndex = -1;
  state.currentWeight = 0;
  state.unitsTotal = 0;
  state.unitsDone = 0;
}

/** Общий процент: завершённые фазы плюс доля текущей. Не убывает. */
function percent(): number | undefined {
  const state = progress();
  if (state.weightTotal <= 0) return undefined;
  const inside = state.unitsTotal > 0 ? Math.min(1, state.unitsDone / state.unitsTotal) : 0;
  const value = ((state.weightBefore + state.currentWeight * inside) / state.weightTotal) * 100;
  state.shownPercent = Math.max(state.shownPercent, Math.min(99, Math.round(value)));
  return state.shownPercent;
}

/**
 * Работа началась. Печатается всегда, а не только под -v: при разборе
 * сорока файлов человек имеет право видеть, на каком из них система стоит.
 */
export function itemStarted(name: string): void {
  logger().info(logMessages.itemStarted(name));
}

/**
 * Сколько единиц показывать.
 *
 * Счётчик не может обогнать собственный итог: лишний `itemDone` на ту же
 * работу — ошибка учёта, и показывать «128% фазы» значит выдавать её за
 * прогресс. Источник чинится там, где возникает; здесь — предел показа.
 */
export function clampUnits(done: number, total: number): number {
  return total > 0 ? Math.min(done, total) : done;
}

/** Работа закончена: счётчик по фазе, общий процент и время. */
export function itemDone(name: string, elapsedMs: number, note?: string): void {
  const state = progress();
  state.unitsDone++;
  const seconds = (elapsedMs / 1000).toFixed(1);
  const counter = logMessages.counter(
    clampUnits(state.unitsDone, state.unitsTotal),
    state.unitsTotal,
    percent(),
  );
  logger().info(logMessages.itemDone(counter, name, seconds, note));
}

/** Работа не сделана. Счётчик двигается: иначе прогресс встанет навсегда. */
export function itemFailed(name: string, reason: string): void {
  progress().unitsDone++;
  logger().warn(logMessages.itemFailed(name, reason));
}

/** Вывод без оформления прогресса для точки входа. */
export function output(message: string): void {
  logger().info(message);
}

/** Вывод подробностей ошибки без дополнительного оформления. */
export function errorOutput(message: string): void {
  logger().warn(message);
}

export function info(message: string): void {
  logger().info(logMessages.info(message));
}

export function step(message: string): void {
  if (!verbose) return;
  logger().debug(logMessages.step(message));
}

export function warn(message: string): void {
  logger().warn(logMessages.warn(message));
}

export function debug(label: string, payload: unknown): void {
  if (!verbose) return;
  logger().debug(logMessages.debug(label, payload));
}
