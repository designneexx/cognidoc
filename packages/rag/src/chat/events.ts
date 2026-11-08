/**
 * События одного диалога.
 *
 * Прежде режимов было два, и у каждого свой транспорт: быстрый отдавал готовый
 * JSON, углублённый — потоком с планом и разделами. Читатель не мог видеть,
 * что происходит: пока не пришёл ответ, экран был пуст, а причина пустоты —
 * ищет ли система, думает или уже пишет — оставалась неизвестной.
 *
 * Здесь один поток на всё: и на «быстрый» вопрос, и на разбор, который
 * подключается сам. События делятся на три вида по назначению — что делает
 * система, что она нашла и что пишет. Первые два нужны панели процесса,
 * третий — самому ответу.
 */

export type ChatStage = 'understand' | 'plan' | 'search' | 'gate' | 'shape' | 'write' | 'sections';

export type Hit = { path: string; score: number; kind: 'overview' | 'category' | 'page' };

export type MissingItem = {
  /** Что именно не нашлось: «команда запуска», «где хранится ключ». */
  what: string;
  /** Единицы, откуда это можно взять. Уже проверены по корпусу. */
  candidates: string[];
  /** Дополнительные слова для поиска, если путь не помог. */
  queries: string[];
};

export type ChatUsage = {
  /** Сколько обращений к модели стоило: главная статья цены разговора. */
  calls: number;
  chars: number;
  pages: number;
  rounds: number;
};

export type ChatEvent =
  /** Что происходит прямо сейчас. Одна строка для индикатора. */
  | { type: 'stage'; stage: ChatStage; note: string }
  /** По каким словам ищем: видно, что система вообще поняла вопрос. */
  | { type: 'queries'; queries: string[] }
  /** Что нашлось по одному запросу, с числом просмотренных единиц. */
  | { type: 'hits'; query: string; scanned: number; hits: Hit[] }
  /** Что попало в контекст: читатель видит, какие файлы модель читает. */
  | { type: 'reading'; path: string; chars: number; truncated: boolean }
  /** Чего не хватило и откуда это взять. Повод для добирающего круга. */
  | { type: 'missing'; round: number; items: MissingItem[] }
  /** Выбранная форма ответа и её причина — решение, а не догадка. */
  | {
      type: 'shape';
      kind: 'single' | 'sections';
      why: string;
      thesis?: string;
      sections?: { title: string; question: string }[];
    }
  /** Начало и конец раздела. Текст раздела идёт обычными delta. */
  | { type: 'section'; index: number; title: string; phase: 'start' | 'end' }
  /** Текст ответа. Один растущий поток, как в чате с моделью. */
  | { type: 'delta'; text: string }
  | { type: 'done'; sources: string[]; truncated: string[]; usage: ChatUsage }
  | { type: 'error'; message: string };

export type Emit = (event: ChatEvent) => void;
