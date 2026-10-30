import { AuthorRole } from '../config';
import { S } from '../system/io/json';
import { info, step, warn } from '../system/io/logger';
import type { SynthesisNode } from '../types';
import { consult, type AuthorContext, type AuthorSpec } from './types';

/**
 * Аналитик-синтетик.
 *
 * Объединяет независимые представления одной категории, не раздувая объём.
 * Работает строго по двое: два входа — один выход. Затем синтезирует
 * синтезированное, и так до корня группы. Дерево, а не цепочка: глубина
 * растёт логарифмом от числа элементов, поэтому объём на входе каждого
 * отдельного захода остаётся постоянным независимо от размера проекта.
 *
 * Требование «не раздувать объём» здесь не просьба в промпте, а проверка
 * в коде: превысил — переспрашиваем с урезанным лимитом, и лишь если модель
 * не справилась трижды, режем сами. Просьба «будь краток» не работает,
 * особенно на маленькой модели.
 */

export type SynthesisPart = {
  title: string;
  summary: string;
  keyPoints: string[];
  constraints: string[];
  coveredPaths: string[];
};

export type SynthesisInput = {
  groupName: string;
  level: number;
  charBudget: number;
  parts: SynthesisPart[];
};

export const synthesistSpec: AuthorSpec<
  SynthesisInput,
  { title: string; summary: string; keyPoints: string[]; constraints: string[] }
> = {
  role: AuthorRole.Synthesist,
  promptVersion: 'synthesist.v1',
  system: [
    'Ты аналитик-синтетик. Тебе дают несколько описаний из одной категории.',
    'Сведи их в одно описание того же объёма, что и любое из исходных.',
    '',
    'Что значит «того же объёма». Два описания по 600 знаков дают на выходе',
    'около 600 знаков, а не 1200. Ты не склеиваешь тексты — ты находишь',
    'то общее, ради чего эти вещи оказались в одной категории, и говоришь о нём.',
    '',
    'При этом:',
    '- ни одна существенная деталь не должна исчезнуть. Если деталь уникальна',
    '  для одной из частей и важна — она остаётся в keyPoints;',
    '- перечисления сворачивай в обобщения: три способа проверки данных — это',
    '  «проверка данных в трёх точках», а не три отдельных пункта;',
    '- то, что повторяется во всех частях, называется один раз и в summary;',
    '- пути в coveredPaths не выдумываются: их подставит система.',
    '',
    'Пиши на языке предметной области проекта, а не на языке процесса разбора.',
    'Никаких «в этом модуле рассматривается» — сразу о существе дела.',
    '',
    'Ты описываешь возможность системы, а не набор файлов. Читатель — не только',
    'программист: аналитику и руководителю нужно понять, зачем эта часть',
    'существует и что она гарантирует. Поэтому:',
    '- summary отвечает на вопрос «для чего это написано» и «что будет,',
    '  если этого не будет», а не «какие тут модули»;',
    '- в keyPoints — правила и бизнес-логика: что система делает всегда,',
    '  чего не делает никогда, какие решения приняты и почему;',
    '- в constraints — ограничения и риски: где проходит граница применимости,',
    '  что ломается при выходе за неё, на чём держится корректность;',
    '- имена файлов в тексте не упоминай. Это адреса, а не содержание.',
  ].join('\n'),
  shape: S.object({
    title: S.string('короткое имя того, что получилось'),
    summary: S.string('для чего эта возможность существует и что даёт системе'),
    keyPoints: S.array(S.string('правило или решение: что всегда, чего никогда и почему')),
    constraints: S.array(S.string('ограничение или риск: где граница и что за ней ломается')),
  }),
  describe: (input) =>
    `«${input.groupName}», уровень ${input.level}: ` +
    input.parts.map((part) => part.title).join(' + '),
  buildPrompt(input) {
    const parts: string[] = [
      `Категория: ${input.groupName}.`,
      `Жёсткий предел: ${input.charBudget} знаков на summary и keyPoints вместе.`,
      'Ответ длиннее предела будет отвергнут.',
      '',
    ];

    input.parts.forEach((part, index) => {
      parts.push(`### Часть ${index + 1}: ${part.title}`);
      parts.push(part.summary);
      for (const point of part.keyPoints) parts.push(`- ${point}`);
      parts.push('');
    });

    return parts.join('\n');
  },
};

function measure(node: { summary: string; keyPoints: string[] }): number {
  return node.summary.length + node.keyPoints.join('').length;
}

/**
 * Проверка объёма кодом: две попытки уговорить, потом режем сами.
 *
 * Порог приёмки — предел с допуском. Строгое сравнение отправляло на второй
 * вызов почти каждую пару: в рабочем прогоне модель промахивалась на 10-40%
 * практически всегда, и шестая фаза стоила вдвое дороже необходимого.
 * Смысл ограничения при этом сохраняется: объём остаётся ограниченным
 * и не растёт с числом слияний.
 */
