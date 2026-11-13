import { AuthorRole } from '../config';
import { S } from '../system/io/json';
import type { InquiryMaterials } from '../system/orchestration/inquiry';
import type { ResolvedQuestion } from '../types';
import type { AuthorSpec } from './types';

/**
 * Разрешитель вопросов.
 *
 * Роли не было в замысле, и её отсутствие видно в каждом прогоне: страница
 * файла заканчивалась разделом «Осталось непонятным», то есть документация
 * признавалась неполной там, где ответ существовал и лежал в двух файлах
 * от вопроса. Инженер не мог его достать не потому, что мал, а потому, что
 * разбирает снизу вверх: в момент разбора `cache.ts` файлы, которые его
 * вызывают, ещё не существуют для системы, а про `budget.ts` он знает одну
 * строку назначения.
 *
 * Поэтому вопросы разрешаются отдельной фазой, когда разобрано всё, и на вход
 * приходят найденные кодом строки — объявления, использования, назначения
 * соседей. Разрешитель не ищет, он объясняет найденное.
 *
 * Два запрета делают роль безопасной. Первый: ответ обязан ссылаться на строки,
 * и ссылку проверяет код — ответ без подтверждения понижается до границы разбора.
 * Второй: если ответа в показанном нет, требуется не догадка, а утверждение
 * о границе — что именно определяет это поведение и почему из кода не выводится.
 * Вопрос, превращённый в «поведение задаёт библиотека openai», объясняет
 * читателю ровно столько же, сколько знает система, и ни знаком больше.
 */

export type ResolverInput = {
  relPaths: string[];
  purpose: string;
  questions: string[];
  /** Код самого файла с номерами строк: вопрос задан именно про него. */
  source: string;
  materials: InquiryMaterials;
};

const SYSTEM = [
  'Ты разбираешь вопросы, оставшиеся после разбора кода.',
  '',
  'Тебе дан файл, вопросы о нём и материалы: объявления упомянутых сущностей',
  'из других файлов, места их использования, назначения соседей по графу',
  'зависимостей. Материалы найдены поиском по проекту, а не тобой, и других',
  'у тебя не будет.',
  '',
  'На каждый вопрос ровно один из двух ответов.',
  '',
  'Первый: ответ в показанном есть. Тогда answered: true, scope: "project",',
  'и в answer — объяснение по существу вопроса, с опорой на конкретные строки.',
  'В evidence перечисли те строки, из которых ответ следует. Номера строк взяты',
  'из левой колонки материалов — она добавлена для тебя и частью кода не является.',
  'Объясняй механизм, а не пересказывай сигнатуру: спрашивали «как это',
  'взаимодействует», значит ответ про порядок и следствия, а не про имена.',
  '',
  'Второй: ответа в показанном нет. Тогда answered: false и в answer —',
  'утверждение о границе: что именно определяет это поведение и почему из кода',
  'проекта оно не выводится. scope: "outside", если дело в библиотеке, среде,',
  'решении автора или чём-то ещё вне этих файлов; scope: "project", если ответ',
  'в проекте существует, но в материалы не попал.',
  '',
  'Примеры границы, как надо:',
  '- «Набор полей ошибки определяется библиотекой openai; в коде проекта',
  '  проверяется только error.status, поэтому что придёт при его отсутствии,',
  '  из этих файлов не следует.»',
  '- «Длина ключа выбрана автором и в коде не обоснована; видно лишь, что',
  '  ключ становится именем файла кэша.»',
  '',
  'Запрещено:',
  '- отвечать вопросом. Ни один answer не может заканчиваться знаком вопроса;',
  '- писать «возможно», «вероятно», «скорее всего». Либо следует из строк,',
  '  либо это граница разбора;',
  '- ссылаться на файл или строку, которых нет в материалах. Ссылки проверяются',
  '  кодом, и выдуманная ссылка обнуляет весь ответ;',
  '- отвечать на вопрос, которого не задавали.',
].join('\n');

const ANSWER_SHAPE = S.object({
  answers: S.array(
    S.object({
      question: S.string('вопрос дословно, как он был задан'),
      answered: S.boolean('следует ли ответ из показанных материалов'),
      answer: S.string('объяснение либо утверждение о границе разбора; не вопрос'),
      scope: S.string('"project" или "outside"'),
      evidence: S.array(
        S.object({
          relPath: S.string('путь к файлу из материалов'),
          fromLine: S.number(1, undefined, 'номер первой строки'),
          toLine: S.number(1, undefined, 'номер последней строки'),
        }),
      ),
    }),
  ),
});

