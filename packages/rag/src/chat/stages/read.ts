import type { CorpusSource } from '../../corpus/load';
import type { CorpusPage } from '../../corpus/types';
import type { Emit } from '../events';
import { pinPage, takePage, type ChatState } from '../state';

/**
 * Чтение исходника по именам, названным в вопросе.
 *
 * Документация описывает файл, а спрашивают часто про метод: «восстанови
 * цепочку `Bench.run()`». Страница `src/bench.ts` при этом может не найтись
 * вовсе — в её описании слова `run` нет, — и разбор честно отвечает, что
 * тела в материалах отсутствуют. Здесь имя из вопроса превращается в участок
 * файла: владелец (`Bench`) даёт страницу, имя (`run`) — строку объявления,
 * а скобки — границу тела. Это не замена поиску, а добор того, что поиск
 * по смыслу пропускает по построению.
 */

/** Сколько имён разбирать: вопрос про один-два метода, остальное — шум. */
const MAX_NAMES = 4;

/** Сколько участков добавлять: больше — материал превращается в чтение файлов. */
const MAX_SLICES = 3;

/** Потолок участка: тело на две сотни строк отвечает хуже, чем его начало. */
const MAX_SLICE_LINES = 120;

/** Имя члена класса: без `this.` и без вызова через точку. */
const MODIFIERS = '(?:(?:public|private|protected|static|readonly|abstract|async|get|set)\\s+)*';

type Named = { owner?: string; name: string };

/**
 * Имя через точку в бэктиках: `Bench.run`, `Task.#processRunResult`.
 *
 * Приватный метод начинается с `#`, и прежний шаблон его не видел вовсе:
 * вопрос «восстанови `Task.#processRunResult()`» не давал ни одного имени,
 * тело не читалось, и ответ начинался с «фрагмент обрезан».
 */
const QUOTED = /`([A-Za-z_$][\w$]*(?:\.#?[A-Za-z_$][\w$]*)*)(?:\(\))?`/g;

