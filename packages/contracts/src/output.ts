/**
 * Порт выдачи результатов: опубликованная документация и след прогона.
 *
 * Ядро не знает, куда уходит результат — на диск, в базу, в объектное
 * хранилище или в ответ HTTP. Оно отдаёт готовые данные и ждёт подтверждения.
 *
 * Документация обязательна: без неё прогон не завершён, и сбой записи — это
 * сбой прогона, а не предупреждение. След прогона необязателен: он нужен для
 * разбора, а не для результата, поэтому методы для него можно не реализовывать.
 */

/** Документация, готовая к публикации. */
export type PublishedDocumentation = {
  /**
   * JSON ровно в том виде, в каком его пишет ядро в `documentation.json`,
   * включая завершающий перевод строки. Отдаётся текстом, а не объектом,
   * чтобы потребитель не мог случайно изменить форму при сериализации.
   */
  content: string;
  projectName: string;
  /** Сколько частей системы описано. */
  pages: number;
  /** Сколько категорий (возможностей) в публикации. */
  groups: number;
};

export type DocumentationReceipt = {
  /** Где лежит результат: путь, URL, идентификатор записи. Показывается человеку. */
  location: string;
  /** Документация уже существовала и заменена. Неизвестно — не указывать. */
  updated?: boolean;
};

/** Ход публикации. Счётчики относятся к одной операции, 0/0 означает ожидание. */
export type PublicationProgress = (event: {
  stage:
    | 'render'
    | 'file'
    | 'prepare'
    | 'lock'
    | 'check'
    | 'split'
    | 'vectors'
    | 'commit'
    | 'cleanup'
    | 'done'
    | 'failed';
  /** Записанные байты файла, разобранные документы или сохранённые фрагменты. */
  done: number;
  total: number;
  /** Одно короткое сообщение без содержимого документа и параметров подключения. */
  message: string;
}) => void;

/** Снимок одной фазы: то, что ядро знало после неё. */
export type TraceEntry = {
  /** Имя фазы: `00-being`, `03-representations`, `09-verification`. */
  phase: string;
  /** JSON-сериализуемые данные фазы. */
  payload: unknown;
};

/** Ответ модели, который не разобрался, — целиком, как пришёл. */
export type FailureDump = {
  name: string;
  text: string;
};

export interface OutputSink {
  writeDocumentation(
    documentation: PublishedDocumentation,
    progress?: PublicationProgress,
  ): Promise<DocumentationReceipt>;
  /**
   * Поддержка повторного запуска с неизменным документационным файлом на диске.
   * Ядро уже проверило содержимое. Порт сверяет дополнительные места публикации
   * (например, индекс в БД), сохраняя исходный generatedAt и файл без изменений.
   * Без этого метода ядро всегда выполняет обычную запись.
   */
  reuseDocumentation?(
    content: string,
    progress?: PublicationProgress,
  ): Promise<DocumentationReceipt>;
  /** Необязателен: без него след прогона не сохраняется. Ошибка здесь прогон не роняет. */
  writeTrace?(entry: TraceEntry): Promise<void>;
  /**
   * Необязателен. Возвращает адрес сохранённого текста для сообщения
   * об ошибке разбора или `undefined`, если сохранить не удалось.
   */
  writeFailure?(dump: FailureDump): Promise<string | undefined>;
  /** Где искать след прогона — для итоговой сводки. */
  readonly traceLocation?: string;
}