export const resolverSpec: AuthorSpec<ResolverInput, { answers: ResolvedQuestion[] }> = {
  role: AuthorRole.Resolver,
  promptVersion: 'resolver.v1',
  system: SYSTEM,
  shape: ANSWER_SHAPE,
  describe: (input) => input.relPaths.join(', '),

  buildPrompt(input) {
    const parts: string[] = [
      `Файл: ${input.relPaths.join(', ')}`,
      `Его назначение по разбору: ${input.purpose}`,
      '',
      'ВОПРОСЫ:',
      ...input.questions.map((question, index) => `${index + 1}. ${question}`),
      '',
    ];

    const { materials } = input;

    if (materials.excerpts.length > 0) {
      parts.push('МАТЕРИАЛЫ — объявления из других файлов проекта:', '');
      for (const excerpt of materials.excerpts) {
        parts.push(
          `--- ${excerpt.relPath}, строки ${excerpt.fromLine}-${excerpt.toLine} (${excerpt.why}) ---`,
          excerpt.text,
          '',
        );
      }
    }

    if (materials.usages.length > 0) {
      parts.push('МАТЕРИАЛЫ — где это используется в проекте:', '');
      for (const usage of materials.usages) {
        parts.push(`- ${usage.name}: ${usage.relPath}:${usage.line} — ${usage.text}`);
      }
      parts.push('');
    }

    if (materials.dependencies.length > 0) {
      parts.push('МАТЕРИАЛЫ — от чего этот файл зависит:', '');
      for (const dependency of materials.dependencies) {
        parts.push(`- ${dependency.relPath}: ${dependency.purpose}`);
        if (dependency.entities.length > 0) {
          parts.push(`  сущности: ${dependency.entities.join(', ')}`);
        }
      }
      parts.push('');
    }

    if (materials.dependents.length > 0) {
      parts.push('МАТЕРИАЛЫ — кто зависит от этого файла:', '');
      for (const dependent of materials.dependents) {
        parts.push(`- ${dependent.relPath}${dependent.purpose ? `: ${dependent.purpose}` : ''}`);
      }
      parts.push('');
    }

    if (materials.externals.length > 0) {
      parts.push(
        `Внешние пакеты этого файла (их код в проекте отсутствует): ` +
          `${materials.externals.slice(0, 20).join(', ')}`,
        '',
      );
    }

    if (materials.unknownNames.length > 0) {
      parts.push(
        `Имена из вопросов, которых в проекте нет вовсе: ` +
          `${materials.unknownNames.slice(0, 20).join(', ')}. ` +
          `Всё, что опирается на них, — граница разбора.`,
        '',
      );
    }

    if (materials.context.length > 0) {
      parts.push(
        'МАТЕРИАЛЫ — найденное поиском вне кода проекта (контекст, не доказательство):',
        '',
      );
      for (const item of materials.context) {
        parts.push(`- ${item.source}:`, item.text, '');
      }
    }

    parts.push('КОД РАЗБИРАЕМОГО ФАЙЛА:', '', input.source);

    return parts.join('\n');
  },

  /**
   * Доводка кодом, а не промптом: сопоставление ответов с заданными вопросами
   * и нормализация scope. Ответ на вопрос, которого не задавали, — выдумка,
   * и её место в мусоре, а не в документации.
   */
  finalize(raw, input): { answers: ResolvedQuestion[] } {
    const value = raw as {
      answers: {
        question: string;
        answered: boolean;
        answer: string;
        scope: string;
        evidence: { relPath: string; fromLine: number; toLine: number }[];
      }[];
    };

    const byQuestion = new Map<string, string>();
    for (const question of input.questions) byQuestion.set(normalize(question), question);

    const answers: ResolvedQuestion[] = [];
    const used = new Set<string>();

    for (const answer of value.answers ?? []) {
      const exact = byQuestion.get(normalize(answer.question ?? ''));
      const question = exact ?? closest(answer.question ?? '', input.questions);
      if (!question || used.has(question)) continue;
      used.add(question);

      const text = (answer.answer ?? '').trim();
      // Ответ, оставшийся вопросом, ответом не является.
      const stillAsking = text.endsWith('?') || text.length === 0;

      answers.push({
        question,
        answered: Boolean(answer.answered) && !stillAsking,
        answer: text,
        scope: answer.scope === 'outside' ? 'outside' : 'project',
        evidence: answer.evidence ?? [],
      });
    }

    // Вопрос, на который Разрешитель не ответил вовсе, тоже должен быть закрыт:
    // молча пропавший вопрос выглядит как отвеченный, а это неправда.
    for (const question of input.questions) {
      if (used.has(question)) continue;
      answers.push({
        question,
        answered: false,
        answer: 'Разрешитель не дал ответа на этот вопрос.',
        scope: 'project',
        evidence: [],
      });
    }

    return { answers };
  },
};

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[«»"'`]/g, '')
    .trim();
}

/** Модель охотно перефразирует вопрос. Сопоставляем по общим словам. */
function closest(candidate: string, questions: string[]): string | undefined {
  const words = new Set(
    normalize(candidate)
      .split(' ')
      .filter((word) => word.length > 3),
  );
  if (words.size === 0) return undefined;

  let best: { question: string; score: number } | undefined;

  for (const question of questions) {
    const other = normalize(question)
      .split(' ')
      .filter((word) => word.length > 3);
    if (other.length === 0) continue;

    const common = other.filter((word) => words.has(word)).length;
    const score = common / other.length;
    if (score > (best?.score ?? 0)) best = { question, score };
  }

  return best && best.score >= 0.4 ? best.question : undefined;
}
