import { AuthorRole } from '../config';
import { S } from '../system/io/json';
import type { EntityRelation } from '../types';
import type { AuthorSpec } from './types';

/**
 * Аналитик роли.
 *
 * Отвечает на вопрос, на который из одного файла ответить нельзя: чем эта
 * часть является для системы. Анатом описал каждый узел по его собственному
 * коду; здесь к этому добавляются места, где узел действительно вызывают, —
 * и описание перестаёт быть пересказом реализации.
 *
 * Работает по файлу, а не по узлу: один вызов на файл вместо одного на
 * сущность. Разница в стоимости — порядок, разница в качестве — нет,
 * потому что узлы одного файла объясняются через общий контекст.
 *
 * Здесь же переписываются три раздела страницы, которые до сих пор были
 * сухими списками. «Опирается на» перечисляло импорты, но не говорило,
 * зачем они; «Чему служит» перечисляло зависимых, но не говорило, как именно
 * ими пользуются. Список — это факт из графа, он остаётся; объяснение —
 * работа автора.
 */

export type RoleAnalystNode = {
  name: string;
  kind: string;
  description: string;
  /** Места, где узел упоминается: файл, строка и сама строка. */
  usages: { relPath: string; line: number; text: string }[];
  /** Сущности, от которых зависит этот узел, с местами использования. */
  dependencies: (EntityRelation & { description?: string; selfDescriptveness?: number })[];
  /** Сущности, которые зависят от этого узла, с местами использования. */
  dependents: (EntityRelation & { description?: string; selfDescriptveness?: number })[];
  selfDescriptveness: number; // 0-1, насколько описание самодостаточно: 0 — без контекста не понять, 1 — всё ясно из описания
  declaration: string; // объявление (сигнатура/декларация), сохраняя только типы и структуру, но убирая тела функций и значения
};

export type RoleAnalystInput = {
  relPaths: string[];
  purpose: string;
  nodes: RoleAnalystNode[];
  dependencies: { relPath: string; purpose: string }[];
  dependents: { relPath: string; purpose: string }[];
  /** Что, по мнению Эпистемолога, надо понимать до этой части. */
  presupposes: string[];
  placement: string;
};

export type RoleAnalystOutput = {
  nodes: { name: string; detail: string; tags: string[] }[];
  whyDepends: string;
  howUsed: string;
  whatPresupposed: string;
};

