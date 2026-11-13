/**
 * SystemModel. Где в коде назван маршрут — с одной стороны и с другой.
 *
 * Межпакетную связь нельзя найти по импортам: клиент и сервер живут в разных
 * пакетах и друг друга не импортируют вовсе. Единственное, что у них общее, —
 * строка в коде: `fetch('/api/chat')` и `app.post('/api/chat')`. Поэтому здесь
 * не разбор синтаксиса, а поиск литералов, похожих на адрес, и того, в какой
 * роли литерал употреблён.
 *
 * Ролей две. `call` — литерал служит адресом исходящего запроса, `handler` —
 * адресом, на который запрос принимают. Роль определяется по тому, кто называет
 * литерал: `app`, `router`, `server` принимают; `fetch`, `axios`, `request`
 * отправляют; у сокета решает имя вызова — `emit` отправляет, `on` принимает.
 * Это единственная эвристика здесь, которую нельзя проверить, поэтому её
 * следствие идёт в документацию вместе с основанием и уверенностью, а не
 * выдаётся за факт.
 *
 * Ничего не «додумывается»: если литерал не найден, маршрут не найден.
 * Пропущенный переход стоит одной непоказанной связи; выдуманный — стоил бы
 * доверия ко всем остальным.
 */

export type RouteKind = 'call' | 'handler';

export type RouteProtocol = 'http' | 'websocket';

export type RouteSite = {
  /** Файл, в котором назван маршрут: адрес стороны связи. */
  relPath: string;
  kind: RouteKind;
  protocol: RouteProtocol;
  /** HTTP-метод, если он назван рядом: POST, GET. */
  method?: string;
  /** Адрес или имя события: `/api/chat`, `chat:message`. */
  path: string;
  /** Строка файла: по ней открывается место в коде. */
  line: number;
  /** Строка целиком: по ней видно, как маршрут употреблён. */
  text: string;
  /** Тип рядом с маршрутом, если он назван: основание для второго сопоставления. */
  payloadType?: string;
};

/** Кто принимает запросы. */
const HANDLER_RECEIVERS = new Set([
  'app',
  'router',
  'route',
  'server',
  'fastify',
  'express',
  'handlers',
]);

/** Кто отправляет запросы. */
const CALL_RECEIVERS = new Set([
  'fetch',
  'axios',
  'http',
  'https',
  'request',
  'client',
  'ky',
  'got',
]);

/** Имена вызовов, которые отправляют запрос и сами по себе: `fetch(...)`. */
const CALL_NAMES = new Set(['fetch', 'request', 'axios']);

/** Что считает запросом с другой стороны сокета. */
const SOCKET_RECEIVERS = new Set(['socket', 'sockets', 'ws', 'io', 'connection']);

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);

const PATH_LIMIT = 120;

/** Кусок строкового литерала в строке: содержимое и позиции кавычек. */
type Segment = { text: string; start: number; end: number };

const isQuote = (char: string): boolean => char === "'" || char === '"' || char === '`';

const isNameChar = (char: string): boolean =>
  (char >= 'a' && char <= 'z') ||
  (char >= 'A' && char <= 'Z') ||
  (char >= '0' && char <= '9') ||
  char === '_' ||
  char === '$';

/**
 * Литералы строки.
 *
 * Посимвольный проход вместо образца: содержимое литерала — как раз то,
 * что образцом ищется хуже всего, а ограничение «не писать сложные образцы»
 * здесь совпадает с природой задачи, а не спорит с ней.
 */
function segmentsOf(line: string): Segment[] {
  const segments: Segment[] = [];
  let index = 0;

  while (index < line.length) {
    const char = line[index]!;
    if (!isQuote(char)) {
      index += 1;
      continue;
    }

    const start = index + 1;
    let cursor = start;
    while (cursor < line.length && line[cursor] !== char) cursor += line[cursor] === '\\' ? 2 : 1;

    segments.push({
      text: line.slice(start, Math.min(cursor, line.length)),
      start: index,
      end: cursor,
    });
    index = cursor + 1;
  }

  return segments;
}

/** Последний идентификатор в конце текста: `app.post(` → `post`. */
function trailingName(text: string): string {
  let end = text.length;

  while (end > 0 && !isNameChar(text[end - 1]!)) end -= 1;

  let start = end;
  while (start > 0 && isNameChar(text[start - 1]!)) start -= 1;

  return text.slice(start, end);
}

/** Текст без завершающих символов, не входящих в идентификатор: `app.post(` → `app.post`. */
function stripTail(text: string): string {
  let end = text.length;
  while (end > 0 && !isNameChar(text[end - 1]!)) end -= 1;

  return text.slice(0, end);
}

/**
 * Вызов, перед которым стоит литерал: `app.post(` → приёмник `app`, имя `post`.
 *
 * Между приёмником и литералом стоит открывающая скобка, поэтому имя вызова
 * ищется после её отбрасывания, а приёмник — перед точкой перед ним.
 */
function callSite(prefix: string): { receiver: string; call: string } {
  const site = stripTail(prefix.trimEnd());
  const call = trailingName(site);
  const before = site.slice(0, site.length - call.length).trimEnd();
  const cut = before.endsWith('?.') ? 2 : before.endsWith('.') ? 1 : 0;

  return cut === 0
    ? { receiver: '', call: call.toLowerCase() }
    : {
        receiver: trailingName(before.slice(0, before.length - cut)).toLowerCase(),
        call: call.toLowerCase(),
      };
}

/** Похоже ли содержимое на адрес: `/api/chat`, `/`, `/v1/index`. */
function isPathLike(text: string): boolean {
  if (!text.startsWith('/') || text.length > PATH_LIMIT) return false;

  return !text.includes(' ') && !text.startsWith('//');
}

