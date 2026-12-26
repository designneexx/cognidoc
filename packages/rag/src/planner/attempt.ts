import {
  parseInstructionsLenient,
  type Dropped,
  type Instructions,
  type PlanStep,
} from '@cognidoc/apply';
import type { Llm, StopReason } from '../llm';
import { parseLenientJson } from './lenient';
import { readSummary, createStepScanner } from './stream';

/** Минимальный выход, в который обычно помещаются JSON и одна операция. */
export const MIN_PLAN_OUTPUT_TOKENS = 256;

/**
 * Один запрос к модели и разбор его ответа.
 *
 * Отдельно от сборки плана, потому что сборка — это последовательность таких
 * запросов с эскалацией, а здесь только один шаг: отправить материал, показать
 * шаги по мере написания, разобрать то, что пришло. Причина разделения
 * практическая: при обрыве ответа сборка повторяет вызов с меньшим куском,
 * и повтор обязан идти ровно через тот же код, иначе разбор разойдётся.
 */

/** Почему ответ не разобрался: по этому виду выбирается ответный ход. */
export type ParseIssue = {
  kind: 'empty' | 'syntax' | 'truncated';
  /** Человеческая причина: её же видит модель в запросе на исправление. */
  detail: string;
  /** Начало ответа: модели нужно увидеть, что именно сломано. */
  excerpt: string;
};

export type Attempt = {
  instructions: Instructions;
  dropped: Dropped[];
  /** Чем закончился ответ: `length` означает обрыв на пределе вывода. */
  stop: StopReason;
  /**
   * Почему разбор не дал полного результата.
   *
   * Прежде сбой разбора и пустой ответ были одним и тем же — пустым планом.
   * Читатель видел «операций нет» и не знал, модель промолчала или её текст
   * не разобрался; по этой же причине нельзя было отличить слабую модель от
   * ошибки в схеме. Теперь причина едет рядом с результатом.
   */
  parseProblem?: string;
  /** Вид сбоя: по нему решается, повторять ли запрос и что писать в повторе. */
  parseIssue?: ParseIssue;
  /** Пунктуация, которую пришлось починить, чтобы вообще разобрать ответ. */
  repaired?: string[];
  /**
   * Ответ модели целиком, когда разбор не удался.
   *
   * Нужен, чтобы причину сбоя можно было установить по факту, а не по догадке.
   * Диагностика `excerpt` — 240 знаков начала; для ответа с кодом внутри этого
   * мало: сломанное место обычно ближе к концу, где лежит правка.
   */
  raw?: string;
  /**
   * Ответ оборван, даже если починка сделала его разбираемым.
   *
   * `jsonrepair` закрывает недостающие скобки и кавычки, и разбор «удаётся»
   * на обрезанном тексте: последняя запись файла — обрывок. Признак ставится
   * по исходной структуре, поэтому по нему операции из ответа не принимаются
   * как готовые.
   */
  truncated?: boolean;
};

export type AttemptParams = {
  llm: Llm;
  model: string;
  system: string;
  content: string;
  maxTokens: number;
  stepsOnly?: boolean;
  /** Куда отдавать шаги и сводку по мере написания. */
  onStep?: (step: PlanStep) => void;
  onSummary?: (text: string) => void;
};

/**
 * Поток и разбор.
 *
 * Куски текста накапливаются, и по накопленному идёт сканер шагов: как только
 * в массиве `steps` закрылся очередной объект, шаг показывается сразу. Иначе
 * поток был бы виден только как бегущий курсор, а самый полезный его фрагмент —
 * готовый шаг — ждал бы конца вместе со всеми.
 */
