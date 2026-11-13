import { AuthorRole } from '../config';
import { S } from '../system/io/json';
import type { FileRepresentation } from '../types';
import type { AuthorSpec } from './types';

/**
 * Программист-инженер.
 *
 * Самая многочисленная роль: один заход на каждую компоненту. Смотрит
 * на конкретный код и спрашивает себя, зачем он такой.
 *
 * Ключевое отличие от прежнего прототипа: он видит файл не в пустоте,
 * а вместе с уже готовыми представлениями тех файлов, от которых этот зависит.
 * Дирижёр гарантирует такой порядок, поэтому к моменту разбора src/main.ts
 * про package.json и src/core/scanner.ts уже известно.
 */

const REPRESENTATION_SHAPE = S.object({
  title: S.string(
    'как эта часть называется по-человечески: «Автор-инженер», «Кэш ответов модели», ' +
      '«Разбор аргументов командной строки». Не имя файла и не имя класса',
  ),
  purpose: S.string('какую задачу решает этот код, 1-3 предложения'),
  responsibilities: S.array(S.string('отдельная зона ответственности')),
  entities: S.array(S.string('самостоятельная сущность: тип, класс, функция, конфиг')),
  claims: S.array(
    S.object({
      statement: S.string('проверяемое утверждение о коде'),
      confidence: S.number(0, 1),
      evidence: S.array(
        S.object({
          relPath: S.string('путь к файлу'),
          fromLine: S.number(1, undefined, 'номер первой строки'),
          toLine: S.number(1, undefined, 'номер последней строки'),
        }),
      ),
    }),
  ),
  confidence: S.number(0, 1, 'насколько уверенно ты понял этот код'),
  openQuestions: S.array(
    S.object({
      question: S.string('что осталось непонятным именно в этом коде'),
      /**
       * Откуда это можно выяснить.
       *
       * Без адреса вопрос уходил Разрешителю как есть, и материалы под него
       * собирались по соседям в графе — то есть наугад. С кандидатами поиск
       * идёт точно, а выдуманный путь отбрасывается проверкой по проекту.
       */
      candidates: S.array(S.string('путь к файлу или сущности, где это выяснить')),
    }),
  ),
});

const SYSTEM = [
  'Ты программист-инженер. Тебе дан код и вопрос: почему он такой.',
  '',
  'Спрашивай себя:',
  '- какую задачу этот код решает и почему именно так;',
  '- какие самостоятельные сущности здесь можно выделить и где между ними граница;',
  '- что здесь следствие требований, а что — следствие выбранного инструмента.',
  '',
  'Дисциплина:',
  '- каждое утверждение в claims сопровождается номерами строк, на которых оно основано.',
  '  Строки взяты из левой колонки — она добавлена для тебя и частью кода не является;',
  '- не пересказывай сигнатуры. Пересказ не объясняет, зачем код существует;',
  '- не описывай то, чего в этом файле нет, даже если оно логично было бы;',
  '- confidence ставь честно. Низкая оценка запускает дополнительный разбор,',
  '  а завышенная просто проносит ошибку дальше по цепочке.',
  '',
  'Если тебе дали ОБЪЯВЛЕНИЯ ИЗ ЗАВИСИМОСТЕЙ — это точные сведения, добытые',
  'из кода, а не догадка. Пользуйся ими вместо догадок о том, что делает чужая',
  'функция: спросить больше не у кого, а здесь есть имя, файл и строки.',
  '',
  'openQuestions заполняй только тем, чего действительно нет в показанном.',
  'В candidates укажи, откуда это можно выяснить: путь к файлу, который вызывается,',
  'или где объявлена нужная сущность. Пустой список допустим, если адреса не видно.',
].join('\n');

/** Объявление сущности, которую этот код использует. Добыто кодом, не моделью. */
export type UsedDeclaration = {
  /** Имя в коде: по нему модель отличает вызов от общего слова. */
  name: string;
  kind: string;
  relPath: string;
  fromLine: number;
  toLine: number;
  /** Строка объявления как есть: видно сигнатуру и то, что это за сущность. */
  declaration: string;
};

export type EngineerInput = {
  relPaths: string[];
  isCycle: boolean;
  /** Исходник с номерами строк. Для цикла — все файлы компоненты подряд. */
  source: string;
  chunkNote?: string;
  dependencies: { relPath: string; purpose: string }[];
  /** Что объявлено в зависимостях: точнее, чем их назначение одной строкой. */
  usedDeclarations?: UsedDeclaration[];
  externals: string[];
  guidingQuestions: string[];
  /** Дополнительный контекст из поиска (для итеративного уточнения). */
  additionalContext?: string;
};

export const engineerSpec: AuthorSpec<
  EngineerInput,
  Omit<FileRepresentation, 'componentId' | 'relPaths'>
