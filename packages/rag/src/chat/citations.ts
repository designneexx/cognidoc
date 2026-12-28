import type { CorpusPage } from '../corpus/types';
import { TRUNCATED } from '../retrieve/budget';
import { Verification, type Fragment } from './sufficiency';

/** Структура одного показанного блока. Повторно разбирать смешанный промпт нельзя:
 * в вопросе, истории и даже внутри файла могут быть чужие заголовки и адреса. */
export type CitationBlock = {
  path: string;
  rendered: string;
  raw?: string;
  numbered?: boolean;
  first?: number;
};

export const CITATION_RULE =
  'Ссылайся на показанные файлы метками [E1], [E2] из заголовков. Если называешь строки, используй только точные показанные номера. Не придумывай ссылки. ' +
  'Для важного вывода покажи, что конкретно видно в коде и как это объясняет ответ. Приводи источники каждого звена цепочки. Отделяй предположения и предложения от фактов отдельными предложениями. Не выдавай предложения за реализованное поведение.';

export function pageBlock(page: CorpusPage, rendered: string, source?: string): CitationBlock {
  const raw =
    page.rawMode === 'fragment' ||
    (page.rawState && page.rawState !== 'ok') ||
    !source ||
    !rendered.includes('ИСХОДНИК:\n```\n' + source + '\n```')
      ? undefined
      : source;
  return {
    path: page.path,
    rendered,
    raw,
    numbered: !!raw && raw !== page.raw,
  };
}

type Interval = { from: number; to: number };

function normalize(path: string): string {
  return path.replaceAll('\\', '/').replace(/(^|:)\.\//g, '$1');
}

/** При адресной выдаче между 1 и 150 могли показать только строки 1 и 150. */
function intervals(text: string, numbered: boolean, first = 1): Interval[] {
  if (!numbered) {
    const count = text.replace(/\r?\n$/, '').split('\n').length;
    return [{ from: first, to: first + count - 1 }];
  }
  const entries: Interval[] = [];
  for (const match of text.matchAll(/^(\d+): /gm)) {
    const line = Number(match[1]);
    const last = entries.at(-1);
    if (last && last.to + 1 === line) last.to = line;
    else entries.push({ from: line, to: line });
  }
  return entries;
}

const fileName = String.raw`(?:[\p{L}\p{N}_@.-]+:)?(?:[\p{L}\p{N}@+$_.\\/~-]+\.\p{L}[\p{L}\p{N}]*|Dockerfile|Makefile)`;
const location = String.raw`(?::L?|#L)(\d+)(?:\s*[-–—]\s*L?(\d+))?`;
// Координаты проверяем и в обычном тексте, и в markdown-ссылках.
// Отдельное имя без номера считаем ссылкой только при явном оформлении.
const coordinates = new RegExp(
  String.raw`(?<![\p{L}\p{N}_:/\\.-])(` + fileName + ')' + location,
  'gu',
);
const address = new RegExp('^(' + fileName + ')$', 'u');
const enclosed = new RegExp('^(.+?)' + location + '$', 'u');
const evidence = /`?\[\s*(E\d+)\b([^\]\n]*)\]`?/gi;
const lineRange = /^L?(\d+)(?:\s*[-–—]\s*L?(\d+))?$/i;
const sourceFile =
  /\.(?:[mc]?[jt]sx?|py|java|go|rs|cs|html|css|vue|svelte|rb|php|kt|cpp|h|swift|sql|ya?ml|json|toml)$/i;

/** Ссылки из примеров в блоках кода не участвуют в проверке. */
export function answerParts(text: string) {
  let fence = '';
  return text.split(/(\r?\n[ \t]*\r?\n|^[ \t]*(?:`{3,}|~{3,})[^\n]*\n?)/m).map((body) => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(body)?.[1];
    if (marker && (!fence || marker.startsWith(fence))) {
      fence = fence ? '' : marker;
      return { body, code: true };
    }
    return { body, code: !!fence };
  });
}

/** Границы тезисов нужны и для ссылок, и для смысловой проверки. Не режем
 * код, составные ссылки, сокращения и ссылки, вынесенные за точку. */
export function claimParts(text: string) {
  return answerParts(text).flatMap((part) => {
    if (part.code || /^\s*>/.test(part.body)) return [part];
    const pieces = part.body.split(
      /(?<=\n)(?=[ \t]*(?:[-*+] |\d+\. ))|(?<=[.!?][ \t])(?=[А-ЯЁA-Z][\p{L}]{2,})/u,
    );
    const kept: string[] = [];
    let inline = false;
    for (const piece of pieces) {
      if (inline) kept[kept.length - 1] += piece;
      else kept.push(piece);
      if ((piece.match(/`/g)?.length ?? 0) % 2) inline = !inline;
    }
    return kept.map((body) => ({ body, code: false }));
  });
}

