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

/**
 * Предел «сырого» размера одной единицы в контексте.
 *
 * Потолок на страницу обязателен: без него одна крупная страница занимает весь
 * контекст, остальные выбранные не попадают в него вовсе, а читатель видит
 * уверенный ответ по одному источнику и не знает, что остальные отброшены.
 */
export const MAX_UNIT_CHARS = 24_000;

export const TRUNCATED = '\n…[обрезано]';

export function truncate(text: string, limit: number): string {
  if (limit <= 0) return '';
  if (text.length <= limit) return text;
  if (limit <= TRUNCATED.length) return TRUNCATED.slice(0, limit);

  return text.slice(0, limit - TRUNCATED.length) + TRUNCATED;
}

export type Budgeted = { path: string; text: string; truncated: boolean };

/**
 * Раскладывает единицы по бюджету, деля остаток между оставшимися.
 *
 * Деление на равные доли, а не «сколько влезло»: при порядке по релевантности
 * первая единица съела бы всё, и отбор из десяти превратился бы в отбор одной.
 */
export function fitToBudget(
  units: { path: string; text: string }[],
  budget: number,
  perUnitCap = MAX_UNIT_CHARS,
): Budgeted[] {
  const result: Budgeted[] = [];
  let left = Math.max(0, Math.floor(budget));

  units.forEach((unit, index) => {
    const share = Math.floor(left / (units.length - index));
    const limit = Math.min(share, perUnitCap);
    if (limit <= 0) return;

    const text = truncate(unit.text, limit);
    result.push({ path: unit.path, text, truncated: text.length < unit.text.length });
    left -= text.length;
  });

  return result;
}

/**
 * Делит бюджет по потребности, а не поровну.
 *
 * Равные доли годятся, когда единицы одного размера. Здесь они разного:
 * манифест весит три килобайта, исходник CLI — шесть, описание модуля — до
 * пятнадцати. Поровну значит отрезать маленькой единице половину её же
 * короткого текста и всё равно не дать крупной нужного.
 *
 * Поэтому сначала целиком оплачиваются те, кому хватает немного, — от мелких
 * к крупным. Остаток делится между теми, кому не хватило, поровну, но не
 * больше их собственной потребности. Порядок результата совпадает с порядком
 * входа: он задан релевантностью, и менять его распределением бюджета нельзя.
 */
export function allocateByNeed(needs: number[], budget: number): number[] {
  const total = Math.max(0, Math.floor(budget));
  const limits = new Array<number>(needs.length).fill(0);
  const order = needs
    .map((need, index) => ({ need, index }))
    .sort((left, right) => left.need - right.need);

  let left = total;
  const squeezed: number[] = [];

  for (const item of order) {
    if (item.need <= left) {
      limits[item.index] = item.need;
      left -= item.need;
      continue;
    }

    squeezed.push(item.index);
  }

  if (squeezed.length === 0) return limits;

  const share = Math.floor(left / squeezed.length);

  for (const index of squeezed) {
    limits[index] = Math.max(0, Math.min(needs[index] ?? 0, share));
  }

  return limits;
}
