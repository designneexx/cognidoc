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

const log = winston.createLogger({
  level: 'debug',
  format: winston.format.printf(({ message }) => String(message)),
  transports: [new winston.transports.Console()],
});

let verbose = false;
let phaseStartedAt = 0;
let currentPhase = '';

/** Вес фазы в общем прогрессе, по индексу фазы. Задаёт Дирижёр. */
let phaseWeights: number[] = [];
let weightTotal = 0;
let weightBefore = 0;
let currentWeight = 0;
let currentIndex = -1;

let unitsTotal = 0;
let unitsDone = 0;
let shownPercent = 0;

export function configureLogger(options: { verbose: boolean }): void {
  verbose = options.verbose;
}

/**
 * Веса фаз для общего процента. Сумма нормируется сама, поэтому веса можно
 * задавать в удобных единицах — например, в ожидаемом числе вызовов модели.
 */
export function configureProgress(weights: number[]): void {
  phaseWeights = weights;
  weightTotal = weights.reduce((sum, weight) => sum + weight, 0) || 1;
  weightBefore = 0;
  currentWeight = 0;
  currentIndex = -1;
  shownPercent = 0;
}

function stamp(): string {
  return new Date().toISOString().slice(11, 19);
}

/**
 * Начало фазы. `units` — сколько отдельных работ в ней будет, если известно:
 * файлов, групп, утверждений. Без него фаза считается неделимой.
 */
export function phase(index: number, title: string, units = 0): void {
  if (currentPhase) {
    const elapsed = ((Date.now() - phaseStartedAt) / 1000).toFixed(1);
    log.info(logMessages.phaseEnd(currentPhase, elapsed));
    if (currentIndex >= 0) weightBefore += currentWeight;
  }

  currentPhase = title;
  currentIndex = index;
  currentWeight = phaseWeights[index] ?? 0;
  phaseStartedAt = Date.now();
  unitsTotal = units;
  unitsDone = 0;

  const overall = weightTotal > 0 ? logMessages.overall(percent()) : '';
  log.info(logMessages.phaseStart(stamp(), index, title, units, overall));
}

/**
 * Уточнить число работ уже начатой фазы. Нужно там, где оно выясняется
 * не сразу: сколько утверждений пойдёт на проверку, видно только после отбора.
 */
export function setUnits(units: number): void {
  unitsTotal = units;
}

export function endPhases(): void {
  if (!currentPhase) return;
  const elapsed = ((Date.now() - phaseStartedAt) / 1000).toFixed(1);
  log.info(logMessages.phaseEnd(currentPhase, elapsed));
  if (currentIndex >= 0) weightBefore += currentWeight;
  currentPhase = '';
  currentIndex = -1;
  unitsTotal = 0;
}

/** Общий процент: завершённые фазы плюс доля текущей. Не убывает. */
function percent(): number {
  const inside = unitsTotal > 0 ? unitsDone / unitsTotal : 0;
  const value = ((weightBefore + currentWeight * inside) / weightTotal) * 100;
  shownPercent = Math.max(shownPercent, Math.min(99, Math.round(value)));
  return shownPercent;
}

/**
 * Работа началась. Печатается всегда, а не только под -v: при разборе
 * сорока файлов человек имеет право видеть, на каком из них система стоит.
 */
export function itemStarted(name: string): void {
  log.info(logMessages.itemStarted(name));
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
  unitsDone++;
  const seconds = (elapsedMs / 1000).toFixed(1);
  const counter = logMessages.counter(clampUnits(unitsDone, unitsTotal), unitsTotal, percent());
  log.info(logMessages.itemDone(counter, name, seconds, note));
}

/** Работа не сделана. Счётчик двигается: иначе прогресс встанет навсегда. */
export function itemFailed(name: string, reason: string): void {
  unitsDone++;
  log.warn(logMessages.itemFailed(name, reason));
}

/** Вывод без оформления прогресса для точки входа. */
export function output(message: string): void {
  log.info(message);
}

/** Вывод подробностей ошибки без дополнительного оформления. */
export function errorOutput(message: string): void {
  log.warn(message);
}

export function info(message: string): void {
  log.info(logMessages.info(message));
}

export function step(message: string): void {
  if (!verbose) return;
  log.debug(logMessages.step(message));
}

export function warn(message: string): void {
  log.warn(logMessages.warn(message));
}

export function debug(label: string, payload: unknown): void {
  if (!verbose) return;
  log.debug(logMessages.debug(label, payload));
}
