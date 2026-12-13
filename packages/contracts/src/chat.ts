/**
 * Порт диалоговой модели — тот, которым пользуется «Спроси Вики».
 *
 * Отличается от `LlmProvider` не названием, а задачей. Там запрос адресован
 * автору с ролью и классом (`fast`/`heavy`), и ядро само решает, какая модель
 * отвечает; здесь сообщения уже собраны в диалог, а модель называет вызывающий.
 * Свести их в один интерфейс значило бы тащить в диалог AuthorRole, Budget
 * и Shape — сущности прогона генерации, которых у разговора нет.
 *
 * Зачем порт вообще: у пользователя может быть не OpenAI-совместимый шлюз,
 * а собственный клиент к любому API. Пакет RAG в этом случае не меняется —
 * он знает про `complete` и `stream`, а не про HTTP-протокол.
 */

export type ChatRole = 'system' | 'user' | 'assistant';

export type ChatMessage = {
  role: ChatRole;
  content: string;
};

export type ChatRequest = {
  signal?: AbortSignal;
  model: string;
  messages: ChatMessage[];
  /** Просить ответ объектом JSON. Провайдер волен проигнорировать. */
  json?: boolean;
  /** Потолок ответа в токенах. Без него провайдер режет текст по своему умолчанию. */
  maxTokens?: number;
};

/**
 * Чем закончился ответ: `length` означает обрыв по потолку вывода, и текст
 * нельзя считать полным. Различать обязательно — обрыв лечится меньшим куском,
 * а «модель не смогла» им не лечится.
 */
export type ChatStopReason = 'stop' | 'length' | 'unknown';

export type ChatResponse = {
  text: string;
  /** Не указано — считается `stop`: транспорту нечего сообщить об обрыве. */
  stop?: ChatStopReason;
};

export interface ChatProvider {
  complete(request: ChatRequest): Promise<ChatResponse>;
  /**
   * Потоковый ответ. Необязателен: без него текст придёт одним куском
   * по завершении, и разговор останется работоспособным.
   */
  stream?(request: ChatRequest, onDelta: (text: string) => void): Promise<ChatResponse>;
}
