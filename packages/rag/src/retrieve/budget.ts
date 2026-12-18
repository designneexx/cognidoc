/**
 * Бюджет контекста.
 *
 * Считаем в символах, а не в токенах: точный счёт токенов требует токенизатора
 * конкретной модели, а ошибка в нём не меняет решения — обрезка всё равно
 * нужна с запасом. Запас берётся грубо намеренно: промах в 20% на границе
 * окна ломает ответ целиком, а промах внутрь — только сокращает материал.
 */

/** Сколько символов приходится на токен: русский текст плотнее английского. */
export const CHARS_PER_TOKEN = 3.2;

export const TRUNCATED = '\n…[обрезано]';

export function truncate(text: string, limit: number): string {
  if (limit <= 0) return '';
  if (text.length <= limit) return text;
  if (limit <= TRUNCATED.length) return TRUNCATED.slice(0, limit);

  return text.slice(0, limit - TRUNCATED.length) + TRUNCATED;
}

/**
 * Делит бюджет по потребности, а не поровну.
 *
 * Равные доли годятся, когда единицы одного размера. Здесь они разного:
 * манифест весит три килобайта, исходник CLI — шесть, описание модуля — до
 * пятнадцати. Поровну значит отрезать маленькой единице половину её же
 * короткого текста и всё равно не дать крупной нужного.
 *
 * Мелкая единица получает весь текст, если он помещается в её равную долю.
 * Сэкономленное место делится между оставшимися. Нельзя оплачивать мелкие
 * единицы из всего остатка: тогда крупным не достанется ничего.
 * Порядок результата совпадает с порядком входа.
 */
export function allocateByNeed(needs: number[], budget: number): number[] {
  const total = Math.max(0, Math.floor(budget));
  const limits = new Array<number>(needs.length).fill(0);
  const order = needs
    .map((need, index) => ({ need, index }))
    .sort((left, right) => left.need - right.need);

  let left = total;
  order.forEach((item, position) => {
    const share = Math.floor(left / (order.length - position));
    const limit = Math.max(0, Math.min(item.need, share));
    limits[item.index] = limit;
    left -= limit;
  });

  return limits;
}
