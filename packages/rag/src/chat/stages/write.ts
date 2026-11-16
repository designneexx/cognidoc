import type { RagConfig } from '../../config';
import type { CorpusPage } from '../../corpus/types';
import type { ChatMessage, Llm } from '../../llm';
import { allocateByNeed } from '../../retrieve/budget';
import type { Emit } from '../events';
import { account, type ChatState } from '../state';

/**
 * Ответ одним вызовом.
 *
 * Поток включается здесь, а не после: ответ к вопросу к документации обычно
 * занимает абзац, и держать читателя перед «Думает…» всё это время незачем.
 * Первый кусок текста приходит через секунду, и это единственное, что
 * отличает живой интерфейс от зависшего.
 *
 * Исходник идёт в контекст наравне с описанием, и это не дубль. Документация
 * описывает назначение файла словами, но не всегда повторяет его содержимое:
 * у корневого `package.json` в описании сказано «показывает, какие процессы
 * запускает окружение», а сами строки скриптов есть только в исходнике.
 * Прежде ответчик получал описание и честно отвечал «точные значения здесь
 * не приведены» — при том что файл лежал рядом и открывался одной операцией.
 */

const SYSTEM = [
  'Ты — Вики, помощник по этому проекту. Ты рассказываешь, как всё устроено.',
  'Тебе дают ПЕРЕЧЕНЬ всех единиц документации, ПОДРОБНОСТИ с описаниями',
  'и, где есть, ИСХОДНЫЙ ТЕКСТ файлов.',
  '',
  'КАК ОТВЕЧАТЬ:',
  '- простым языком. Читатель может быть новым человеком в проекте и не обязан',
  '  знать внутренние термины. Если термин нужен — объясни его в скобках одним',
  '  словом, а не предполагай, что он знаком;',
  '- дружелюбно и по делу. Без снисходительности и без «как вы знаете»;',
  '- с примером. Один конкретный пример стоит абзаца общих слов: где это лежит,',
  '  как выглядит в коде, что произойдёт при вызове;',
  '- можешь коротко сказать, ПОЧЕМУ сделано именно так, если в документации это',
  '  видно: какое требование привело к такому решению;',
  '- только если читатель ЯВНО просит технических подробностей («подробнее»,',
  '  «на уровне кода», «технически», «покажи детали») — рассказывай внутреннее',
  '  устройство, имена типов, порядок вызовов. Без просьбы не углубляйся.',
  '',
  'Это помощник по документации, а не инструмент правок. Если читатель просит',
  'что-то ИЗМЕНИТЬ или ПРОЧИТАТЬ КОД для правки — не составляй план и не описывай,',
  'какие строки менять: скажи одной фразой, что для этого есть Планировщик правок,',
  'и коротко — что он умеет. Объяснять устройство при этом можно и нужно.',
  '',
  'Отвечай по тому, что тебе дали, и используй всё, что дали.',
  'Если в исходнике есть команда, строка скрипта, значение параметра — приводи их',
  'дословно: это самый проверяемый вид ответа.',
  '',
  'ФОРМАТ: первое предложение — прямой ответ на вопрос, без вступлений.',
  'Читатель по умолчанию видит только его, остальное раскрывается по желанию.',
  'Дальше — детали, и только те, что добавляют к ответу, а не пересказывают',
  'устройство проекта вообще.',
  '',
  'Ограничения формулируй от документации, а не от собеседника:',
  '  плохо: «вы не предоставили», «в этой выборке нет», «данные не были переданы»;',
  '  хорошо: «в документации этого проекта параметр не описан» — и только если',
  '  его действительно нет ни в описаниях, ни в показанных исходниках.',
  'Чего нет в перечне единиц — того в документации не описано; так и скажи одной фразой.',
  'Краткое описание можно упомянуть, но опираться на него как на разобранный код нельзя.',
  'Не достраивай по общим соображениям о программировании.',
  '',
  'Коротко: 3-6 предложений. Списки только если их просят.',
  'Ссылайся на источники, называя путь в обратных кавычках.',
  'Отвечай по-русски, markdown-ом.',
].join('\n');

