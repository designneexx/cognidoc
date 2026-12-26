import type { RagConfig } from '../../config';
import { extractJson } from '../../json';
import type { Llm } from '../../llm';
import { chatPlanSchema } from '../../schemas/chat';
import { account, type ChatState } from '../state';
import { contextMessages, promptQuestion } from './budget';

/**
 * Разложение вопроса на поисковые запросы.
 *
 * Механизм отбора сравнивает слова. Значит вопрос должен прийти к нему
 * словами, которые в корпусе действительно есть, — и «как запустить
 * генерацию» почти никогда не приходит таким, потому что на странице написано
 * «скрипты сборки» и «команда запуска».
 *
 * Шаг дешёвый и делается один раз на разговор, но он снимает целый класс
 * провалов: вопрос без единого совпадения, где система отвечала «в этой
 * выборке нет подробностей» вместо того, чтобы просто поискать иначе.
 * Один вызов здесь дешевле, чем круг поиска, который ничего не нашёл.
 */

const SYSTEM = [
  'Ты готовишь поисковые запросы по документации проекта.',
  'Тебе дают вопрос и оглавление: путь и назначение, по строке на единицу.',
  '',
  'Верни JSON: {"queries": [...], "expects": "...", "expectsLong": false}',
  '',
  'queries — 2-5 фраз для поиска. Правила, нарушение которых делает запросы бесполезными:',
  '- пиши словами, которые встречаются в документации: «команда запуска»,',
  '  «сборка проекта», «обращение к модели», а не «как это запустить»;',
  '- вопрос «как запустить» требует искать артефакты: файл скриптов, точку входа',
  '  CLI, README. Назови их в запросах словами, а не догадкой об имени файла;',
  '- не повторяй вопрос целиком: это одно совпадение, а нужно три разных угла;',
  '- если вопрос про устройство, добавь запрос про назначение и запрос про связи.',
  '',
  'expects — что человек хочет получить:',
  '  fact — конкретный факт или место в коде;',
  '  howto — последовательность действий (запустить, настроить, добавить);',
  '  overview — как устроено целиком, со связями;',
  '  change — что придётся изменить, чем это рискует.',
  'expectsLong — true, если ответ заведомо не уложится в несколько абзацев.',
].join('\n');

const FALLBACK_QUERIES = 1;

/** Запасной путь: без модели ищем по словам самого вопроса. */
function fallbackQuestion(state: ChatState): string[] {
  return [state.ask.slice(0, 200)];
}

export async function decompose(params: {
  state: ChatState;
  catalog: string;
  llm: Llm;
  config: RagConfig;
}): Promise<void> {
  const messages = contextMessages({
    system: SYSTEM,
    question: `Вопрос: ${promptQuestion(params.state)}`,
    blocks: [
      { heading: 'Оглавление (сокращение не означает отсутствие файлов):', text: params.catalog },
    ],
    config: params.config,
    model: params.config.routerModel,
  });

  account(params.state, messages);

  try {
    const raw = await params.llm.complete({
      model: params.config.routerModel,
      json: true,
      messages,
    });

    const parsed = chatPlanSchema.safeParse(extractJson(raw));
    if (parsed.success) {
      params.state.plan = parsed.data;
      return;
    }
  } catch {
    // Сеть, провайдер или неразобранный JSON: поиск по словам вопроса хуже,
    // но не молчание. Отказ на этом шаге не должен отменять ответ.
  }

  params.state.plan = {
    queries: fallbackQuestion(params.state).slice(0, FALLBACK_QUERIES),
    expects: 'fact',
    expectsLong: false,
  };
}