async function synthesizePair(
  ctx: AuthorContext,
  groupName: string,
  level: number,
  parts: SynthesisPart[],
  charBudget: number,
  tolerance: number,
): Promise<SynthesisNode> {
  const coveredPaths = [...new Set(parts.flatMap((part) => part.coveredPaths))];
  const acceptable = Math.floor(charBudget * tolerance);

  const what = parts.map((part) => part.title).join(' + ');

  let budget = charBudget;
  let best: {
    title: string;
    summary: string;
    keyPoints: string[];
    constraints: string[];
  } | null = null;

  for (let attempt = 1; attempt <= 2; attempt++) {
    const result = await consult(ctx, synthesistSpec, {
      groupName,
      level,
      charBudget: budget,
      parts,
    });

    const measured = measure(result);
    if (measured <= acceptable) {
      best = result;
      break;
    }

    best = result;

    /**
     * Поправка пропорциональна промаху, а не фиксированные 0.6.
     * Фиксированная доля при промахе на 15% просила вдвое меньше нужного,
     * модель попадала в новый лимит с тем же промахом, и второй заход уходил
     * впустую так же, как первый. Сжимаем ровно настолько, насколько вылезли.
     */
    const corrected = Math.floor(budget * (acceptable / measured));
    budget = Math.max(400, Math.min(budget - 1, corrected));

    info(
      `Синтетик · «${groupName}», уровень ${level} (${what}): свёртка вышла ${measured} знаков ` +
        `при пределе ${acceptable}. Предел держит описание группы одного объёма независимо ` +
        `от числа файлов в ней — иначе свёртка вырождается в склейку. ` +
        `Переспрашиваю с лимитом ${budget}.`,
    );
  }

  const value = best!;

  // Последний рубеж. Сюда доходит редко, но молча пропускать переполнение нельзя:
  // обрезка кодом рвёт фразу на середине, и это единственное место, где объём
  // важнее связности.
  if (value.summary.length > acceptable) {
    warn(
      `Синтетик · «${groupName}», уровень ${level} (${what}): после двух заходов ` +
        `${value.summary.length} знаков вместо ${acceptable} — обрезаю по пределу, ` +
        `конец описания группы будет потерян.`,
    );
  }

  return {
    id: `syn:${groupName}:${level}:${coveredPaths.length}:${coveredPaths[0] ?? ''}`,
    groupName,
    level,
    title: value.title,
    summary:
      value.summary.length > acceptable
        ? `${value.summary.slice(0, acceptable - 1)}…`
        : value.summary,
    keyPoints: value.keyPoints.slice(0, 12),
    constraints: value.constraints.slice(0, 8),
    coveredPaths,
  };
}

/**
 * Иерархическая свёртка группы: попарно, снизу вверх, до единственного корня.
 * Нечётный элемент уровня переносится наверх как есть — синтезировать
 * его не с чем, и выдумывать пару ему не надо.
 */
export async function synthesizeGroup(
  ctx: AuthorContext,
  groupName: string,
  leaves: SynthesisPart[],
  charBudget: number,
  tolerance: number,
): Promise<SynthesisNode> {
  if (leaves.length === 0) {
    return {
      id: `syn:${groupName}:empty`,
      groupName,
      level: 0,
      title: groupName,
      summary: 'Группа пуста.',
      keyPoints: [],
      constraints: [],
      coveredPaths: [],
    };
  }

  if (leaves.length === 1) {
    const only = leaves[0]!;
    return {
      id: `syn:${groupName}:0:1:${only.coveredPaths[0] ?? ''}`,
      groupName,
      level: 0,
      title: only.title,
      summary: only.summary,
      keyPoints: only.keyPoints,
      constraints: only.constraints,
      coveredPaths: only.coveredPaths,
    };
  }

  let current: SynthesisPart[] = leaves;
  let level = 1;

  while (current.length > 1) {
    step(
      `Синтетик: «${groupName}», уровень ${level}, ${current.length} → ${Math.ceil(current.length / 2)}`,
    );

    const next: SynthesisPart[] = [];

    for (let i = 0; i < current.length; i += 2) {
      const left = current[i]!;
      const right = current[i + 1];

      if (!right) {
        next.push(left);
        continue;
      }

      const merged = await synthesizePair(
        ctx,
        groupName,
        level,
        [left, right],
        charBudget,
        tolerance,
      );
      next.push(merged);
    }

    current = next;
    level++;

    // Страховка от вырожденного случая: пары не сокращают множество.
    if (level > 32) break;
  }

  const root = current[0]!;
  return {
    id: `syn:${groupName}:root`,
    groupName,
    level,
    title: root.title,
    summary: root.summary,
    keyPoints: root.keyPoints,
    constraints: root.constraints,
    coveredPaths: root.coveredPaths,
  };
}