const SHORT_SYSTEM = [
  'Ты — Вики, помощник по документации этого проекта.',
  'Ответь прямо на вопрос, сухо и по делу, без вступления и воды.',
  'Используй только предоставленные материалы; не додумывай отсутствующие факты.',
  'Обычно достаточно одного-двух предложений. Не составляй разделы и списки, если без них можно ответить.',
  'Ссылайся на источники, называя путь в обратных кавычках. Отвечай по-русски, markdown-ом.',
].join('\n');

const DETAILED_UNITS = 4;

/**
 * Мелкая единица попадает в подробности даже из хвоста отбора.
 *
 * Манифесты, конфиги и короткие файлы — именно там лежат команды запуска
 * и значения параметров, и именно их не хватало в ответе. Порог намеренно
 * низкий: дорогие единицы по-прежнему идут кратко, а несколько килобайт
 * никогда не решают, поместится ли ответ в окно.
 */
const SMALL_UNIT_CHARS = 6_000;
const SMALL_EXTRA = 2;

/**
 * Сколько знаков отдать описанию.
 *
 * Жёсткий потолок, потому что описание бывает впятеро длиннее исходника:
 * у корневого `package.json` текст описания — 7030 знаков, а весь файл —
 * 2215. Прежде бюджет делился пропорционально, и на исходник оставалось
 * меньше, чем на пересказ объявлений. Описанию хватает роли, остальное —
 * исходнику: он и есть ответ на вопрос «а что там написано».
 */
const DESCRIPTION_CAP = 2_000;

/** Ниже этого исходник бесполезен: обрывок кода вводит в заблуждение сильнее, чем его отсутствие. */
const MIN_SOURCE_CHARS = 1_200;

/**
 * Как бюджет единицы делится между описанием и исходником.
 *
 * Потолок описания и пол исходника конфликтуют на крошечном бюджете:
 * сложенные отдельно, они дают больше, чем выделено, и единица вылезает
 * за отведённое ей место. Поэтому пол соблюдается за счёт описания, а когда
 * не хватает и на пол — всё достаётся исходнику.
 */
function split(budget: number): { description: number; source: number } {
  const description = Math.min(DESCRIPTION_CAP, Math.floor(budget * 0.4));
  const source = budget - description;

  if (source >= MIN_SOURCE_CHARS) return { description, source };

  return {
    description: Math.max(0, budget - MIN_SOURCE_CHARS),
    source: Math.min(MIN_SOURCE_CHARS, budget),
  };
}

function renderUnit(page: CorpusPage, budget: number): { text: string; truncated: boolean } {
  const raw = page.raw ?? '';
  const description = page.text;
  const boilerplate = page.summary ? `Назначение: ${page.summary}\n` : '';

  if (!raw) {
    const text = `${boilerplate}${description}`;

    return { text: text.slice(0, budget), truncated: text.length > budget };
  }

  const { description: descriptionShare, source: sourceShare } = split(budget);

  const shown = description.slice(0, descriptionShare);
  const descriptionCut = description.length > descriptionShare;
  const source =
    raw.length <= sourceShare ? raw : `${raw.slice(0, sourceShare)}\n…[исходник обрезан]`;

  const text = [
    boilerplate,
    descriptionCut ? `${shown}\n…[описание обрезано]` : shown,
    '',
    'ИСХОДНИК:',
    '```',
    source,
    '```',
  ].join('\n');

  return { text, truncated: descriptionCut || raw.length > sourceShare };
}

