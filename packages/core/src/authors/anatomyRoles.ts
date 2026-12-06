import { AuthorRole } from '../config';
import { S } from '../system/io/json';
import type { EntityRelation } from '../types';
import type { AuthorSpec } from './types';

/**
 * Анатом и Аналитик роли одним вызовом.
 *
 * Прежде это были две роли и два обращения к модели на каждый файл: сначала
 * «что это такое», потом «чем это является для системы». Второе опиралось
 * на ответ первого — и модель заново читала тот же файл, видя уже написанные
 * ею же описания. На 128 представлениях это 128 лишних запросов, а содержимое
 * запросов совпадало почти целиком.
 *
 * Здесь одна роль отвечает за обе части, и это меняет не только число вызовов.
 * Описание сущности и её роль пишутся вместе, поэтому не расходятся: прежде
 * Анатом называл `run` «запускает задачу», а Аналитик в другом вызове мог
 * сказать про тот же `run` совсем другое, и согласовывать их было некому.
 *
 * Обе части ответа необязательны по отдельности. Сбой формы в одной части
 * не должен обнулять другую: описание сущности без ролей полезно, роли без
 * описаний — тоже, а «пусто всё» значит «не вышло» и видно как таковое.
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

/** Место, где имя сущности встречается в проекте. */
export type Usage = { relPath: string; line: number; text: string };

/** Связь сущности с соседями: то, по чему видно её роль, а не назначение. */
export type RelatedEntity = EntityRelation & {
  description?: string;
  /**
   * Роль соседа, если его слой уже разобран. Идёт отдельно от краткого
   * описания: автор должен опираться на роль зависимости, а не пересказывать
   * её поведение заново.
   */
  detail?: string;
  selfDescriptveness?: number;
};

export type AnatomyRolesInput = {
  relPaths: string[];
  /** Назначение части: чем она является для проекта, по мнению Инженера. */
  purpose: string;
  /** Исходник с номерами строк: единственный материал для описаний. */
  source: string;
  /** Список сущностей — найден деревом, не моделью. */
  entities: AnatomistEntity[];
  /** Для каждой сущности: где её встречают и с чем она связана. */
  contexts: {
    key: string;
    usages: Usage[];
    dependencies: RelatedEntity[];
    dependents: RelatedEntity[];
  }[];
  /** Назначение соседей по графу: контекст, которого в самом файле нет. */
  dependencies: { relPath: string; purpose: string }[];
  dependents: { relPath: string; purpose: string }[];
  /** Что выяснено по связям в других файлах. */
  connections: { question: string; answer: string }[];
  /** Вердикт Эпистемолога: что надо понимать до этой части. */
  presupposes: string[];
  placement: string;
  /** Закрытый перечень возможностей: имя выбирается из него, а не пишется. */
  capabilities: { name: string; rationale: string }[];
};

export type AnatomyRolesOutput = {
  descriptions?: { key: string; description: string; selfDescriptveness: number }[];
  nodes?: {
    name: string;
    detail: string;
    tags: string[];
    capabilities: string[];
    label: string;
  }[];
  whyDepends?: string;
  howUsed?: string;
  whatPresupposed?: string;
};

const SYSTEM = [
  'Ты объясняешь файл проекта: его сущности и их роль в системе.',
  '',
  'СПИСОК СУЩНОСТЕЙ дан тебе и не обсуждается: не добавляй своих, не убирай',
  'чужих и не меняй строки. Ключ `имя@строка` копируется дословно.',
  '',
  'У тебя две части ответа, и они про одно и то же с разных сторон.',
  '',
  'ПЕРВАЯ — descriptions: что сущность делает и зачем нужна, по её коду.',
  '- 2-4 предложения; не пересказ сигнатуры: «принимает a и b» читатель видит сам;',
  '- selfDescriptveness: 0 — без контекста не понять, 1 — всё ясно из описания.',
  '',
  'ВТОРАЯ — nodes: чем сущность является для системы.',
  '- detail: роль в проекте, а не пересказ description: на что опираются другие',
  '  части через dependents и места использования; если у зависимости уже показана',
  '  «Роль в системе», продолжай от неё, а не повторяй её; где связей не хватает —',
  '  ограничения и что сломается, если поведение изменить;',
  '- tags: короткие метки назначения («кэширование», «разбор аргументов»),',
  '  нижний регистр, два-четыре; тег реализации («асинхронная функция») не годится;',
  '- capabilities: имена ТОЛЬКО из присланного перечня, дословно, одно-три.',
  '  Своё имя не придумывай: перечень сверен по всему проекту;',
  '- label: одно короткое предложение о том, что сущность делает, на языке',
  '  читателя навигации: «проверяет утверждение по строкам кода», а не имя из кода.',
  '',
  'Обе части должны говорить об одном и том же: если в description сказано, что',
  'сущность кэширует ответы, то в detail не может быть написано, что она их',
  'только логирует. Расхождение — ошибка, а не нюанс.',
  '',
  'Затем три текста о файле целиком:',
  '- whyDepends: зачем файлу именно эти зависимости, что он берёт у каждой;',
  '- howUsed: как этим файлом пользуются другие части, в каком порядке и ради чего;',
  '- whatPresupposed: что нужно понимать до этого файла и почему без этого он не читается.',
  '',
  'Запрещено: придумывать поведение, которого не видно в коде и связях; писать',
  'о процессе разбора вместо существа дела; ссылаться на возможность, которой',
  'нет в перечне.',
].join('\n');

