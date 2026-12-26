import type { RagConfig } from '../../config';
import type { CorpusSource } from '../../corpus/load';
import type { ChatMessage } from '../../llm';
import { contextMessages } from './budget';

/**
 * Запрос на недостающий код, заявленный разделом.
 *
 * Раздел видит только свой набор единиц и честно сообщает, чего ему не хватило.
 * Раньше это было тупиком: ответ останавливался на «тело метода отсутствует».
 * Теперь заявка разбирается кодом: адрес проверяется по корпусу и файлу, строки
 * обрезаются по фактической длине, а участок читается с диска. Модель не может
 * подсунуть несуществующий файл — он отбрасывается до чтения.
 */

export type CodeGap = { path: string; fromLine: number; toLine: number };

/** Служебный блок: за ним — адреса, которые раздел просит дочитать. */
export const GAP_OPEN = '<<НЕ ХВАТАЕТ>>';
export const GAP_CLOSE = '<</НЕ ХВАТАЕТ>>';

/** Потолок доп. чтения: заявка — добавка к разделу, а не второй материал. */
const MAX_GAP_CHARS = 24_000;

const RANGE = /^(.*?):(\d+)(?:-(\d+))?$/;

function parseLine(line: string): CodeGap | undefined {
  // Слева раздел может назвать узел: `Bench.run src/bench.ts:10-20`. Путь
  // пробелов не содержит, поэтому адрес — последнее слово строки. Без этого
  // уточнение модели превращало бы заявку в нечитаемую и терялось целиком.
  const parts = line.trim().split(' ').filter(Boolean);
  const match = RANGE.exec(parts[parts.length - 1] ?? '');
  if (!match) return undefined;

  const from = Number(match[2]);

  return {
    path: (match[1] ?? '').trim(),
    fromLine: from,
    toLine: match[3] ? Number(match[3]) : from,
  };
}

/**
 * Отделяет служебный блок от текста раздела.
 *
 * Незакрытый блок считается частью заявки: текст после него не показывается,
 * иначе читатель увидел бы служебные адреса. Если маркера нет вовсе, текст
 * возвращается как есть.
 */
export function splitGaps(text: string): { body: string; gaps: CodeGap[] } {
  const open = text.indexOf(GAP_OPEN);
  if (open < 0) return { body: text.trim(), gaps: [] };

  const close = text.indexOf(GAP_CLOSE, open + GAP_OPEN.length);
  const block =
    close < 0 ? text.slice(open + GAP_OPEN.length) : text.slice(open + GAP_OPEN.length, close);
  const body = text.slice(0, open).trim();

  const gaps = block
    .split('\n')
    .flatMap((line) => {
      const gap = parseLine(line);

      return gap ? [gap] : [];
    })
    .slice(0, 6);

  return { body, gaps };
}

/**
 * Сколько накопленного текста можно показывать.
 *
 * Поток отдаётся по мере написания, а служебный блок — не для читателя.
 * Поэтому придерживается только тот хвост, который совпадает с началом
 * маркера. Держать фиксированный запас нельзя: ответ короче маркера не
 * показал бы ничего, и живой поток превратился бы в пустой экран.
 */
export function visibleLength(accumulated: string): number {
  const at = accumulated.indexOf(GAP_OPEN);
  if (at >= 0) return at;

  const limit = Math.min(accumulated.length, GAP_OPEN.length - 1);

  for (let size = limit; size > 0; size--) {
    const tail = accumulated.slice(accumulated.length - size);
    if (GAP_OPEN.startsWith(tail)) return accumulated.length - size;
  }

  return accumulated.length;
}

