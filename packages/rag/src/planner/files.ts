import type { SourceStatus } from '../corpus/types';

/**
 * Состояние файла в плане правки.
 *
 * Два факта, которые нельзя смешивать: что модель реально увидела и разрешено
 * ли файл менять. Файл, показанный для чтения, прочитан, но менять его нельзя;
 * цель правки может быть показана частями, и это не противоречие — сначала
 * прочитали, потом правим.
 *
 * Поэтому у отчёта есть `content` (полный текст, фрагменты, отсутствие, новый
 * файл) и `editable` (право на операцию), а `status` собирает из них слово
 * для показа. Слово «edit» означает разрешение, даже если файл передан
 * частями: подробность остаётся в `content` и показывается рядом.
 */

/**
 * Что модель получила по этому файлу.
 *
 * `chunks` — файл передан фрагментами, и переданы ВСЕ фрагменты: модель
 * прочитала его целиком, просто несколькими запросами. `partial` — показана
 * только часть (начало) и остальное она не увидит. Это разные вещи, и прежде
 * обе назывались «частями», из-за чего интерфейс выглядел противоречиво.
 */
export type FileContent = 'full' | 'chunks' | 'partial' | 'missing' | 'new';

/** Слово для показа: одно из состояний, о которых говорит интерфейс. */
export type FileStatus = 'read' | 'partial' | 'edit' | 'missing' | 'create';

export type FileReport = {
  path: string;
  /** Что попало в материал: полностью, фрагментами, ничего или новый файл. */
  content: FileContent;
  /** Есть ли право на операцию. Чтение само по себе его не даёт. */
  editable: boolean;
  /** Состояние для показа, собранное из двух полей выше. */
  status: FileStatus;
  /** Исход чтения: «файла нет» и «не читается» — разные вещи. */
  source: SourceStatus;
  /** Сколько знаков исходника ушло в материал. */
  chars: number;
};

/**
 * Статус из двух независимых фактов.
 *
 * Отсутствие и создание важнее роли: файл, который не прочитался, нельзя
 * показывать как цель правки. Право на изменение важнее подробности: правка
 * частями остаётся правкой, а `content: 'partial'` говорит, что видно не всё.
 */
export function statusOf(content: FileContent, editable: boolean): FileStatus {
  if (content === 'missing') return 'missing';
  if (content === 'new') return 'create';
  if (editable) return 'edit';

  return content === 'full' ? 'read' : 'partial';
}

export function fileReport(params: {
  path: string;
  content: FileContent;
  editable: boolean;
  source?: SourceStatus;
  chars?: number;
}): FileReport {
  return {
    path: params.path,
    content: params.content,
    editable: params.editable,
    status: statusOf(params.content, params.editable),
    source: params.source ?? 'ok',
    chars: params.chars ?? 0,
  };
}

/**
 * Утверждения модели об отсутствии исходника, который она видела целиком.
 *
 * Слабая модель частенько пишет «исходник не предоставлен» о файле, который
 * весь лежит в материале: она путает «не показали в этой части» с «файла
 * нет». Факт известен коду, поэтому проверяется кодом, а не доверием.
 *
 * Поиск идёт по предложениям: путь и фраза об отсутствии обязаны встретиться
 * в одном предложении. Иначе «A не предоставлен, а B показан» превращалось бы
 * в ложное обвинение для B.
 */
const ABSENCE =
  /(не\s+предостав|не\s+показ|не\s+передан|исходник[^.]{0,40}(недоступ|отсутств|нет\b)|not\s+provided|not\s+shown)/iu;

export function absenceClaims(texts: string[], provided: Iterable<string>): string[] {
  const paths = [...new Set(provided)];
  const notes: string[] = [];

  for (const text of texts) {
    /**
     * Границей предложения считается знак с пробелом после него, а не любая
     * точка: в пути `Select.tsx` точка стоит внутри имени, и разбиение по ней
     * отрывало путь от фразы об отсутствии — проверка молчала там, где должна
     * была сработать.
     */
    for (const sentence of text.split(/(?<=[.!?])\s+|\n+/u)) {
      if (!ABSENCE.test(sentence)) continue;

      for (const path of paths) {
        const name = path.slice(path.lastIndexOf('/') + 1);

        if (sentence.includes(path) || (name.includes('.') && sentence.includes(name))) {
          notes.push(`${path}: исходник передан полностью — утверждение о его отсутствии неверно`);
        }
      }
    }
  }

  return [...new Set(notes)];
}

/** Что ушло в материал по одному файлу: так же считает и `renderMaterial`. */
export type SentFile = {
  path: string;
  content: 'full' | 'chunks' | 'partial';
  chars: number;
};

/**
 * Отчёт по всем файлам плана.
 *
 * Собирается из того, что фактически ушло в материал, а не из намерения
 * отбора: файл мог не прочитаться, а крупный — уйти фрагментами. Именно
 * поэтому источник правды — `sent` и `unread`, а не `selection`.
 */
export function reportsOf(params: {
  edit: string[];
  read: string[];
  create: string[];
  sent: SentFile[];
  unread: { path: string; source: SourceStatus }[];
}): FileReport[] {
  const edit = new Set(params.edit);
  const sent = new Map(params.sent.map((item) => [item.path, item]));
  const unread = new Map(params.unread.map((item) => [item.path, item.source]));
  const reports = new Map<string, FileReport>();

  for (const path of [...params.edit, ...params.read, ...params.create]) {
    if (reports.has(path)) continue;

    if (unread.has(path)) {
      reports.set(
        path,
        fileReport({
          path,
          content: 'missing',
          editable: edit.has(path),
          source: unread.get(path),
        }),
      );
      continue;
    }

    if (params.create.includes(path)) {
      reports.set(path, fileReport({ path, content: 'new', editable: true }));
      continue;
    }

    const item = sent.get(path);

    if (item) {
      reports.set(
        path,
        fileReport({ path, content: item.content, editable: edit.has(path), chars: item.chars }),
      );
    }
  }

  return [...reports.values()];
}