export async function attempt(params: AttemptParams): Promise<Attempt> {
  if (!Number.isFinite(params.maxTokens) || params.maxTokens < MIN_PLAN_OUTPUT_TOKENS) {
    const available = Number.isFinite(params.maxTokens)
      ? Math.max(0, Math.floor(params.maxTokens))
      : 0;
    throw new Error(
      `Планировщику доступно ${available} токенов ответа, ` +
        `нужно не меньше ${MIN_PLAN_OUTPUT_TOKENS}. Сократите материал запроса или увеличьте бюджет.`,
    );
  }

  const scanner = createStepScanner();
  let text = '';
  let summarySent = false;

  const result = await params.llm.stream(
    {
      model: params.model,
      json: true,
      maxTokens: params.maxTokens,
      messages: [
        { role: 'system', content: params.system },
        { role: 'user', content: params.content },
      ],
    },
    (delta) => {
      text += delta;

      for (const step of scanner.push(text)) params.onStep?.(step);

      if (summarySent) return;

      const summary = readSummary(text);
      if (summary === undefined) return;

      summarySent = true;
      params.onSummary?.(summary);
    },
  );

  /**
   * Шаги, показанные из потока, обязаны попасть и в итог.
   *
   * Если ответ дошёл целиком, разбор сам найдёт их все. Но ответ может
   * оборваться — тогда `JSON.parse` упадёт, а люди уже читают показанные шаги.
   * Терять их из-за этого нельзя.
   */
  const parsed = parseLenientOrEmpty(result.text, params.stepsOnly);

  /**
   * Текст сохраняется и тогда, когда разбор прошёл, но плана не получилось.
   *
   * Пустой ответ — такой же сбой, как сломанный JSON, только причину в нём
   * видно лишь целиком: модель могла прислать верную структуру с чужими
   * именами полей. Обрезка в сообщении этого не показывает.
   */
  const empty =
    parsed.instructions.steps.length === 0 && parsed.instructions.operations.length === 0;
  const keepRaw = Boolean(parsed.issue) || empty;

  return {
    instructions: {
      ...parsed.instructions,
      steps: mergeSteps(parsed.instructions.steps, scanner.steps()),
    },
    dropped: parsed.dropped,
    stop: result.stop,
    ...(parsed.problem ? { parseProblem: parsed.problem } : {}),
    ...(parsed.issue ? { parseIssue: parsed.issue } : {}),
    ...(parsed.repaired.length > 0 ? { repaired: parsed.repaired } : {}),
    ...(keepRaw ? { raw: result.text } : {}),
    ...(parsed.truncated || result.stop === 'length' ? { truncated: true } : {}),
  };
}

/**
 * Разбор с сохранением причины отказа.
 *
 * Мягкий разбор нужен: на слабой модели JSON приходит с прозой вокруг,
 * лишними полями и без части операций. Но «мягко разобрали и получили пусто»
 * — не то же самое, что «разобрали и получили план»: первое должно быть
 * видно в отчёте, иначе поломка выглядит как отсутствие работы.
 *
 * Починку пунктуации делает `parseLenientJson`: `"title:` без кавычки —
 * не повод платить за повтор, если смысл ответа сохранён.
 */
function parseLenientOrEmpty(
  raw: string,
  stepsOnly = false,
): ReturnType<typeof parseInstructionsLenient> & {
  problem?: string;
  issue?: ParseIssue;
  repaired: string[];
  truncated: boolean;
} {
  const lenient = parseLenientJson(raw);

  if ('problem' in lenient) {
    return {
      ...parseInstructionsLenient({ steps: [], operations: [] }),
      problem: `${lenient.problem}: ${raw.trim().length} знаков`,
      issue: { kind: lenient.kind, detail: lenient.problem, excerpt: lenient.excerpt },
      repaired: [],
      truncated: lenient.kind === 'truncated',
    };
  }

  // Отпечатки добавляет buildPlan по прочитанным файлам. Ответ модели не
  // является источником этих данных даже при внешне корректном формате.
  if (lenient.value && typeof lenient.value === 'object') {
    Reflect.deleteProperty(lenient.value, 'baseFiles');
    Reflect.deleteProperty(lenient.value, 'target');
    // В агентном режиме даже сломанная операция не повод повторять запрос.
    if (stepsOnly) Reflect.deleteProperty(lenient.value, 'operations');
  }
  return {
    ...parseInstructionsLenient(lenient.value),
    repaired: lenient.repaired,
    truncated: lenient.truncated,
  };
}

/** Модель иногда нумерует несколько разных шагов единицей. */
export function stepKey(step: PlanStep): string {
  const code = step.code.trim();
  const label = step.entity.trim();
  const declared =
    /^(?:export\s+)?(?:const|let|var|class|function|interface|type|enum)\s+([\w$]+)/u.exec(
      code,
    )?.[1];
  const entity =
    declared && (!label || label.split(/[^\w$]+/u).includes(declared)) ? declared : label;
  // В ответах по фрагментам модель меняет заголовок и угадывает разные
  // номера строк для одной и той же вставки. Совпадения «return 0» мало.
  if (entity && code.length > entity.length && code.includes(entity)) {
    return JSON.stringify([step.file, entity, code]);
  }
  return JSON.stringify([step.file, entity, step.place, step.title, step.action, code]);
}

/** Номер задаёт порядок, но не определяет, одинаковы ли шаги. */
function mergeSteps(parsed: PlanStep[], streamed: PlanStep[]): PlanStep[] {
  const unique = new Map<string, PlanStep>();

  for (const step of [...parsed, ...streamed]) {
    const key = stepKey(step);
    if (!unique.has(key)) unique.set(key, step);
  }

  return [...unique.values()].sort((left, right) => left.order - right.order);
}
