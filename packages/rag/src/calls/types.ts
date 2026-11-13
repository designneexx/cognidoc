/**
 * Дерево вызовов: кто кого выполняет по ходу одного действия.
 *
 * Это не граф зависимостей документации. Тот отвечает «на что похоже
 * устройство файла» и строится по упоминаниям имён; здесь — только
 * исполнение: подтверждённый вызов функции, подписка на событие и переход
 * через HTTP. Поэтому вид ребра обязателен: смешать вызов с импортом значит
 * выдать карту файла за трассу выполнения.
 */

export type CallEdgeKind =
  /** Вызов функции из тела другой. */
  | 'calls'
  /**
   * Вызов метода объекта: `wiki.chat(...)`.
   *
   * Отличается от `calls` тем, что цель не приходит из импорта: метод
   * разрешается только при уникальном имени в проекте. На экране это тоже
   * полезно различать — вызов через объект читается как шаг сервиса.
   */
  | 'method-call'
  /** Обработчик события: `onSubmit={handler}`. */
  | 'event-handler'
  /** Запрос из клиента: `fetch('/api/chat')`. */
  | 'http-request'
  /** Регистрация маршрута на сервере: `app.post('/api/chat', …)`. */
  | 'http-route';


export type CallNodeKind = 'function' | 'http' | 'unresolved';

export type CallNode = {
  id: string;
  /** Имя в коде: `onSubmit`, `runChat`, `POST /api/chat`. */
  name: string;
  kind: CallNodeKind;
  /** Файл, где объявлено. Для HTTP-узла — файл клиента. */
  relPath: string;
  fromLine: number;
  toLine: number;
};

export type CallEdge = {
  id: string;
  source: string;
  target: string;
  kind: CallEdgeKind;
  /** Строка, где вызов записан: по ней открывается исходник. */
  line: number;
};

export type CallFlow = {
  nodes: CallNode[];
  edges: CallEdge[];
  /** С чего начали: точка входа, названная вопросом. */
  roots: string[];
  /** Чего не удалось разрешить: честно, а не молча выброшено. */
  unresolved: { from: string; name: string; line: number }[];
};

/** Куда смотреть за точкой входа. */
export type CallRoot = {
  relPath: string;
  /** Имя функции; пусто — взять все экспортируемые верхнего уровня. */
  name?: string;
};