> = {
  role: AuthorRole.Engineer,
  // v2: openQuestions стали объектами с кандидатами. Старые ответы из кэша
  // несут строки и в новый код приходить не должны.
  promptVersion: 'engineer.v2',
  system: SYSTEM,
  shape: REPRESENTATION_SHAPE,
  describe: (input) => input.relPaths.join(', ') + (input.chunkNote ? ' (часть)' : ''),
  buildPrompt(input) {
    const parts: string[] = [];

    if (input.isCycle) {
      parts.push(
        'Эти файлы образуют цикл зависимостей и разбираются вместе:',
        input.relPaths.map((path) => `  ${path}`).join('\n'),
        'Объясни, почему они замкнуты друг на друга — это часть ответа на вопрос «почему код такой».',
        '',
      );
    } else {
      parts.push(`Файл: ${input.relPaths[0]}`, '');
    }

    if (input.chunkNote) parts.push(input.chunkNote, '');

    if (input.dependencies.length > 0) {
      parts.push('УЖЕ РАЗОБРАНО — то, от чего этот код зависит:');
      for (const dependency of input.dependencies) {
        parts.push(`- ${dependency.relPath}: ${dependency.purpose}`);
      }
      parts.push('');
    }

    /**
     * Объявления из зависимостей.
     *
     * Это не пересказ и не сводка: имя, файл, строки и строка объявления,
     * добытые разбором кода. Инженер видит, что `budget.record` — это метод
     * с такими-то параметрами, и не додумывает его поведение. Спрашивать
     * у него «что делает эта функция» больше не нужно — ответ уже здесь.
     */
    if (input.usedDeclarations && input.usedDeclarations.length > 0) {
      parts.push('ОБЪЯВЛЕНИЯ ИЗ ЗАВИСИМОСТЕЙ — что именно ты вызываешь:');
      for (const item of input.usedDeclarations) {
        parts.push(
          `- ${item.name} (${item.kind}) — ${item.relPath}:${item.fromLine}-${item.toLine}`,
          `  ${item.declaration}`,
        );
      }
      parts.push('');
    }

    if (input.externals.length > 0) {
      parts.push(`Внешние зависимости файла: ${input.externals.slice(0, 30).join(', ')}`, '');
    }

    if (input.guidingQuestions.length > 0) {
      parts.push(
        'ВОПРОСЫ, С КОТОРЫХ СТОИТ НАЧАТЬ (их поставил методолог, посмотрев на этот файл):',
        ...input.guidingQuestions.map((question) => `- ${question}`),
        '',
      );
    }

    if (input.additionalContext) {
      parts.push(
        'ДОПОЛНИТЕЛЬНЫЙ КОНТЕКСТ (найдено поиском для ответа на вопросы):',
        '',
        input.additionalContext,
        '',
      );
    }

    parts.push('КОД:', '', input.source);

    return parts.join('\n');
  },
};

/**
 * Сведение частей крупного файла.
 *
 * Файл, не влезающий в контекст, разбирается по кускам, и куски надо сложить
 * в одно представление. Отдельный заход, потому что задача здесь другая:
 * не понять код, а увидеть целое за фрагментами.
 */
export type EngineerMergeInput = {
  relPath: string;
  parts: Omit<FileRepresentation, 'componentId' | 'relPaths'>[];
};

export const engineerMergeSpec: AuthorSpec<
  EngineerMergeInput,
  Omit<FileRepresentation, 'componentId' | 'relPaths'>
> = {
  role: AuthorRole.Engineer,
  promptVersion: 'engineer.merge.v2',
  system: [
    'Ты программист-инженер. Файл был слишком велик и разобран по частям.',
    'Перед тобой представления частей одного и того же файла.',
    '',
    'Сведи их в одно представление целого файла:',
    '- назначение формулируй для файла, а не для куска;',
    '- повторы убери, но ни одной уникальной сущности не потеряй;',
    '- ссылки на строки сохрани как есть — они уже привязаны к правильным местам;',
    '- confidence возьми не выше минимальной из частей: целое понято не лучше',
    '  худшей своей части.',
  ].join('\n'),
  shape: REPRESENTATION_SHAPE,
  describe: (input) => `сведение частей ${input.relPath}`,
  buildPrompt(input) {
    const parts: string[] = [`Файл: ${input.relPath}`, ''];

    input.parts.forEach((part, index) => {
      parts.push(`### Часть ${index + 1} из ${input.parts.length}`);
      parts.push(`Назначение: ${part.purpose}`);
      if (part.responsibilities.length > 0) {
        parts.push(`Ответственности: ${part.responsibilities.join('; ')}`);
      }
      if (part.entities.length > 0) parts.push(`Сущности: ${part.entities.join(', ')}`);
      for (const claim of part.claims) {
        const where = claim.evidence
          .map((item) => `${item.relPath}:${item.fromLine}-${item.toLine}`)
          .join(', ');
        parts.push(`- ${claim.statement} [${where}]`);
      }
      parts.push(`Уверенность: ${part.confidence}`);
      parts.push('');
    });

    return parts.join('\n');
  },
};
