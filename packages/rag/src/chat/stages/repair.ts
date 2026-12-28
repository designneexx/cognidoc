import type { RagConfig } from '../../config';
import type { CorpusSource } from '../../corpus/load';
import type { ChatMessage } from '../../llm';
import type { CitationBlock, Citations } from '../citations';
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
const MAX_EXPLICIT_GAPS = 6;
const READ_LIMIT = 'Часть кода не поместилась в лимит дополнительного чтения.';
export const SUPPLEMENT_SHORTENED = 'Часть дочитанного кода не поместилась в окно модели.';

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
export function splitGaps(text: string): {
  body: string;
  gaps: CodeGap[];
  malformed?: true;
  overflow?: true;
} {
  const open = text.indexOf(GAP_OPEN);
  if (open < 0) return { body: text.trim(), gaps: [] };

  const close = text.indexOf(GAP_CLOSE, open + GAP_OPEN.length);
  const block =
    close < 0 ? text.slice(open + GAP_OPEN.length) : text.slice(open + GAP_OPEN.length, close);
  const body = text.slice(0, open).trim();

  const rows = block.split('\n').filter((line) => line.trim());
  const parsed = rows.flatMap((line) => {
    const gap = parseLine(line);

    return gap ? [gap] : [];
  });

  return {
    body,
    gaps: parsed.slice(0, MAX_EXPLICIT_GAPS),
    ...(!parsed.length || parsed.length !== rows.length ? { malformed: true } : {}),
    ...(parsed.length > MAX_EXPLICIT_GAPS ? { overflow: true } : {}),
  };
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
  options?: { config: RagConfig; question: string; model?: string; shown?: (text: string) => void },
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
        { heading: 'ДОПОЛНИТЕЛЬНО ПРОЧИТАНО:', text: supplement, shown: options.shown },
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
export function resolveGaps(params: {
  gaps: CodeGap[];
  source: CorpusSource;
  limit?: number;
  proofs?: CitationBlock[];
}): {
  text: string;
  paths: string[];
  unresolved: boolean;
  reasons: string[];
} {
  const known = new Map(params.source.pages.map((page) => [page.path, page]));
  const parts: string[] = [];
  const paths = new Set<string>();
  let left = params.limit ?? MAX_GAP_CHARS;
  const reasons = new Set<string>();

  for (const gap of params.gaps) {
    if (left <= 0) {
      reasons.add(READ_LIMIT);
      break;
    }
    const page = known.get(gap.path);
    if (!page) {
      reasons.add('Запрошенного файла нет в текущей выборке. Его наличие в проекте не проверено.');
      continue;
    }

    const from = gap.fromLine;
    if (
      !Number.isSafeInteger(from) ||
      !Number.isSafeInteger(gap.toLine) ||
      from < 1 ||
      gap.toLine < from
    ) {
      reasons.add('В запросе на дочитывание указан некорректный диапазон строк.');
      continue;
    }
    const status = page.rawState;
    if (status === 'missing' || status === 'unreadable') {
      reasons.add(
        status === 'missing'
          ? 'Файл из документации не найден по корню проекта.'
          : 'Файл из документации не удалось прочитать.',
      );
      continue;
    }
    const lines = params.source.lines(gap.path);
    if (!lines.length || (lines.length === 1 && !lines[0])) {
      reasons.add(
        status === 'empty'
          ? 'Файл не содержит текста.'
          : 'Для запрошенного файла нет доступного текста.',
      );
      continue;
    }
    // У исходника с пометкой capped последняя строка — служебный маркер,
    // предпоследняя может быть оборвана в середине. Их нельзя цитировать как код.
    const available = status === 'capped' ? Math.max(0, lines.length - 2) : lines.length;
    const to = Math.min(gap.toLine, available);
    if (gap.toLine > available) {
      if (status === 'capped')
        reasons.add('Запрошенные строки выходят за пределы сохранённого фрагмента файла.');
      else if (from > available || gap.toLine !== Number.MAX_SAFE_INTEGER)
        reasons.add('Запрошенный диапазон выходит за пределы доступного текста файла.');
    }
    if (from > available) continue;
    const slice = lines.slice(from - 1, to).join('\n');
    if (slice.trim().length === 0) {
      reasons.add('В запрошенных строках нет текста.');
      continue;
    }

    const capped = slice.length > left ? `${slice.slice(0, left)}\n…[участок обрезан]` : slice;
    if (capped !== slice) reasons.add(READ_LIMIT);
    left -= capped.length;
    paths.add(gap.path);
    const rendered = `### \`${gap.path}:${from}-${to}\`\n\n\`\`\`\n${capped}\n\`\`\``;
    parts.push(rendered);
    params.proofs?.push({
      path: gap.path,
      rendered,
      raw: capped === slice ? slice : capped.split('\n').slice(0, -2).join('\n'),
      first: from,
    });
  }

  return {
    text: parts.length
      ? `ДОПОЛНИТЕЛЬНО ПРОЧИТАНО ПО ЗАПРОСУ РАЗДЕЛА:\n\n${parts.join('\n\n')}`
      : '',
    paths: [...paths],
    unresolved: reasons.size > 0,
    reasons: [...reasons],
  };
}

/** Проверяем и последний черновик. Без следующей попытки новые строки уже не попадут в ответ. */
export function nextRepair(params: {
  text: string;
  source: CorpusSource;
  present: Iterable<string>;
  proofs: CitationBlock[];
  canRead: boolean;
  reasons: Set<string>;
  citations: Citations;
}) {
  const { body, gaps, malformed, overflow } = splitGaps(params.text);
  const { source, present, proofs, reasons } = params;
  if (malformed) reasons.add('Не удалось разобрать адрес файла и строки в запросе на дочитывание.');
  if (overflow)
    reasons.add(`За один раз можно запросить до ${MAX_EXPLICIT_GAPS} диапазонов строк.`);
  const requests = missingGaps({ body, explicit: gaps, source, present });
  const seen = new Set<string>();
  const wanted = requests.filter((gap) => {
    const key = JSON.stringify([gap.path, gap.fromLine, gap.toLine]);
    if (seen.has(key)) return false;
    seen.add(key);
    return !proofs.some(
      ({ path, first, raw }) =>
        path === gap.path &&
        first !== undefined &&
        raw &&
        first <= gap.fromLine &&
        gap.toLine >= gap.fromLine &&
        first + raw.split('\n').length - 1 >= gap.toLine,
    );
  });
  if (!wanted.length && requests.length)
    reasons.add('Модель повторно запросила уже прочитанные строки. Повтор остановлен.');
  else if (!params.canRead && wanted.length)
    reasons.add('Лимит дочитываний исчерпан. В последнем черновике остался запрос на код.');
  const resolved =
    params.canRead && wanted.length ? resolveGaps({ gaps: wanted, source, proofs }) : undefined;
  for (const reason of resolved?.reasons ?? []) reasons.add(reason);
  if (wanted.length && (!params.canRead || resolved?.unresolved)) {
    const known = new Set([
      ...source.pages.map((p) => p.path),
      ...(source.review?.candidates ?? []),
    ]);
    for (const gap of wanted) {
      if (!known.has(gap.path)) continue;
      const proof = proofs.find((p) => p.path === gap.path && p.first === gap.fromLine);
      if (!proof?.raw) params.citations.verification.suggestRead(gap);
      else if (resolved?.reasons.includes(READ_LIMIT)) {
        const fromLine = gap.fromLine + proof.raw.split('\n').length;
        if (fromLine <= gap.toLine) params.citations.verification.suggestRead({ ...gap, fromLine });
      }
    }
  }
  return {
    body,
    resolved: resolved?.paths.length ? resolved : undefined,
  };
}

export function unshown(citations: Citations, proofs: CitationBlock[], shown: string) {
  for (const { path, first, raw, rendered } of proofs) {
    if (first && !shown.includes(rendered))
      citations.verification.suggestRead({
        path,
        fromLine: first,
        toLine: raw ? first + raw.split('\n').length - 1 : undefined,
      });
  }
}

/** Учитываем обрыв только если последующие попытки не восстановили ответ. */
export function repairResult(citations: Citations, reasons: Set<string>, interrupted: boolean) {
  if (interrupted) citations.gap('Модель остановилась на лимите токенов вывода.');
  for (const reason of reasons) citations.gap(reason);
  return { incomplete: interrupted || reasons.size > 0 };
}