const NODE_SHAPE = S.object({
  name: S.string('имя сущности дословно как во входных данных, с владельцем: Bench.run'),
  detail: S.string(
    [
      'роль в проекте: на что опираются dependents и места использования;',
      'детали реализации: поля объекта, аргументы и результат функции;',
      'ограничения и риски: что сломается, если её поведение изменить.',
    ].join('\n'),
  ),
  tags: S.array(S.string('метка назначения, одно-два слова в нижнем регистре')),
  capabilities: S.array(
    S.string('имя возможности дословно из присланного перечня; пусто, если ни одна не подходит'),
  ),
  label: S.string('что сущность делает — по-русски, без имени из кода'),
});

export const anatomyRolesSpec: AuthorSpec<AnatomyRolesInput, AnatomyRolesOutput> = {
  role: AuthorRole.AnatomyRoles,
  promptVersion: 'anatomy-roles.v2',
  system: SYSTEM,
  shape: S.object({
    descriptions: S.optional(
      S.array(
        S.object({
          key: S.string('ключ сущности из списка, дословно: имя@строка'),
          description: S.string('что делает и зачем нужна, 2-4 предложения'),
          selfDescriptveness: S.number(
            0,
            1,
            'насколько описание самодостаточно: 0 — без контекста не понять, 1 — всё ясно',
          ),
        }),
        'описания сущностей; если не удалось — опусти поле целиком',
      ),
    ),
    nodes: S.optional(S.array(NODE_SHAPE, 'роли сущностей; если не удалось — опусти поле целиком')),
    whyDepends: S.optional(S.string('зачем файлу его зависимости')),
    howUsed: S.optional(S.string('как файлом пользуются другие части системы')),
    whatPresupposed: S.optional(S.string('что нужно понимать до этого файла и почему')),
  }),
  describe: (input) => input.relPaths.join(', '),
  buildPrompt(input) {
    const parts: string[] = [`ФАЙЛ: ${input.relPaths.join(', ')}`];

    if (input.purpose) parts.push(`Назначение: ${input.purpose}`);
    parts.push('');

    if (input.capabilities.length > 0) {
      parts.push('ВОЗМОЖНОСТИ ПРОЕКТА (выбирать только отсюда, дословно):');
      for (const capability of input.capabilities) {
        parts.push(
          `- ${capability.name}${capability.rationale ? ` — ${capability.rationale}` : ''}`,
        );
      }
      parts.push('');
    }

    parts.push('СУЩНОСТИ, НАЙДЕННЫЕ В КОДЕ:');
    for (const entity of input.entities) {
      const owner = entity.owner ? ` (в ${entity.owner})` : '';
      parts.push(
        `- ${entity.key}: ${entity.kind}${owner}, строки ${entity.fromLine}-${entity.toLine}; ${entity.declaration}`,
      );
    }
    parts.push('');

    parts.push('ГДЕ ВСТРЕЧАЮТСЯ И С ЧЕМ СВЯЗАНЫ:', '');
    for (const context of input.contexts) {
      parts.push(`### ${context.key}`);

      if (context.usages.length === 0) {
        parts.push('Мест использования не найдено.');
      } else {
        for (const usage of context.usages) {
          parts.push(`- ${usage.relPath}:${usage.line} — ${usage.text.trim()}`);
        }
      }

      pushRelated(parts, 'ЗАВИСИТ ОТ', context.dependencies);
      pushRelated(parts, 'ОТ НЕЁ ЗАВИСЯТ', context.dependents);
      parts.push('');
    }

    if (input.dependencies.length > 0) {
      parts.push('ЗАВИСИМОСТИ ФАЙЛА:');
      for (const item of input.dependencies) parts.push(`- ${item.relPath}: ${item.purpose}`);
      parts.push('');
    }

    if (input.dependents.length > 0) {
      parts.push('КТО ЗАВИСИТ ОТ ФАЙЛА:');
      for (const item of input.dependents) parts.push(`- ${item.relPath}: ${item.purpose}`);
      parts.push('');
    }

    if (input.connections.length > 0) {
      parts.push('ЧТО ВЫЯСНЕНО ПО СВЯЗЯМ:');
      for (const connection of input.connections) {
        parts.push(`- ${connection.question} — ${connection.answer}`);
      }
      parts.push('');
    }

    if (input.presupposes.length > 0) {
      parts.push(`ПРЕДПОЛАГАЕТ ПОНИМАНИЕ: ${input.presupposes.join(', ')}`);
    }
    if (input.placement) parts.push(`МЕСТО В ПОРЯДКЕ ИЗУЧЕНИЯ: ${input.placement}`);

    parts.push('', input.source);

    return parts.join('\n');
  },
};

function pushRelated(parts: string[], title: string, relations: RelatedEntity[]): void {
  if (relations.length === 0) return;

  parts.push(`${title} СУЩНОСТЕЙ:`);
  for (const relation of relations) {
    parts.push(`Имя сущности: ${relation.name}`);
    parts.push(`Ссылка: ${relation.relPath}:${relation.fromLine}-${relation.toLine}`);
    if (relation.description) parts.push(relation.description);
    // Роль соседа — отдельным фактом: она не заменяет краткое описание.
    if (relation.detail) parts.push(`Роль в системе: ${relation.detail}`);

    for (const usage of relation.usages) {
      parts.push(`- ${usage.relPath}:${usage.line} — ${usage.text.trim()}`);
    }
  }
}
