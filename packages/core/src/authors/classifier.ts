import { AuthorRole } from '../config';
import { S } from '../system/io/json';
import type { Classification } from '../types';
import type { AuthorSpec } from './types';

/**
 * Аналитик-классификатор.
 *
 * Берёт множество разобранных элементов и режет его на группы: дуб, берёза,
 * сосна — деревья. Без этого шага следующий за ним синтез объединял бы
 * случайное со случайным: попарное слияние осмысленно только внутри одной
 * категории.
 *
 * Он же решает проблему коллапса зависимостей. Когда от одного элемента
 * зависят три десятка других, перечислять связи поштучно бессмысленно —
 * нужно имя для всего множества сразу.
 */

export type ClassifierItem = {
  componentId: string;
  relPaths: string[];
  purpose: string;
  kind: string;
  primacy: number;
};

export type ClassifierInput = {
  items: ClassifierItem[];
  /** Подсказка о нужном числе групп: слишком мелкое дробление ломает синтез. */
  targetGroups: number;
};

export const classifierSpec: AuthorSpec<ClassifierInput, Classification> = {
  role: AuthorRole.Classifier,
  promptVersion: 'classifier.v1',
  system: [
    'Ты аналитик-классификатор. Тебе дано множество элементов проекта.',
    'Раздели его на группы по общему признаку и дай каждой группе обобщающее имя.',
    '',
    'Правила:',
    '- группируй по роли в системе, а не по расположению в каталогах. Каталог —',
    '  это чужое решение, иногда случайное; роль — то, что ты обязан увидеть сам;',
    '- имя группы должно быть обобщением, а не перечислением. «Работа с файловой',
    '  системой» — имя. «scanner и fileStore» — не имя;',
    '- в rationale скажи, какой признак объединяет группу;',
    '- каждый componentId попадает ровно в одну группу. Ни один не потеряй',
    '  и ни один не продублируй;',
    '- componentId копируй дословно из входных данных.',
    '',
    'Слишком мелкие группы бесполезны: группа из одного элемента оправдана,',
    'только если он действительно ни на что не похож.',
  ].join('\n'),
  shape: S.object({
    groups: S.array(
      S.object({
        name: S.string('обобщающее имя группы'),
        rationale: S.string('признак, по которому элементы объединены'),
        componentIds: S.array(S.string('componentId из входных данных')),
      }),
    ),
  }),
  buildPrompt(input) {
    const parts: string[] = [
      `Элементов: ${input.items.length}. Ориентировочное число групп: ${input.targetGroups}.`,
      '',
      'ЭЛЕМЕНТЫ:',
      '',
    ];

    for (const item of input.items) {
      parts.push(
        `${item.componentId} | ${item.relPaths.join(', ')} | ${item.kind} | ` +
          `первичность ${item.primacy.toFixed(2)}`,
      );
      parts.push(`  ${item.purpose}`);
    }

    return parts.join('\n');
  },
  finalize(raw, input) {
    const value = raw as Classification;
    const known = new Set(input.items.map((item) => item.componentId));
    const assigned = new Set<string>();

    // Модель почти наверняка что-нибудь потеряет или продублирует.
    // Это ровно та работа, которую должен делать код, а не промпт.
    const groups = value.groups
      .map((group) => ({
        ...group,
        componentIds: group.componentIds.filter((id) => {
          if (!known.has(id) || assigned.has(id)) return false;
          assigned.add(id);
          return true;
        }),
      }))
      .filter((group) => group.componentIds.length > 0);

    const orphans = [...known].filter((id) => !assigned.has(id));
    if (orphans.length > 0) {
      groups.push({
        name: 'Прочее',
        rationale: 'Элементы, которых классификатор не отнёс ни к одной группе',
        componentIds: orphans,
      });
    }

    return { groups };
  },
};
