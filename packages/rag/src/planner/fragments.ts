/**
 * Нарезка крупного исходника на фрагменты.
 *
 * Причина существования — одно правило: модели нельзя показать часть файла
 * и забыть об этом. Прежде крупный файл обрезался по границе бюджета, помечался
 * «…[обрезано]», и этого было достаточно, чтобы модель перестала трогать файл
 * вовсе либо написала правку по его началу. Человек получал план, который
 * выглядел полным и был применим не туда.
 *
 * Резать надо по строкам, а не по знакам: шов посреди функции делает обрывок
 * похожим на целую функцию, и модель правит его как самодостаточный.
 * Перекрытие между фрагментами нужно затем же: правка на шве видна из обоих
 * соседей, и ни один не оказывается слепым.
 */

export type Fragment = {
  /** Индекс с нуля. В запросе модели номер части начинается с единицы. */
  index: number;
  /** Первая и последняя строка включительно, 1-based: совпадает с редактором. */
  fromLine: number;
  toLine: number;
  text: string;
  /** Часть не первая: в начале перекрытие с предыдущей. */
  overlapsBefore: boolean;
  /** Часть не последняя: в конце перекрытие со следующей. */
  overlapsAfter: boolean;
};

type Line = { text: string; start: number };

function linesOf(source: string): Line[] {
  const lines: Line[] = [];
  let start = 0;

  for (const text of source.split('\n')) {
    lines.push({ text, start });
    start += text.length + 1;
  }

  return lines;
}

/**
 * Раскладывает текст на части не длиннее `limit` знаков.
 *
 * Одна строка, которая сама длиннее лимита (минифицированный файл, длинная
 * константа), режется принудительно: иначе она заняла бы фрагмент целиком и
 * нарушила бы обещание о размере. Это единственное место, где шов приходится
 * на середину строки; номер строки остаётся прежним на всех её участках.
 */
export function splitSource(source: string, limit: number, overlapLines: number): Fragment[] {
  const lines = linesOf(source);
  // Двух кодовых единиц достаточно, чтобы не разрезать суррогатную пару.
  const cap = Math.max(2, Math.floor(limit));
  const overlap = Math.max(0, Math.min(overlapLines, 50));

  const fragments: Fragment[] = [];
  let index = 0;

  while (index < lines.length) {
    const from = index;
    let size = 0;
    let last = index;

    while (last < lines.length && size + (lines[last]?.text.length ?? 0) + 1 <= cap) {
      size += (lines[last]?.text.length ?? 0) + 1;
      last += 1;
    }

    if (last === from) {
      // У такой строки нет соседних границ для разреза. Передаём все части,
      // включая хвост, и не делим пару UTF-16 между двумя запросами.
      const line = lines[from]!.text;
      for (let start = 0; start < line.length;) {
        let end = Math.min(start + cap, line.length);
        if (end < line.length && /[\uD800-\uDBFF]/u.test(line.charAt(end - 1))) end--;
        fragments.push({
          index: fragments.length,
          fromLine: from + 1,
          toLine: from + 1,
          text: line.slice(start, end),
          overlapsBefore: false,
          overlapsAfter: false,
        });
        start = end;
      }
      index++;
      continue;
    }

    const part = lines.slice(from, last);
    const text = part.map((line) => line.text).join('\n');

    fragments.push({
      index: fragments.length,
      fromLine: from + 1,
      toLine: last,
      text,
      overlapsBefore: from > 0,
      overlapsAfter: last < lines.length,
    });

    if (last >= lines.length) break;

    // Следующий фрагмент начинается на несколько строк раньше, чтобы шов
    // был виден с обеих сторон.
    // Не переотправляем целые фрагменты при большом числе строк перекрытия.
    index = last - Math.min(overlap, Math.floor((last - from) / 2));
  }

  return fragments;
}

/**
 * Заголовок фрагмента для модели.
 *
 * Номер части и строки — не украшение: по ним модель понимает, что видит
 * не весь файл, и пишет якорь правки по видимым строкам, а не по «началу
 * функции», которое может лежать в другой части.
 */
export function fragmentHeader(path: string, fragment: Fragment, total: number): string {
  const range = `строки ${fragment.fromLine}–${fragment.toLine}`;
  const part = total > 1 ? `, часть ${fragment.index + 1} из ${total}` : '';

  return `### ${path} (${range}${part})`;
}
