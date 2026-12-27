import type { LlmUsage } from './llm.js';

/**
 * Единый пользовательский провайдер для ядра и Вики.
 *
 * Отличие от `LlmProvider` и `ChatProvider` не в форме, а в назначении: здесь
 * один контракт на оба пакета. Пользователю не нужно помнить, что ядру нужны
 * роль и тир, а диалогу — только сообщения: он получает и то и другое в одном
 * запросе и сам решает, чем воспользоваться.
 *
 * `text` — удобное поле для простого callback: сообщения, склеенные в один
 * запрос. `messages` — авторитетная форма: только по ней видно, где системная
 * установка, где история, а где вопрос.
 */

export type CustomLlmRole = 'system' | 'user' | 'assistant';

export type CustomLlmMessage = {
  role: CustomLlmRole;
  content: string;
};

export type CustomLlmRequest = {
  signal?: AbortSignal;
  /** Готовый текст запроса: все сообщения через пустую строку. */
  text: string;
  /** Те же данные по ролям: системная установка, история, вопрос. */
  messages: CustomLlmMessage[];
  /** Модель, которую выбрал пакет. Необязательна: callback может знать лучше. */
  model?: string;
  /** Ответ ожидается объектом JSON. */
  json?: boolean;
  /** Потолок ответа в токенах, если пакет его задаёт. */
  maxTokens?: number;
  /** Кто зовёт: ядро генерации или диалог Вики. */
  module: 'core' | 'rag';
  /** Над чем идёт работа: путь файла, имя группы, название стадии. */
  label?: string;
  /** Роль автора. Только `core`: у диалога ролей генерации нет. */
  role?: string;
  /** Класс задачи `fast`/`heavy`. Только `core`. */
  tier?: string;
};

export type CustomLlmResponse = {
  text: string;
  /** `stop`, `length` или иное, что вернул провайдер. */
  finishReason?: string;
  model?: string;
  /** Фактический расход; без него пакет оценивает токены по тексту. */
  usage?: LlmUsage;
};

export interface CustomLlmProvider {
  /** Версия транспорта для кэша ответов Core, генерации fast и статей узлов. Без секретов. */
  readonly nodeResearchKey?: string;
  complete(request: CustomLlmRequest): Promise<CustomLlmResponse>;
}