// Описываем видимый текст объявления, не приписывая функции роль по её имени.
function declaration(line: string) {
  return /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?(function|def|class|interface|type|const|let|var|enum|func|fn)\s+([\p{L}_$][\p{L}\d_$]*)/u.exec(
    line,
  );
}

export class Citations {
  readonly verification = new Verification();
  private readonly code = new Map<
    string,
    Map<string, { first: number; raw: string; extra: boolean }>
  >();
  readonly extraPaths = new Set<string>();
  private readonly reviewed = new Map<string, Interval[]>();
  private reviews = 0;

  gap(reason: string) {
    this.verification.gap(reason);
  }

  get reviewLimitReached() {
    return this.reviews >= 2;
  }

  hasCode(path: string) {
    return this.code.has(path);
  }

  /** Одинаковый код в другом файле или другой галактике не подтверждает ссылку. */
  matches(claim: string, locations: Pick<Fragment, 'path' | 'fromLine' | 'toLine'>[]): boolean {
    const text = normalize(claim).replace(/[`\]](?=[:#](?:L)?\d)/g, '');
    // Короткое имя index.ts не означает одноимённый файл в корне, если
    // цитируется lib/index.ts. Тезис о нескольких файлах требует больше одной цитаты.
    const named = [...this.files.keys()]
      .filter((name) => text.includes(name))
      .sort((a, b) => b.length - a.length);
    let rest = text;
    for (const name of named) {
      if (!rest.includes(name)) continue;
      if (!locations.some((item) => normalize(item.path) === name)) return false;
      rest = rest.replaceAll(name, '');
    }
    for (const [, file, from, to] of text.matchAll(coordinates)) {
      if (
        !locations.some(
          (item) =>
            normalize(item.path) === normalize(file!) &&
            item.toLine >= Number(from) &&
            item.fromLine <= Number(to ?? from),
        )
      )
        return false;
    }
    return true;
  }

  /** Только исходный код, который действительно вошёл в запрос. */
  private remember(path: string, code: string, numbered = false, first = 1, extra = false) {
    if (!code.trim()) return;
    const parts =
      this.code.get(path) ?? new Map<string, { first: number; raw: string; extra: boolean }>();
    const add = (first: number, raw: string) => {
      if (raw.trim() && !parts.has(first + ':' + raw))
        parts.set(first + ':' + raw, { first, raw, extra });
    };
    if (!numbered) add(first, code.replaceAll('\r\n', '\n'));
    else {
      // Контекст может включать строки 3 и 400, служебные подписи и многоточия.
      // Не позволяем сшить из двух отрывков одну «дословную» цитату.
      let lines: string[] = [];
      for (const match of code.matchAll(/^(\d+): (.*)$/gm)) {
        const n = Number(match[1]);
        if (!lines.length || n !== first + lines.length) {
          add(first, lines.join('\n'));
          first = n;
          lines = [];
        }
        lines.push(match[2]!);
      }
      add(first, lines.join('\n'));
    }
    if (parts.size) this.code.set(path, parts);
  }

  takeReview(text: string) {
    // Лимит общий для всех разделов ответа.
    if (this.reviews >= 2) return [];
    const rank = (path: string) =>
      Number(text.includes(path)) + 2 * Number(this.extraPaths.has(path));
    const files = [...this.code].sort(([a], [b]) => rank(b) - rank(a)).slice(0, 8);
    if (files.length) this.reviews++;
    return files.map(([path, parts]) => {
      const addresses = [...text.matchAll(coordinates)].filter(
        ([, file]) => normalize(file!) === normalize(path),
      );
      const score = (part: { extra: boolean; first: number; raw: string }) =>
        Number(part.extra) * 2 +
        Number(
          addresses.some(
            ([, , from]) =>
              Number(from) >= part.first && Number(from) < part.first + part.raw.split('\n').length,
          ),
        );
      const fragments = [...parts.values()].sort((a, b) => score(b) - score(a));
      return { path, fragments, raw: fragments.map((part) => part.raw).join('\n\n') };
    });
  }

  // Ответчик и Критик могут получать разные части одного файла.
  reviewedSource(
    source: { path: string; fragments: { first: number; raw: string }[] },
    visible: string,
  ) {
    const spans = this.reviewed.get(source.path) ?? [];
    let offset = 0;
    for (const { first, raw } of source.fragments) {
      const text = raw.slice(0, visible.length - offset);
      if (text) spans.push({ from: first, to: first + text.split('\n').length - 1 });
      offset += raw.length + 2;
      if (offset >= visible.length) break;
    }
    this.reviewed.set(source.path, spans);
  }

  reviewedRange(path: string, fromLine: number, toLine: number) {
    return this.reviewed.get(path)?.some(({ from, to }) => fromLine >= from && toLine <= to);
  }

  /** Только полные строки из дополнения, фактически показанного при исправлении. */
  supplement(path: string, numbered: string) {
    if (!intervals(numbered, true).length) return;
    this.extraPaths.add(path);
    this.remember(path, numbered, true, 1, true);
    this.add(path, intervals(numbered, true));
  }

  /** Небольшая выборка реальных строк, а не пересказ или список прочитанных файлов. */
  report(text: string, question: string) {
    const words = new Set(
      (question + '\n' + text).match(/[\p{L}_$][\p{L}\d_$]{3,}/gu)?.slice(0, 250),
    );
    const addresses = [...normalize(text).matchAll(coordinates)];
    const examples = [...this.code].flatMap(([path, fragments]) => {
      let best: { score: number; quote: string; line: number; extra: boolean } | undefined;
      const ranges = addresses.filter(([, file]) => normalize(file!) === normalize(path));
      const checked = this.verification.evidenceFor(path);
      for (const part of fragments.values()) {
        for (const [offset, quote] of part.raw.split('\n').entries()) {
          if (
            quote.length > 340 ||
            !/[\p{L}\d_]{3}/u.test(quote) ||
            /(?:password|api[_-]?key|secret|authorization|private[_-]?key|access[_-]?token)\s*['"]?\s*[:=]/i.test(
              quote,
            )
          )
            continue;
          const line = part.first + offset;
          const matches = new Set(
            quote.match(/[\p{L}_$][\p{L}\d_$]{3,}/gu)?.filter((w) => words.has(w)),
          );
          const name = declaration(quote)?.[2];
          const score =
            35 * Number(checked.some((item) => line >= item.fromLine && line <= item.toLine)) +
            30 * Number(ranges.some(([, , a, b]) => line >= Number(a) && line <= Number(b ?? a))) +
            12 * Number(!!name && words.has(name)) +
            10 * Number(text.includes(path)) +
            7 * Number(part.extra) +
            Math.min(6, matches.size * 2) +
            2 * Number(/\b(function|class|def|interface|return|export|const)\b/.test(quote)) -
            2 * Number(/^\s*(?:import|\/\/|\*)/.test(quote));
          if (!best || score > best.score) best = { score, quote, line, extra: part.extra };
        }
      }
      return best ? [{ path, ...best }] : [];
    });
    for (const { path, quote, line, extra } of examples
      .sort((a, b) => b.score - a.score)
      .slice(0, 12))
      this.verification.show({
        path,
        quote,
        fromLine: line,
        toLine: line,
        kind: extra ? 'review' : 'answer',
        ...(declaration(quote) && {
          observation: 'В строке видно объявление «' + declaration(quote)![0].trim() + '».',
        }),
      });
    return this.verification.report(question);
  }
  private readonly files = new Map<string, Interval[]>();
  private readonly labels = new Map<string, { path: string; reference: string }>();
  private readonly ids = new Map<string, string>();
  constructor(private readonly world = false) {}

  /** Идентификатор стабилен внутри ответа, в том числе между разделами. */
  label(path: string): string {
    if (!this.ids.has(path)) this.ids.set(path, '[E' + (this.ids.size + 1) + ']');
    return this.ids.get(path)!;
  }

  private add(path: string, spans: Interval[], reference = path): void {
    const key = normalize(path);
    this.files.set(key, [...(this.files.get(key) ?? []), ...spans]);
    const id = this.ids.get(reference);
    if (id) this.labels.set(id, { path, reference });
  }

  local(parts: CitationBlock[], shown: string): void {
    for (const { path, raw, rendered, numbered, first } of parts) {
      if (!rendered.trim() || !shown.includes(rendered)) continue;
      if (raw && rendered.includes(raw)) this.remember(path, raw, numbered, first);
      this.add(
        path,
        raw?.trim() && rendered.includes(raw) ? intervals(raw, !!numbered, first) : [],
      );
    }
  }

  /** Описание узла даёт только адрес из заголовка. Номера внутри текста
   * допустимы только для заново прочитанного и пронумерованного исходника. */
  member(
    path: string,
    reference: string,
    shown: string,
    fromLine?: number,
    sourceOffset?: number,
  ): void {
    if (!shown.trim() || TRUNCATED.startsWith(shown)) return;
    const spans = fromLine ? [{ from: fromLine, to: fromLine }] : [];
    if (sourceOffset !== undefined) {
      const complete = shown.endsWith(TRUNCATED)
        ? shown.slice(0, -TRUNCATED.length).split('\n').slice(0, -1).join('\n')
        : shown;
      spans.push(...intervals(complete.slice(sourceOffset), true));
      this.remember(path, complete.slice(sourceOffset), true);
    }
    this.add(path, spans, reference);
  }

  private covers(path: string, start: string, end?: string): boolean {
    const from = Number(start);
    const to = Number(end ?? start);
    return (
      from > 0 &&
      to >= from &&
      !!this.files.get(normalize(path))?.some((s) => from >= s.from && to <= s.to)
    );
  }

  /** Метка может содержать несколько раздельных диапазонов. Проверяем каждую пару
   * по исходнику, сохраняя идентификатор галактики и разрывы между фрагментами. */
  private expand(id: string, suffix: string): string | undefined {
    const file = this.labels.get('[' + id.toUpperCase() + ']');
    if (!file) return undefined;
    const render = (location: string) => (this.world ? '[' + location + ']' : '`' + location + '`');
    if (!suffix.trim()) return render(file.reference);
    const parts = /^\s*[:,]\s*(?:(?:строк[аеиху]|стр\.|lines?)\s+)?(.+)$/i.exec(suffix);
    if (!parts) return undefined;
    const links: string[] = [];
    for (const item of parts[1]!.split(',')) {
      const range = lineRange.exec(item.trim());
      if (!range || !this.covers(file.path, range[1]!, range[2])) return undefined;
      links.push(render(file.path + ':' + range[1] + (range[2] ? '–' + range[2] : '')));
    }
    return links.join(', ');
  }

  valid(text: string): boolean {
    return !/\[\s*E\d+\b/i.test(text) && !this.invalidReference(text);
  }

  private invalidReference(text: string, suggest = false): string | undefined {
    const unknown = (path: string) =>
      'Файл «' + path.slice(0, 400) + '» не был среди переданных источников.';
    const outside = (path: string, start: string, end?: string) => {
      const spans = this.files.get(normalize(path));
      if (!spans) return unknown(path);
      if (suggest)
        this.verification.suggestRead({
          path: normalize(path),
          fromLine: Number(start),
          toLine: Number(end ?? start),
        });
      const location = path + ':' + start + (end ? '–' + end : '');
      if (!spans.length)
        return 'Для ' + location + ' было доступно только описание без проверяемых строк.';
      return (
        'В ссылке на ' +
        location +
        ' указаны строки вне показанных фрагментов или неверный диапазон.'
      );
    };
    const scan = text
      .replace(/https?:\/\/[^\s)>\]]+/g, '')
      .replace(/[`\]](?=[:#](?:L)?\d)/g, '')
      .replace(/[`\]]?[, (]+(?:строк[аеиху]|стр\.|lines?)\s+(\d+)/gi, ':$1');
    for (const [, path, start, end] of scan.matchAll(coordinates)) {
      if (!this.covers(path!, start!, end)) return outside(path!, start!, end);
    }
    for (const [, square, inline, link] of scan.matchAll(
      /\[([^\]\n]+)\](?!\()|`([^`\n]+)`|\]\(([^()\s]+)\)/g,
    )) {
      const path = square ?? inline ?? link!;
      if (this.files.has(normalize(path))) continue;
      const range = enclosed.exec(path);
      if (range && (this.files.has(normalize(range[1]!)) || (square && this.world))) {
        if (!this.covers(range[1]!, range[2]!, range[3]))
          return outside(range[1]!, range[2]!, range[3]);
        continue;
      }
      if (square && this.world && /^[^:\s]+:\S/.test(path))
        return 'В выбранной галактике не подтверждён адрес «' + path.slice(0, 400) + '».';
      if (!address.test(path)) continue;
      // Произвольные имена документов и идентификаторы в примерах не считаем ссылками.
      if (!(square || path.includes(':') || sourceFile.test(path))) continue;
      if (!square && /^(?:node|next|vue|react)\.js$/i.test(path)) continue;
      if (
        this.world &&
        !path.includes(':') &&
        !square &&
        [...this.files.keys()].filter((k) => k.endsWith(':' + normalize(path))).length === 1
      )
        continue;
      return unknown(path);
    }
    return undefined;
  }

  /** До проверки тезисов раскрываем известные метки. Ошибочные ссылки остаются
   * в ответе как есть, а причины отказа попадают в отдельный журнал. */
  check(text: string): { text: string; rejected: boolean } {
    let rejected = false;
    const rendered = claimParts(text).map(({ body: paragraph, code }) => {
      if (code) return paragraph;
      return paragraph
        .split('\n')
        .map((line) => {
          const expanded = line.replace(evidence, (original, id: string, suffix: string) => {
            const link = this.expand(id, suffix);
            if (!link) {
              rejected = true;
              const file = this.labels.get('[' + id.toUpperCase() + ']');
              if (file) {
                for (const range of suffix.matchAll(/(\d+)(?:\s*[-–—]\s*L?(\d+))?/g)) {
                  if (!this.covers(file.path, range[1]!, range[2]))
                    this.verification.suggestRead({
                      path: file.path,
                      fromLine: Number(range[1]),
                      toLine: Number(range[2] ?? range[1]),
                    });
                }
              }
              this.verification.gap(
                original.slice(0, 120) +
                  ' — ' +
                  (file
                    ? 'Не удалось сверить номера строк ссылки на ' +
                      file.path +
                      ' с показанными фрагментами.'
                    : 'Ссылка содержит метку, которой нет среди переданных источников.'),
                'citations',
              );
            }
            return link ?? original;
          });
          const reason = this.invalidReference(expanded, true);
          if (reason) {
            rejected = true;
            this.verification.gap(reason, 'citations');
          }
          return expanded;
        })
        .join('\n');
    });
    return {
      text: rendered.join(''),
      rejected,
    };
  }
}