/** Вызов через точку в тексте: `Task.#processRunResult(`. */
const CALL = /\b([A-Za-z_$][\w$]*)\.(#?[A-Za-z_$][\w$]*)\s*\(/g;

function addNamed(found: Map<string, Named>, owner: string | undefined, name: string): void {
  if (name.length === 0) return;

  const key = `${owner ?? ''}.${name}`;
  if (!found.has(key)) found.set(key, { ...(owner ? { owner } : {}), name });
}

/**
 * Путь через точку → владелец и имя.
 *
 * Владелец — предпоследнее звено, имя — последнее: `a.b.c` это `b.c`,
 * а не `a.b`. Без этого `Task.#processRunResult` разбирался как `Task.#processRunResult`
 * с именем `#processRunResult`, но `module.Class.method` терял бы класс.
 */
function addPath(found: Map<string, Named>, value: string): void {
  const parts = value.split('.');
  const name = parts.pop() ?? '';
  const owner = parts.pop();

  addNamed(found, owner, name);
}

/** `Bench.run()` и `` `Bench.run` `` дают владельца и имя; одиночное имя — только имя. */
export function namedIn(question: string): Named[] {
  const found = new Map<string, Named>();

  for (const match of question.matchAll(QUOTED)) addPath(found, match[1] ?? '');
  for (const match of question.matchAll(CALL)) addNamed(found, match[1], match[2] ?? '');

  return [...found.values()].slice(0, MAX_NAMES);
}

function baseName(relPath: string): string {
  const file = relPath.split('/').pop() ?? relPath;

  return file.replace(/\.[^.]+$/, '').toLowerCase();
}

/**
 * Страница, где объявлен владелец.
 *
 * Сначала по узлам документации, затем по имени файла: `Bench` живёт в
 * `src/bench.ts`, даже если в описании страницы методов нет вовсе.
 */
function pageOfOwner(owner: string, pages: CorpusPage[]): CorpusPage | undefined {
  const byNode = pages.find((page) => page.nodes.some((node) => node.name === owner));
  if (byNode) return byNode;

  const lower = owner.toLowerCase();

  return pages.find((page) => baseName(page.path).includes(lower));
}

/** Строка объявления, а не вызова: `run() {`, а не `this.run();`. */
function declarationIndex(lines: string[], name: string): number {
  const pattern = new RegExp(`^\\s*${MODIFIERS}${name}\\s*\\(`);

  return lines.findIndex((line) => pattern.test(line));
}

/** Участок от объявления до закрывающей скобки тела; без скобок — окно. */
function sliceAt(
  lines: string[],
  from: number,
): { text: string; fromLine: number; toLine: number } | undefined {
  const end = Math.min(lines.length, from + MAX_SLICE_LINES);
  let depth = 0;
  let opened = false;

  for (let index = from; index < end; index++) {
    for (const char of lines[index] ?? '') {
      if (char === '{') {
        depth += 1;
        opened = true;
      } else if (char === '}') {
        depth -= 1;
      }
    }

    if (opened && depth <= 0) {
      return {
        text: lines.slice(from, index + 1).join('\n'),
        fromLine: from + 1,
        toLine: index + 1,
      };
    }
  }

  if (opened) return undefined;

  const toLine = Math.min(lines.length, from + 40);

  return { text: lines.slice(from, toLine).join('\n'), fromLine: from + 1, toLine };
}

type Found = {
  page: CorpusPage;
  text: string;
  fromLine: number;
  toLine: number;
};

/**
 * Имя сущности вместо пути: `Task.run`.
 *
 * Путь страницы отвечает «где это описано», но не «что внутри метода».
 * Кандидат такого вида читается по объявлению, поэтому проверка строгая:
 * одна точка, слева и справа — идентификаторы.
 */
const NAME_CANDIDATE = /^[A-Za-z_$][\w$]*\.#?[A-Za-z_$][\w$]*$/;

export function isNameCandidate(value: string): boolean {
  return NAME_CANDIDATE.test(value.trim());
}

/** Имя из кандидата → владелец и метод; всё прочее именем не считается. */
export function nameOfCandidate(value: string): Named | undefined {
  if (!isNameCandidate(value)) return undefined;

  const [owner, name] = value.trim().split('.');
  if (!owner || !name) return undefined;

  return { owner, name };
}

/** Имя из вопроса → страница владельца и участок его исходника. */
function sliceFor(named: Named, pages: CorpusPage[], source: CorpusSource): Found | undefined {
  if (!named.owner) return undefined;

  const page = pageOfOwner(named.owner, pages);
  if (!page) return undefined;

  const lines = source.lines(page.path);
  const from = declarationIndex(lines, named.name);
  if (from < 0) return undefined;

  const slice = sliceAt(lines, from);
  if (!slice || slice.text.trim().length === 0) return undefined;

  return { page, ...slice };
}

/**
 * Добирает участки исходника по названным именам.
 *
 * Возвращает пути, которые действительно добавлены: вызывающий видит, что
 * чтение состоялось, а не предполагает его. Уже собранную страницу не трогаем:
 * её исходник и так в контексте, и подмена его одним методом была бы потерей.
 */
export function readNames(params: {
  names: Named[];
  source: CorpusSource;
  state: ChatState;
  emit: Emit;
  /** Откуда имена: «из вопроса» или «по нехватке материала». */
  origin: string;
}): string[] {
  const pages = params.source.pages.filter((page) => page.kind === 'page');
  const added: string[] = [];

  for (const named of params.names) {
    if (added.length >= MAX_SLICES) break;

    const found = sliceFor(named, pages, params.source);
    if (!found || found.text.length === 0 || params.state.candidates.has(found.page.path)) continue;

    const sliced: CorpusPage = {
      ...found.page,
      raw: found.text,
      rawState: 'ok',
      rawMode: 'fragment',
    };
    takePage(params.state, sliced, Number.MAX_SAFE_INTEGER - 1);
    // Имя названо в вопросе, а не в разделе: без закрепления поздние разделы
    // вытеснят эту единицу своими попаданиями и объявят исходник недоступным.
    pinPage(params.state, found.page.path);
    added.push(found.page.path);

    params.emit({
      type: 'reading',
      path: found.page.path,
      chars: found.text.length,
      truncated: found.toLine - found.fromLine >= MAX_SLICE_LINES,
      source: { state: 'ok', chars: found.text.length },
    });
  }

  if (added.length > 0) {
    params.emit({
      type: 'stage',
      stage: 'search',
      note: `Читаю исходник ${params.origin}: ${added.join(', ')}`,
    });
  }

  return added;
}

/** Имена из самого вопроса — отдельный случай того же чтения. */
export function readNamedSources(params: {
  question: string;
  source: CorpusSource;
  state: ChatState;
  emit: Emit;
}): string[] {
  return readNames({
    names: namedIn(params.question),
    source: params.source,
    state: params.state,
    emit: params.emit,
    origin: 'по именам из вопроса',
  });
}