function renderDetails(
  pages: CorpusPage[],
  budget: number,
  config: RagConfig,
): { text: string; truncated: string[]; shown: CorpusPage[] } {
  /**
   * К подробным добавляются мелкие единицы, даже если они не попали в первые
   * четыре. Корневой `package.json` — это три килобайта, в которых лежит
   * ответ на «как запустить», и оставлять его в кратком перечне значит снова
   * отвечать «команд не приведено». Порог мал намеренно: дорогие единицы
   * по-прежнему идут кратко.
   */
  const head = pages.slice(0, DETAILED_UNITS);
  const small = pages.slice(DETAILED_UNITS).filter((page) => {
    const size = (page.raw ?? page.text).length;

    return size > 0 && size <= SMALL_UNIT_CHARS;
  });

  const detailed = [...head, ...small].slice(0, DETAILED_UNITS + SMALL_EXTRA);
  const detailedPaths = new Set(detailed.map((page) => page.path));
  const rest = pages.filter((page) => !detailedPaths.has(page.path));

  /**
   * Бюджет делится по потребности.
   *
   * Поровну было ошибкой того же рода: манифест в 2 тыс. знаков получал срез
   * в 4.6 тыс. и шёл целиком, а исходник CLI в 5.7 тыс. обрезался ровно там,
   * где регистрируется команда. Сначала оплачиваются мелкие — им хватает
   * немного и целиком, — остаток делится между крупными.
   */
  const needs = detailed.map((page) => (page.raw ?? page.text).length + DESCRIPTION_CAP);
  const limits = allocateByNeed(needs, budget);

  const rendered = detailed.map((page, index) => ({
    path: page.path,
    ...renderUnit(page, Math.min(limits[index] ?? 0, config.maxUnitChars)),
  }));

  const details = rendered
    .map((item) => `### \`${item.path}\`\n\n${item.text}`)
    .join('\n\n---\n\n');

  const briefs = rest.map((page) => `### \`${page.path}\`\n${page.brief}`).join('\n\n');

  return {
    text: [
      'ПОДРОБНОСТИ ОТОБРАННЫХ ЕДИНИЦ:',
      '',
      details,
      briefs
        ? `\n\nКРАТКО О СВЯЗАННЫХ (упоминать можно, опираться как на код нельзя):\n\n${briefs}`
        : '',
    ].join('\n'),
    truncated: rendered.filter((item) => item.truncated).map((item) => item.path),
    shown: detailed,
  };
}

/** Сколько единиц показать подробно: остальные идут кратко. */
export function detailedPaths(pages: CorpusPage[]): string[] {
  return pages.slice(0, DETAILED_UNITS).map((page) => page.path);
}

export async function writeSingle(params: {
  state: ChatState;
  pages: CorpusPage[];
  inventory: string;
  history: ChatMessage[];
  llm: Llm;
  config: RagConfig;
  mode?: 'full' | 'short';
  emit: Emit;
}): Promise<{ truncated: string[]; text: string }> {
  params.emit({ type: 'stage', stage: 'write', note: 'Пишу ответ' });

  params.emit({ type: 'shape', kind: 'single', why: '' });

  const budget = Math.max(
    8_000,
    params.config.fastContextChars - params.inventory.length - SYSTEM.length,
  );

  const { text, truncated } = renderDetails(params.pages, budget, params.config);

  for (const page of params.pages.slice(0, DETAILED_UNITS)) {
    params.emit({
      type: 'reading',
      path: page.path,
      chars: (page.raw ?? page.text).length,
      truncated: truncated.includes(page.path),
    });
  }

  const messages: ChatMessage[] = [
    { role: 'system', content: params.mode === 'short' ? SHORT_SYSTEM : SYSTEM },
    ...params.history,
    {
      role: 'user',
      content: [
        `Вопрос: ${params.state.question}`,
        '',
        'ПЕРЕЧЕНЬ ВСЕХ ЕДИНИЦ ДОКУМЕНТАЦИИ:',
        params.inventory,
        '',
        text,
      ].join('\n'),
    },
  ];

  account(params.state, messages);

  const answer = await params.llm.stream({ model: params.config.answerModel, messages }, (delta) =>
    params.emit({ type: 'delta', text: delta }),
  );

  return { truncated, text: answer.text };
}