export const roleAnalystSpec: AuthorSpec<RoleAnalystInput, RoleAnalystOutput> = {
  role: AuthorRole.RoleAnalyst,
  promptVersion: 'role-analyst.v1',
  system: [
    'Ты объясняешь роль части системы и её сущностей.',
    '',
    'Тебе дают сущности файла с их кратким описанием, места, где имя',
    'сущности встречается в проекте, и связи сущности с другими сущностями.',
    'Места найдены текстовым поиском и отфильтрованы по графу импортов,',
    'поэтому среди них бывает мусор: совпадение имени в комментарии,',
    'тёзка-переменная. Опирайся на те, которые действительно выглядят',
    'применением, остальные игнорируй молча.',
    '',
    'По каждой сущности дай detail — развёрнутое описание:',
    '- что она делает и почему устроена именно так;',
    '- в каких частях системы задействована и как именно ею пользуются;',
    '- детали реализации: поля объекта, аргументы и результат функции;',
    '- связанные узлы и их назначение; для типов и интерфейсов — описание членов;',
    '- ограничения и риски: что сломается, если её поведение изменить.',
    '- правила и ограничения: что нельзя делать с этой сущностью, а что обязательно;',
    '- что сломается, если её поведение изменить.',
    'Используй связи dependencies и dependents как дополнительный материал:',
    'dependencies показывают, какие сущности используются этим узлом, а',
    'dependents — какие сущности используют этот узел. Проверяй места',
    'использования и объясняй роль связей только там, где она понятна из',
    'контекста; не придумывай назначение по одному имени.',
    'Если мест использования не нашлось — так и скажи: сущность либо точка',
    'входа, либо не используется. Не выдумывай применений.',
    'Используй также и поле declaration: оно показывает сигнатуру/декларацию сущности, без тела функции и значений переменных, только типы и структуру. Это помогает понять, как именно сущность используется и какие у неё ограничения.',
    'Обращай внимание на поле selfDescriptveness: оно показывает, насколько описание сущности (поле description) самодостаточно. Если значение близко к 0, значит, описание не понятно без контекста, и тебе нужно объяснить, как именно сущность используется в системе. Если значение близко к 1, значит, описание достаточно для понимания без контекста.',
    'Не забывай посмотреть и на поле usages: оно показывает, где именно и как в проекте используется сущность. Используй эти места для проверки и уточнения своих объяснений.',
    'tags — короткие метки назначения, по которым сущность можно сопоставить',
    'с похожими в других местах: «кэширование», «валидация», «разбор аргументов».',
    'Одно-два слова, нижний регистр, два-четыре тега. Не теги реализации',
    '(«асинхронная функция»), а теги назначения.',
    '',
    'Затем три текста о файле целиком:',
    '- whyDepends: зачем файлу именно эти зависимости, что он берёт у каждой.',
    '  Не перечисляй их — список читатель видит рядом, объясни причину;',
    '- howUsed: как именно этим файлом пользуются другие части системы,',
    '  в каком порядке и ради чего к нему обращаются;',
    '- whatPresupposed: что нужно понимать до этого файла и почему без этого',
    '  он не читается. Объясни предпосылку, а не назови её.',
    '',
    'Отвечай по-русски, по существу, без «в данном модуле рассматривается».',
    'Имена сущностей копируй дословно: по ним ответ сверяется с кодом.',
  ].join('\n'),
  shape: S.object({
    nodes: S.array(
      S.object({
        name: S.string('имя сущности дословно как во входных данных'),
        detail: S.string(
          [
            '- что она делает и почему устроена именно так;',
            '- в каких частях системы задействована и как именно ею пользуются;',
            '- детали реализации: поля объекта, аргументы и результат функции;',
            '- связанные узлы и их назначение; для типов и интерфейсов — описание членов;',
            '- ограничения и риски: что сломается, если её поведение изменить.',
            '- правила и ограничения: что нельзя делать с этой сущностью, а что обязательно;',
            '- что сломается, если её поведение изменить.',
          ].join('\n'),
        ),
        tags: S.array(S.string('метка назначения, одно-два слова в нижнем регистре')),
      }),
    ),
    whyDepends: S.string('зачем файлу его зависимости'),
    howUsed: S.string('как файлом пользуются другие части системы'),
    whatPresupposed: S.string('что нужно понимать до этого файла и почему'),
  }),
  describe: (input) => input.relPaths.join(', '),
  buildPrompt(input) {
    const parts: string[] = [
      `ФАЙЛ: ${input.relPaths.join(', ')}`,
      `Назначение: ${input.purpose}`,
      '',
      'СУЩНОСТИ И ГДЕ ОНИ ВСТРЕЧАЮТСЯ:',
      '',
    ];

    for (const node of input.nodes) {
      parts.push(`### ${node.name} (${node.kind})`);
      parts.push(`\nНасколько самодостаточно описание: ${node.selfDescriptveness?.toFixed(2)}\n`);
      parts.push(node.description);
      parts.push(`Объявление: ${node.declaration}`);

      if (node.usages.length === 0) {
        parts.push('Мест использования не найдено.');
      } else {
        parts.push('Встречается:');
        for (const usage of node.usages) {
          parts.push(`- ${usage.relPath}:${usage.line} — ${usage.text.trim()}`);
        }
      }

      if (node.dependencies.length > 0) {
        parts.push('ЗАВИСИТ ОТ СУЩНОСТЕЙ:');

        for (const relation of node.dependencies) {
          parts.push(`Имя сущности: ${relation.name}\n`);
          parts.push(
            `Сслыка на сущность: (${relation.relPath}:${relation.fromLine}-${relation.toLine})`,
          );
          parts.push(
            `\nНасколько самодостаточно описание: ${relation.selfDescriptveness?.toFixed(2)}\n`,
          );
          parts.push(relation.description || '');
          parts.push(`Объявление/сигнатура: ${relation.declaration}\n`);

          parts.push('Примеры использования:');

          for (const usage of relation.usages) {
            parts.push(`- ${usage.relPath}:${usage.line} — ${usage.text.trim()}`);
          }
        }
      }

      if (node.dependents.length > 0) {
        parts.push('ОТ ЭТОЙ СУЩНОСТИ ЗАВИСЯТ:');

        for (const relation of node.dependents) {
          parts.push(`Имя сущности: ${relation.name}\n`);
          parts.push(
            `Сслыка на сущность: (${relation.relPath}:${relation.fromLine}-${relation.toLine})`,
          );
          parts.push(
            `\nНасколько самодостаточно описание: ${relation.selfDescriptveness?.toFixed(2)}\n`,
          );
          parts.push(relation.description || '');
          parts.push(`Объявление/сигнатура: ${relation.declaration}\n`);

          parts.push('Примеры использования:');

          for (const usage of relation.usages) {
            parts.push(`- ${usage.relPath}:${usage.line} — ${usage.text.trim()}`);
          }
        }
      }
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

    if (input.presupposes.length > 0) {
      parts.push(`ПРЕДПОЛАГАЕТ ПОНИМАНИЕ: ${input.presupposes.join(', ')}`);
    }
    if (input.placement) parts.push(`МЕСТО В ПОРЯДКЕ ИЗУЧЕНИЯ: ${input.placement}`);

    return parts.join('\n');
  },
};
