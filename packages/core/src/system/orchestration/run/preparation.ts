import type { Claim, FileRepresentation, SynthesisNode } from '../../../types';
import type { Declaration } from '../../being/symbolIndex';
import { info, phase } from '../../io/logger';
import type { RunContext } from './context';
import { pathsOfComponent, type ProjectStructure } from './structure';

/**
 * Карточки быстрого прогона содержат только инвентарь и найденные объявления.
 * Они сохраняют формат публикации, но не притворяются отчётами Инженера:
 * назначение и поведение предстоит выяснить при полном анализе.
 */
export function prepareRepresentations(
  run: RunContext,
  structure: ProjectStructure,
): Map<string, FileRepresentation> {
  phase(3, 'Быстрая подготовка: инвентарь и объявления');
  const byPath = new Map<string, Array<Declaration & { name: string }>>();
  for (const [name, declarations] of structure.index.declarations) {
    for (const declaration of declarations) {
      let group = byPath.get(declaration.relPath);
      if (!group) byPath.set(declaration.relPath, (group = []));
      group.push({ ...declaration, name });
    }
  }
  const representations = new Map<string, FileRepresentation>();
  for (const component of structure.topology.components) {
    const relPaths = pathsOfComponent(component, structure.fileById).filter((path) => {
      const file = structure.fileByPath.get(path);
      return file !== undefined && !file.isBinary && run.store.load(file) !== null;
    });
    if (relPaths.length === 0) continue;

    const entities: string[] = [];
    const claims: Claim[] = [];
    for (const relPath of relPaths) {
      for (const declaration of byPath.get(relPath) ?? []) {
        const { name, line } = declaration;
        entities.push(name);
        // Тот же Критик и те же квоты, что в полном прогоне. Подтверждённая
        // строка объявления не даёт права делать вывод о поведении функции.
        if (claims.length < run.config.maxClaimsPerComponent) {
          claims.push({
            statement: `В ${relPath} объявлено имя ${name}.`,
            confidence: 0.8,
            evidence: [
              {
                relPath,
                fromLine: line,
                toLine: line,
              },
            ],
          });
        }
      }
    }
    representations.set(component.id, {
      componentId: component.id,
      relPaths,
      title: relPaths.join(', '),
      purpose: 'Файл включён в инвентарь проекта. Назначение и поведение требуют полного анализа.',
      responsibilities: [],
      entities: [...new Set(entities)],
      claims,
      confidence: 0,
      openQuestions: [
        {
          question: 'Каково назначение этой части и как она работает с остальным проектом?',
          candidates: relPaths,
        },
      ],
    });
  }
  if (representations.size === 0) {
    throw new Error('Ни один текстовый файл не прочитан: быстрая подготовка невозможна.');
  }
  info(`подготовлено ${representations.size} компонент без полного анализа`);
  run.artifacts.write('03-preparation', [...representations.values()]);
  return representations;
}

/** Факты инвентаризации для Архитектора, без вызова Аналитика-Синтетика. */
export function preparationSummary(
  representations: Map<string, FileRepresentation>,
): SynthesisNode[] {
  return [
    {
      id: 'preparation',
      groupName: 'Инвентарь проекта',
      level: 0,
      title: 'Предварительная подготовка',
      summary:
        'Проведена инвентаризация и построен граф импортов. Семантический анализ файлов ещё не выполнялся.',
      keyPoints: [],
      constraints: ['Не подтверждать гипотезы о поведении по одним именам файлов и импортов.'],
      coveredPaths: [...representations.values()].flatMap((item) => item.relPaths),
    },
  ];
}
