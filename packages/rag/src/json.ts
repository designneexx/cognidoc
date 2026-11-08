/**
 * Достать JSON из ответа модели.
 *
 * Модель регулярно оборачивает объект в прозу или ограждение markdown, даже
 * когда её просят этого не делать. Отдельный модуль, потому что правил
 * извлечения должно быть ровно одно: два разных парсера на пакет расходятся
 * на первом же краевом случае (незакрытая скобка, апостроф внутри строки).
 */

export function extractJson(raw: string): unknown {
  const withoutFences = raw.replace(/```[a-zA-Z]*\n?/g, '').replace(/```/g, '');
  const start = withoutFences.indexOf('{');
  const end = withoutFences.lastIndexOf('}');

  if (start === -1 || end < start) throw new Error('модель вернула ответ без JSON');

  return JSON.parse(withoutFences.slice(start, end + 1));
}
