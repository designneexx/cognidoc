import { AuthorRole } from '../config';
import { S } from '../system/io/json';
import type { Classification, Group } from '../types';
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

/**
 * Разрывает циклы в ссылках на родителя.
 *
 * Модель может назвать A родителем B, а B — родителем A. Для неё это
 * описка, для навигации — бесконечный спуск. Узел, чья цепочка родителей
 * возвращается к нему самому, становится корневым: потерять вложенность
 * не страшно, зациклить обход — страшно.
 */
function dropCycles(groups: Group[]): Group[] {
  const parentOf = new Map(groups.map((group) => [group.name, group.parent]));

  const reachesItself = (name: string): boolean => {
    const seen = new Set<string>([name]);
    let current = parentOf.get(name);

    while (current) {
      if (seen.has(current)) return true;
      seen.add(current);
      current = parentOf.get(current);
    }

    return false;
  };

  return groups.map((group) =>
    group.parent && reachesItself(group.name) ? { ...group, parent: undefined } : group,
  );
}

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
    '- группы можно вкладывать: укажи в parent имя более общей группы из этого же',
    '  ответа. Два-три уровня достаточно, глубже не надо. У верхнеуровневых',
    '  групп parent не указывай;',
    '- один componentId может входить в несколько групп, если он действительно',
    '  служит нескольким назначениям. Не дроби ради этого, но и не замалчивай:',
    '  принадлежность одному месту — утверждение, а не умолчание;',
    '- componentId копируй дословно из входных данных.',
    '',
    'Главное правило: относи к группе только то, что к ней действительно',
    'принадлежит. Элемент, которому не нашлось места, просто не упоминай —',
    'система сама соберёт такие в «Прочее». Отнести элемент к группе значит',
    'утверждать о нём нечто; впихнуть его туда, потому что надо же куда-то —',
    'значит соврать, и именно так в «Роли авторов» попадают тесты и .gitignore.',
    '',
    'Слишком мелкие группы бесполезны: группа из одного элемента оправдана,',
    'только если он действительно ни на что не похож.',
  ].join('\n'),
  shape: S.object({
    groups: S.array(
      S.object({
        name: S.string('обобщающее имя группы'),
        rationale: S.string('признак, по которому элементы объединены'),
        parent: S.string('имя более общей группы из этого же ответа, или пустая строка'),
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

    // Несуществующие идентификаторы отбрасываются, повторы внутри одной группы
    // схлопываются, но принадлежность нескольким группам сохраняется: это
    // содержательное утверждение модели, а не её ошибка.
    const groups = value.groups
      .map((group) => ({
        ...group,
        componentIds: [...new Set(group.componentIds)].filter((id) => {
          if (!known.has(id)) return false;
          assigned.add(id);
          return true;
        }),
      }))
      .filter((group) => group.componentIds.length > 0);

    const names = new Set(groups.map((group) => group.name));

    // Родитель должен существовать и не быть самим собой, иначе дерево
    // навигации замкнётся или повиснет на несуществующем узле.
    const linked = groups.map((group) => ({
      ...group,
      parent:
        group.parent && group.parent !== group.name && names.has(group.parent)
          ? group.parent
          : undefined,
    }));

    const orphans = [...known].filter((id) => !assigned.has(id));
    if (orphans.length > 0) {
      linked.push({
        name: 'Прочее',
        rationale: 'Элементы, которых классификатор не отнёс ни к одной группе',
        parent: undefined,
        componentIds: orphans,
      });
    }

    return { groups: dropCycles(linked) };
  },
};
