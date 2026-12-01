import { AuthorRole } from '../config';
import { S } from '../system/io/json';
import type { AuthorSpec } from './types';

/**
 * Анатом.
 *
 * Раньше эта роль делала две работы сразу: находила сущности по исходнику
 * и объясняла их. Первая — синтаксическая и делается деревом: имена, виды,
 * диапазоны и сигнатуры извлекаются детерминированно, и модели здесь нечего
 * добавлять, кроме ошибок. Вторая — семантическая и остаётся за моделью:
 * что сущность делает, зачем нужна, как связана с соседями.
 *
 * Поэтому вход теперь — готовый список сущностей, а выход — только описания.
 * Модель не может сдвинуть диапазон, придумать сущность или потерять её:
 * список пришёл из кода, а сопоставление идёт по ключу `имя@строка`.
 */

/** Сущность, уже найденная деревом: модели остаётся её объяснить. */
export type AnatomistEntity = {
  /** `name@fromLine` — ключ сопоставления ответа с объявлением. */
  key: string;
  name: string;
  kind: string;
  owner?: string;
  fromLine: number;
  toLine: number;
  declaration: string;
};

export type AnatomistInput = {
  relPaths: string[];
  /** Исходник с номерами строк. Для цикла — все файлы компоненты подряд. */
  source: string;
  /** Назначение соседей по графу: контекст, которого в самом файле нет. */
  dependencies: { relPath: string; purpose: string }[];
  /** Ответы на вопросы, найденные в других файлах проекта. */
  connections: { question: string; answer: string }[];
  /** Готовый список сущностей: найден деревом, не моделью. */
  entities: AnatomistEntity[];
};

export type AnatomistAnswer = {
  descriptions: { key: string; description: string; selfDescriptveness: number }[];
};

export const anatomistSpec: AuthorSpec<AnatomistInput, AnatomistAnswer> = {
  role: AuthorRole.Anatomist,
  promptVersion: 'anatomist.v2',
  system: [
    'Ты объясняешь сущности файла, которые уже найдены синтаксическим разбором.',
    '',
    'СПИСОК СУЩНОСТЕЙ дан тебе и не обсуждается: не добавляй своих, не убирай',
    'чужих и не меняй строки. Твоя работа — для каждой сущности из списка написать',
    'description и оценить selfDescriptveness.',
    '',
    'Что писать в description:',
    '- что эта сущность делает и зачем нужна, 2-4 предложения;',
    '- не пересказ сигнатуры: «принимает a и b и возвращает c» читатель видит сам;',
    '- если смысл понятен только из связей — скажи это, контекст связей дан ниже.',
    '',
    'Что писать в selfDescriptveness:',
    '- 0 — без контекста не понять, 1 — всё ясно из описания.',
    '',
    'Запрещено:',
    '- придумывать поведение, которого не видно в коде и связях;',
    '- писать о процессе разбора вместо существа дела;',
    '- менять ключи: `name@fromLine` копируется дословно.',
  ].join('\n'),
  shape: S.object({
    descriptions: S.array(
      S.object({
        key: S.string('ключ сущности из списка, дословно: имя@строка'),
        description: S.string('что делает и зачем нужна, 2-4 предложения'),
        selfDescriptveness: S.number(
          0,
          1,
          'насколько описание самодостаточно: 0 — без контекста не понять, 1 — всё ясно',
        ),
      }),
    ),
  }),
  describe: (input) => input.relPaths.join(', '),
  buildPrompt(input) {
    const parts: string[] = [`ФАЙЛ: ${input.relPaths.join(', ')}`, ''];

    parts.push('СУЩНОСТИ, НАЙДЕННЫЕ В КОДЕ (объясни каждую, ключ не меняй):');
    for (const entity of input.entities) {
      const owner = entity.owner ? ` (в ${entity.owner})` : '';
      parts.push(
        `- ${entity.key}: ${entity.kind}${owner}, строки ${entity.fromLine}-${entity.toLine}; ${entity.declaration}`,
      );
    }
    parts.push('');

    if (input.dependencies.length > 0) {
      parts.push('НА ЧТО ОПИРАЕТСЯ (назначение соседей):');
      for (const dependency of input.dependencies) {
        parts.push(`- ${dependency.relPath}: ${dependency.purpose}`);
      }
      parts.push('');
    }

    if (input.connections.length > 0) {
      parts.push('ЧТО ВЫЯСНЕНО ПО СВЯЗЯМ (ответы из других файлов проекта):');
      for (const connection of input.connections) {
        parts.push(`- ${connection.question} — ${connection.answer}`);
      }
      parts.push('');
    }

    parts.push(input.source);

    return parts.join('\n');
  },
};
