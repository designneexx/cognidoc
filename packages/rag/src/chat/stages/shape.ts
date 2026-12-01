import type { RagConfig } from '../../config';
import { contextCharsOf } from '../../config';
import type { CorpusPage } from '../../corpus/types';
import type { ChatState } from '../state';
import { materialChars } from '../state';

/**
 * Форма ответа: один поток или разделы.
 *
 * Решение детерминированное, а не «пусть модель выберет». Причина в том, что
 * у выбора есть цена, известная заранее: один вызов быстрее и дешевле, но
 * упирается в предел ответа модели и в контекстное окно. Там, где предела
 * заведомо не хватит, выбор уже сделан физикой, и спрашивать модель значит
 * получать то же самое, но с опозданием и ценой.
 *
 * Разделы подключаются сами — читатель режим не переключает. Это и есть
 * обещанное «углублённый считается дополнением к быстрому», а не отдельным
 * экраном.
 */

export type Shape = { kind: 'single'; why: string } | { kind: 'sections'; why: string };

/** Сколько знаков материала помещается в один вызов без риска обрезки. */
function singleCallChars(config: RagConfig): number {
  // Через `contextCharsOf`, а не напрямую: настроенный бюджет может быть
  // больше окна модели, и тогда решение о форме опиралось бы на невозможное.
  return Math.floor(contextCharsOf(config) * 0.6);
}

export function shapeOf(state: ChatState, pages: CorpusPage[], config: RagConfig): Shape {
  const chars = materialChars(pages);
  const limit = singleCallChars(config);

  if (chars > limit) {
    return {
      kind: 'sections',
      why: `материала ${chars} знаков — больше одного вызова (${limit})`,
    };
  }

  if (state.normalised) {
    return { kind: 'sections', why: 'вопрос был длиннее окна, ответ нужен по частям' };
  }

  if (state.plan?.expectsLong && pages.length >= config.sectionsMinPages) {
    return { kind: 'sections', why: 'вопрос требует развёрнутого ответа по нескольким частям' };
  }

  return { kind: 'single', why: 'материал укладывается в один ответ' };
}