/**
 * Говорит ли приёмник о сокете.
 *
 * Смотрится только то, что стоит слева от литерала. Раньше решала вся строка,
 * и `process.on('SIGINT')` попадал в серверные обработчики: слово `.on(` есть,
 * а сокета нет. Ошибка была не в полноте, а в уверенности — такая связь
 * выглядела бы найденной.
 */
function isSocketSite(receiver: string, call: string): boolean {
  if (call === 'emit' || call === 'send' || call === 'on' || call === 'once') {
    return SOCKET_RECEIVERS.has(receiver) || receiver === '';
  }

  return SOCKET_RECEIVERS.has(receiver);
}

/** Тип, названный рядом с маршрутом: `: Question`, `as Question`. */
function typeHint(line: string, segment: Segment): string | undefined {
  const after = line.slice(segment.end + 1).trim();

  for (const marker of ['as ', ': ']) {
    const at = after.indexOf(marker);
    if (at < 0) continue;

    const name = trailingName(after.slice(at + marker.length));
    if (name.length > 1) return name;
  }

  return undefined;
}

/** Роль литерала. `undefined` — литерал маршрутом не является. */
function roleOf(receiver: string, call: string, socket: boolean): RouteKind | undefined {
  if (socket) {
    if (call === 'emit' || call === 'send') return 'call';
    if (call === 'on' || call === 'once' || call === 'addListener') return 'handler';

    return undefined;
  }

  if (HANDLER_RECEIVERS.has(receiver)) return 'handler';
  if (CALL_RECEIVERS.has(receiver) || CALL_NAMES.has(call)) return 'call';

  return undefined;
}

/** Метод запроса: назван вызовом (`app.post`) или приёмником (`router.get`). */
function methodOf(receiver: string, call: string): string | undefined {
  if (HTTP_METHODS.has(call)) return call.toUpperCase();
  if (HTTP_METHODS.has(receiver)) return receiver.toUpperCase();

  return undefined;
}

/**
 * Метод, названный не в той же строке, что адрес.
 *
 * Обычная форма подробного `fetch` разносит адрес и метод по строкам:
 * `fetch('/api/chat', {` и ниже `method: 'POST'`. Пропустив это, мы получили
 * бы связь, основанную на одной строке пути, — а она есть и подтверждается
 * полностью. Смотрим несколько строк вперёд и только внутри того же вызова.
 */
function methodNear(lines: string[], at: number): string | undefined {
  const METHOD_LINE_LIMIT = 6;

  for (let offset = 1; offset <= METHOD_LINE_LIMIT; offset += 1) {
    const next = lines[at + offset];
    if (next === undefined) return undefined;
    // Место закрытия объекта — конец настроек запроса: дальше искать нечего.
    if (next.includes('})') || next.includes(');')) return undefined;

    const lowered = next.toLowerCase();
    for (const method of HTTP_METHODS) {
      if (lowered.includes(`method: '${method}'`) || lowered.includes(`method: "${method}"`)) {
        return method.toUpperCase();
      }
    }
  }

  return undefined;
}

/**
 * Строка — часть комментария или образца, а не код.
 *
 * Проверка нужна потому, что документация этого же проекта описывает маршруты
 * текстом: `app.post('/api/chat')` в комментарии — пример, а не обработчик.
 * Без отсева такой пример становится стороной связи, и связь подтверждает
 * сама себя.
 */
function isComment(line: string): boolean {
  const trimmed = line.trimStart();

  return (
    trimmed.startsWith('*') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('`')
  );
}

/**
 * Маршруты одной строки.
 *
 * Строка без литерала, похожего на адрес, не даёт ничего — это не ошибка:
 * большинство строк проекта маршрутов не называют.
 */
export function routeSitesOfLine(relPath: string, line: string, lineNumber: number): RouteSite[] {
  return routeSitesOfBlock(relPath, [line], 0).map((site) => ({ ...site, line: lineNumber }));
}

/**
 * Маршруты строки в контексте файла.
 *
 * Контекст нужен ради метода: в подробном `fetch` он написан ниже адреса,
 * и по одной строке его не видно. Всё остальное решается той же строкой.
 */
export function routeSitesOfBlock(relPath: string, lines: string[], at: number): RouteSite[] {
  const line = lines[at] ?? '';
  if (isComment(line)) return [];

  return segmentsOf(line).flatMap((segment) => siteOf(relPath, lines, at, segment));
}

/**
 * Маршрут одного литерала, если литерал вообще на него похож.
 *
 * Пустой результат — обычный ответ, а не сбой: большинство литералов
 * в проекте адресами не являются.
 */
function siteOf(relPath: string, lines: string[], at: number, segment: Segment): RouteSite[] {
  const line = lines[at] ?? '';
  const site = callSite(line.slice(0, segment.start));
  const socket = isSocketSite(site.receiver, site.call);
  const kind = roleOf(site.receiver, site.call, socket);
  if (!kind) return [];

  const protocol: RouteProtocol = socket ? 'websocket' : 'http';
  if (protocol === 'http' && !isPathLike(segment.text)) return [];
  if (protocol === 'websocket' && segment.text.length === 0) return [];

  const method =
    protocol === 'websocket'
      ? undefined
      : (methodOf(site.receiver, site.call) ?? methodNear(lines, at));
  const payload = typeHint(line, segment);

  return [
    {
      relPath,
      kind,
      protocol,
      ...(method ? { method } : {}),
      path: segment.text,
      line: at + 1,
      text: line.trim(),
      ...(payload ? { payloadType: payload } : {}),
    },
  ];
}
