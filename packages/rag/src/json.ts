import { jsonrepair } from 'jsonrepair';

/**
 * Достать JSON из ответа модели.
 *
 * Модель регулярно оборачивает объект в прозу или ограждение markdown, даже
 * когда её просят этого не делать. Отдельный модуль, потому что правил
 * извлечения должно быть ровно одно: два разных парсера на пакет расходятся
 * на первом же краевом случае (незакрытая скобка, апостроф внутри строки).
 *
 * Разбор в две ступени: сначала обычный, и только при его отказе тот же
 * извлечённый фрагмент идёт в починку. Валидный ответ починку не проходит —
 * она нормализует текст, который и так верен.
 */

function isJsonError(error: unknown): boolean {
  return error instanceof SyntaxError;
}

export function extractJson(raw: string): unknown {
  const withoutFences = raw.replace(/```[a-zA-Z]*\n?/g, '').replace(/```/g, '');
  const start = withoutFences.indexOf('{');
  const end = withoutFences.lastIndexOf('}');

  if (start === -1 || end < start) throw new Error('модель вернула ответ без JSON');

  const fragment = withoutFences.slice(start, end + 1);

  try {
    return JSON.parse(fragment);
  } catch (error) {
    // Не JSON-ошибка — это не поломка текста: чинить нечего, отказ прежний.
    if (!isJsonError(error)) throw error;
  }

  const repaired = repairOrUndefined(fragment);

  if (repaired === undefined) throw new Error('модель вернула повреждённый JSON');

  try {
    return JSON.parse(repaired);
  } catch {
    throw new Error('модель вернула повреждённый JSON');
  }
}

/** Починка пунктуации без додумывания содержания: отказ — это `undefined`. */
export function repairOrUndefined(text: string): string | undefined {
  try {
    return jsonrepair(text);
  } catch {
    return undefined;
  }
}