/** Дополнение к запросу: прочитанное по заявке и черновик для переписывания. */
export function withSupplement(
  messages: ChatMessage[],
  supplement: string,
  draft: string,
  options?: { config: RagConfig; question: string; model?: string },
): ChatMessage[] {
  if (!supplement && !draft) return messages;

  const last = messages[messages.length - 1];
  if (!last) return messages;

  if (options)
    return contextMessages({
      system: messages
        .filter((message) => message.role === 'system')
        .map((message) => message.content)
        .join('\n'),
      question: `ВОПРОС: ${options.question}`,
      config: options.config,
      model: options.model ?? options.config.answerModel,
      history: messages.slice(1, -1),
      blocks: [
        {
          heading: 'ПРЕЖНИЙ МАТЕРИАЛ (сокращение не означает отсутствие кода):',
          text: last.content,
        },
        { heading: 'ДОПОЛНИТЕЛЬНО ПРОЧИТАНО:', text: supplement },
        { heading: 'ЧЕРНОВИК ОТВЕТА (перепиши целиком, дополнив недостающее):', text: draft },
      ],
    });

  const extra = [
    supplement,
    draft ? `ЧЕРНОВИК ОТВЕТА (перепиши целиком, дополнив недостающее):\n${draft}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  return [...messages.slice(0, -1), { role: last.role, content: `${last.content}\n\n${extra}` }];
}

/** Потолок прозаических заявок: раздел называет один-два файла, остальное — шум. */
const MAX_PROSE_GAPS = 3;

/**
 * Слова, которыми раздел сообщает о нехватке.
 *
 * После них названный в тексте путь — не упоминание, а адрес: раздел прямо
 * говорит, что этого файла ему не показали.
 */
const MISSING = [
  'не приведён',
  'не приведен',
  'не показан',
  'недоступ',
  'нет тела',
  'не хватает',
  'обрезан',
  'недостаточно сведений',
  'недостаточно данных',
  'недостаточно информации',
];

/**
 * Заявка, написанная прозой.
 *
 * Раздел, которому не хватило файла, часто не ставит блок, а пишет «тело
 * не приведено» и называет путь рядом. Путь уже есть в тексте, поэтому
 * читать его можно без согласия модели: иначе честная фраза оставалась
 * тупиком, хотя код лежал на диске.
 */
function proseGaps(params: {
  body: string;
  known: Iterable<string>;
  present: Set<string>;
}): CodeGap[] {
  // Нехватка одного файла не превращает ссылки из остальных абзацев в заявки.
  const incomplete = params.body
    .replaceAll('\r', '')
    .split(/\n\s*\n/)
    .filter((paragraph) => MISSING.some((marker) => paragraph.toLowerCase().includes(marker)));
  if (!incomplete.length) return [];

  return [...params.known]
    .filter(
      (path) =>
        !params.present.has(path) && incomplete.some((paragraph) => paragraph.includes(path)),
    )
    .slice(0, MAX_PROSE_GAPS)
    .map((path) => ({ path, fromLine: 1, toLine: Number.MAX_SAFE_INTEGER }));
}

/**
 * Что дочитать по ответу раздела: блок и названные прозой пути.
 *
 * Путь, для которого уже указан точный диапазон, не дублируется: блок точнее
 * прозы, и повторное чтение всего файла только вытеснило бы остальной материал.
 */
export function missingGaps(params: {
  body: string;
  explicit: CodeGap[];
  source: CorpusSource;
  present: Iterable<string>;
}): CodeGap[] {
  const known = params.source.pages.map((page) => page.path);
  const named = new Set(params.explicit.map((gap) => gap.path));
  const prose = proseGaps({ body: params.body, known, present: new Set(params.present) }).filter(
    (gap) => !named.has(gap.path),
  );

  return [...params.explicit, ...prose];
}

/** Дополнительный материал по заявке: только существующие пути и строки в пределах файла. */
export function resolveGaps(params: { gaps: CodeGap[]; source: CorpusSource; limit?: number }): {
  text: string;
  paths: string[];
} {
  const known = new Set(params.source.pages.map((page) => page.path));
  const parts: string[] = [];
  const paths = new Set<string>();
  let left = params.limit ?? MAX_GAP_CHARS;

  for (const gap of params.gaps) {
    if (left <= 0) break;
    if (!known.has(gap.path)) continue;

    const lines = params.source.lines(gap.path);
    const from = Math.max(1, Math.min(gap.fromLine, lines.length));
    const to = Math.max(from, Math.min(gap.toLine, lines.length));
    const slice = lines.slice(from - 1, to).join('\n');
    if (slice.trim().length === 0) continue;

    const capped = slice.length > left ? `${slice.slice(0, left)}\n…[участок обрезан]` : slice;
    left -= capped.length;
    paths.add(gap.path);
    parts.push(`### \`${gap.path}:${from}-${to}\`\n\n\`\`\`\n${capped}\n\`\`\``);
  }

  if (parts.length === 0) return { text: '', paths: [] };

  return {
    text: `ДОПОЛНИТЕЛЬНО ПРОЧИТАНО ПО ЗАПРОСУ РАЗДЕЛА:\n\n${parts.join('\n\n')}`,
    paths: [...paths],
  };
}
