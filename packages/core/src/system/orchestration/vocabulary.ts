import { consultOrFallback, type AuthorContext } from '../../authors/types';
import { vocabularySpec, type VocabularyPart } from '../../authors/vocabulary';
import type { ArchitectSketch, Capability, FileRepresentation } from '../../types';
import { draftCapabilities, refineCapabilities, withAliases } from '../emit/capabilities';
import { info, itemDone, itemStarted, step } from '../io/logger';

/**
 * SystemModel. Словарь возможностей: черновик Архитектора и его уточнение.
 *
 * Два шага, и оба обязательны.
 *
 * Черновик даёт рамку. Без него уточняющий автор сочиняет проект заново по
 * 128 назначениям и почти неизбежно придумывает десяток возможностей, которых
 * никто не просил. С рамкой он работает как редактор: подтверждает, разбивает,
 * отбрасывает — а такое решение проверяемо.
 *
 * Уточнение даёт согласованность. Оно происходит один раз на весь проект, в
 * одном контексте, поэтому «кэш» и «кэширование» становятся одним именем.
 * Это и есть причина, по которой словарь пишется здесь, а не собирается из
 * тегов, которые каждый файл придумывал сам.
 *
 * Провал уточнения не роняет прогон: остаётся черновик, помеченный как
 * черновик. Хуже будет пустой словарь — тогда сущности некуда разложить,
 * и навигация откатывается на файлы, ради чего всё и затевалось.
 */

export type VocabularyStageInput = {
  sketch: ArchitectSketch;
  representations: Map<string, FileRepresentation>;
};

/** Отчёт Инженера в форме, которую видит уточняющий автор: без путей и лишнего. */
export function partsFrom(representations: Map<string, FileRepresentation>): VocabularyPart[] {
  return [...representations.values()]
    .map((representation) => ({
      title: representation.title || representation.relPaths.join(', '),
      purpose: representation.purpose,
      responsibilities: representation.responsibilities.slice(0, 4),
    }))
    .filter((part) => part.purpose.trim().length > 0);
}

function applyRefinement(
  draft: Capability[],
  answer: {
    confirmed: string[];
    capabilities: { name: string; rationale: string; aliases: string[] }[];
  },
): Capability[] {
  const refined = refineCapabilities(draft, answer.confirmed, answer.capabilities);
  const aliasesByName = new Map(
    answer.capabilities.map((item) => [item.name.trim().toLowerCase(), item.aliases]),
  );

  return refined.map((capability) =>
    withAliases(capability, aliasesByName.get(capability.name.trim().toLowerCase()) ?? []),
  );
}

export async function runVocabulary(
  ctx: AuthorContext,
  input: VocabularyStageInput,
): Promise<Capability[]> {
  const draft = draftCapabilities(input.sketch.capabilityDraft ?? []);
  const parts = partsFrom(input.representations);

  info(
    `черновик Архитектора: ${draft.length} направлений по структуре — ` +
      `это догадка, а не перечень; уточняю по ${parts.length} отчётам`,
  );

  itemStarted('словарь возможностей');
  const startedAt = Date.now();

  // Черновик — запасное значение. Провал уточнения оставляет нас с догадкой
  // по именам папок, и об этом честно говорит origin: другой точности у неё нет.
  const answer = await consultOrFallback(
    ctx,
    vocabularySpec,
    {
      draft,
      projectName: input.sketch.projectName,
      guess: input.sketch.guess,
      parts,
    },
    { confirmed: [], capabilities: [], dropped: [] },
  );

  itemDone('словарь возможностей', Date.now() - startedAt, `пунктов ${answer.capabilities.length}`);

  const refined = applyRefinement(draft, answer);
  const vocabulary = refined.length > 0 ? refined : draft;

  if (answer.dropped.length > 0) {
    step(
      `черновик не подтверждён в ${answer.dropped.length} пунктах: ` +
        `${answer.dropped.slice(0, 8).join(', ')}`,
    );
  }
  info(
    `возможностей: ${vocabulary.length} ` +
      `(${vocabulary.filter((item) => item.origin === 'draft').length} остались черновиком)`,
  );

  return vocabulary;
}
