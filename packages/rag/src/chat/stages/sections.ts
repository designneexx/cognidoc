import type { RagConfig } from '../../config';
import type { CorpusSource } from '../../corpus/load';
import type { CorpusPage } from '../../corpus/types';
import { extractJson } from '../../json';
import type { ChatMessage, Llm } from '../../llm';
import { allocateByNeed } from '../../retrieve/budget';
import { lexicalScores } from '../../retrieve/lexical';
import type { CorpusMap } from '../../retrieve/map';
import { sectionsSchema, type SectionsPlan } from '../../schemas/chat';
import type { Emit } from '../events';
import { account, materialPages, takePage, type ChatState } from '../state';

/**
 * Ответ по разделам — то, что прежде было отдельным режимом.
 *
 * Подключается сам, когда материал не влезает в один вызов или вопрос
 * требует развёрнутого ответа. Пишется так же, как обычный: текст идёт
 * потоком, и читатель видит последовательность, а не пустой экран на минуты.
 * Отличие только в том, что вызовов несколько, и каждый получает свой
 * материал — иначе длинный ответ упрётся в предел окна модели.
 */

const PLAN_SYSTEM = [
  'Ты методолог разбора. Тебе дают вопрос или задачу и состав материала.',
  'Построй план ответа: разделы, каждый из которых отвечает на свой вопрос.',
  '',
  'Правила:',
  '- раздел обязан отвечать на вопрос, которого не покрывает другой раздел;',
  '- порядок — от общего к частному: понятие вводится до того, как употребляется;',
  '- 3-9 разделов. Один раздел — не разбор, двенадцать — список;',
  '- queries — слова для добора материала, 1-4 на раздел. Пиши так, как это',
  '  называется в документации, а не как спрашивают;',
  '- если задача сформулирована как изменение, последний раздел отвечает,',
  '  что придётся изменить и чем это рискует.',
  '',
  'thesis — одно предложение: к какому выводу разбор должен прийти.',
].join('\n');

const WRITE_SYSTEM = [
  'Ты пишешь один раздел ответа по проекту.',
  '',
  'Тебе дают вопрос разбора, вопрос твоего раздела, уже написанное раньше',
  '(чтобы не повторяться) и материал — описания частей, их сущностей и, где есть,',
  'исходный текст файлов, проверенные против кода.',
  '',
  'ФОРМАТ РАЗДЕЛА — обязателен и проверяется:',
  'Первое предложение — СУТЬ: один-два предложения, отвечающие на вопрос раздела',
  'прямо. Без вступлений, без «в этом разделе рассмотрим». Читатель по умолчанию',
  'увидит ТОЛЬКО его, поэтому оно должно быть самодостаточным.',
  'Затем пустая строка. Затем подробности.',
  '',
  'Правила, нарушение которых делает раздел бесполезным:',
  '- отвечай на вопрос своего раздела и в первую очередь на него;',
  '- опирайся только на материал. Чего в нём нет — того ты не утверждаешь;',
  '- используй всё, что дали: команды, строки скриптов, значения параметров',
  '  приводи дословно — это самый проверяемый вид ответа;',
  '- различай, что установлено кодом, что выведено из описаний и что ты предполагаешь;',
  '- связи между частями — главное. Если A влияет на B, скажи через что:',
  '  вызов, общая возможность, общий контракт;',
  '- называй пути в обратных кавычках: читатель должен иметь возможность проверить;',
  '- не пересказывай материал списком. Объясняй, почему устроено так;',
  '- никаких вступлений и общих слов. Каждый абзац несёт факт, путь или связь;',
  '',
  'ЕСЛИ ВОПРОС ПРО ИЗМЕНЕНИЕ КОДА — раздел обязан сказать, где и что менять:',
  '- файл — в обратных кавычках, полным путём;',
  '- сущность — имя функции, класса или метода, где вносится правка;',
  '- место — строки или, если строки не видны, начало и конец участка словами',
  '  («в теле `run`, после проверки материала»);',
  '- что именно сделать и почему здесь, а не в другом месте.',
  'Общие рассуждения «нужно добавить обработку» без адреса — не ответ:',
  'читатель не сможет по нему ничего сделать. Если адреса в материале нет,',
  'так и скажи одной фразой и назови, чего не хватает.',
  '',
  '- недостаток формулируй от документации, а не от собеседника: не «вы не',
  '  предоставили» и не «в этой выборке нет», а «в документации не описано» —',
  '  и только если этого действительно нет в показанном материале;',
  '- markdown, без заголовка первого уровня: заголовок раздела уже задан.',
  '',
  'Длина — по потребности вопроса, но не больше 900 слов на раздел.',
  'Суть — не больше 250 знаков: карточка свёрнута, длинное в неё не влезет.',
].join('\n');

const RELATED_PER_HIT = 2;
const HITS_PER_QUERY = 3;

function shapeHint(): string {
  return JSON.stringify({
    thesis: 'одно предложение',
    sections: [
      { title: 'заголовок', question: 'вопрос раздела', why: 'зачем', queries: ['слова'] },
    ],
  });
}

/** Состав материала для планировщика: пути и назначение, без текста. */
function renderMaterialIndex(pages: CorpusPage[]): string {
  return pages
    .slice(0, 40)
    .map((page) => `- ${page.path} — ${page.title}: ${page.summary}`)
    .join('\n');
}

export async function planSections(params: {
  state: ChatState;
  pages: CorpusPage[];
  llm: Llm;
  config: RagConfig;
  emit: Emit;
}): Promise<SectionsPlan> {
  params.emit({ type: 'stage', stage: 'sections', note: 'Составляю план разделов' });

  const messages = [
    {
      role: 'system' as const,
      content: `${PLAN_SYSTEM}\n\nФОРМАТ ОТВЕТА: только JSON по образцу\n${shapeHint()}`,
    },
    {
      role: 'user' as const,
      content: [
        'ВОПРОС ИЛИ ЗАДАЧА:',
        params.state.question,
        '',
        'МАТЕРИАЛ:',
        renderMaterialIndex(params.pages),
      ].join('\n'),
    },
  ];

  account(params.state, messages);

  const raw = await params.llm.complete({
    model: params.config.heavyModel,
    json: true,
    messages,
  });

  const parsed = sectionsSchema.safeParse(extractJson(raw));

  /**
   * План не разобрался — разделы не пишутся. Писать без плана значит
   * вернуться к одному длинному ответу, который обрывается на пределе окна:
   * обрывок, выданный за результат, хуже честного одного вызова.
   */
  if (!parsed.success) throw new Error('план разделов не соответствует формату');

  params.emit({
    type: 'shape',
    kind: 'sections',
    why: '',
    thesis: parsed.data.thesis,
    sections: parsed.data.sections.map((section) => ({
      title: section.title,
      question: section.question,
    })),
  });

  return parsed.data;
}

/**
 * Материал раздела: своё попадание плюс всё, что уже собрано.
 *
 * Общий материал обязателен. Прежде раздел получал только попадания по своим
 * запросам и не видел того, что нашлось на первых кругах, — поэтому поздние
 * разделы выглядели хуже ранних при том же проекте. Собранное относится
 * к вопросу целиком и пригодится любому разделу.
 */
function materialOf(params: {
  section: SectionsPlan['sections'][number];
  state: ChatState;
  source: CorpusSource;
  map: CorpusMap;
}): CorpusPage[] {
  const byPath = new Map(params.source.pages.map((page) => [page.path, page]));
  const own = new Set<string>();

  for (const query of params.section.queries) {
    const hits = lexicalScores(query, params.source.pages)
      .filter((item) => item.page.kind === 'page')
      .slice(0, HITS_PER_QUERY);

    for (const hit of hits) {
      own.add(hit.page.path);
      takePage(params.state, hit.page, hit.score);

      for (const link of params.map.linksOf(hit.page.path).slice(0, RELATED_PER_HIT)) {
        const page = byPath.get(link.path);
        if (page) own.add(page.path);
      }
    }
  }

  const gathered = materialPages(params.state).filter((page) => page.kind === 'page');
  const limit = params.state.maxSectionPages;

  return [
    ...gathered.filter((page) => own.has(page.path)),
    ...gathered.filter((page) => !own.has(page.path)),
  ].slice(0, limit);
}

/**
 * Материал раздела: описание и исходник.
 *
 * Исходник нужен и здесь, и по той же причине: раздел отвечает на вопрос,
 * которого нет в пересказе. Описание говорит «здесь команды запуска»,
 * а сами команды лежат в тексте файла. Пропорция та же, что в одиночном
 * ответе: пересказ задаёт роль, исходник даёт факт.
 */
/**
 * Сколько знаков отдать описанию в разделе. Тот же потолок, что в одиночном
 * ответе: описание бывает впятеро длиннее исходника, а факт лежит в исходнике.
 */
const DESCRIPTION_CAP = 2_000;

function renderSectionMaterial(
  pages: CorpusPage[],
  budget: number,
  config: RagConfig,
): {
  text: string;
  truncated: string[];
} {
  /**
   * Бюджет по потребности, а не поровну — по той же причине, что в одиночном
   * ответе: манифест в два килобайта и модуль в пятнадцать не должны получать
   * одинаковый срез, иначе мелкому не хватит его же короткого текста.
   */
  const needs = pages.map((page) => (page.raw ?? page.text).length + DESCRIPTION_CAP);
  const limits = allocateByNeed(needs, budget);

  const rendered = pages.map((page, index) => {
    const raw = page.raw ?? '';
    const description = page.text;
    const limit = Math.min(limits[index] ?? 0, config.maxUnitChars);

    if (!raw) {
      return {
        path: page.path,
        text: description.slice(0, limit),
        truncated: description.length > limit,
      };
    }

    const descriptionShare = Math.min(DESCRIPTION_CAP, Math.floor(limit * 0.4));
    const sourceShare = limit - descriptionShare;
    const source =
      raw.length <= sourceShare ? raw : `${raw.slice(0, sourceShare)}\n…[исходник обрезан]`;

    return {
      path: page.path,
      text: [
        page.summary ? `Назначение: ${page.summary}\n` : '',
        description.length > descriptionShare
          ? `${description.slice(0, descriptionShare)}\n…[описание обрезано]`
          : description,
        '',
        'ИСХОДНИК:',
        '```',
        source,
        '```',
      ].join('\n'),
      truncated: description.length > descriptionShare || raw.length > sourceShare,
    };
  });

  return {
    text: rendered.map((item) => `### \`${item.path}\`\n\n${item.text}`).join('\n\n---\n\n'),
    truncated: rendered.filter((item) => item.truncated).map((item) => item.path),
  };
}

function previousText(written: { title: string; tail: string }[]): string {
  if (written.length === 0) return 'Это первый раздел.';

  return [
    'УЖЕ НАПИСАНО (не повторяйся, опирайся на введённые понятия):',
    ...written.map((item) => `## ${item.title}\n…${item.tail}`),
  ].join('\n\n');
}

/**
 * Где кончается суть.
 *
 * Модель пишет раздел по формату: первое предложение-выжимка, пустая строка,
 * подробности. Но полагаться на послушность нельзя, поэтому граница ищется
 * по трём признакам по очереди: пустая строка, конец первого предложения,
 * предел длины. Первые два — замысел, третий — страховка: без него раздел
 * без пустой строки ушёл бы в карточку целиком и она развернулась бы.
 */
const SUMMARY_LIMIT = 320;

export function splitSummary(text: string): { summary: string; body: string } {
  const trimmed = text.trim();
  if (trimmed.length === 0) return { summary: '', body: '' };

  const blank = trimmed.indexOf('\n\n');
  if (blank > 0 && blank <= SUMMARY_LIMIT) {
    return {
      summary: trimmed.slice(0, blank).trim(),
      body: trimmed.slice(blank).trim(),
    };
  }

  // Пустой строки нет: берём первое предложение, если оно не гигантское.
  const sentence = /^.{20,}?[.!?](?=\s|$)/s.exec(trimmed);
  if (sentence && sentence[0].length <= SUMMARY_LIMIT) {
    return {
      summary: sentence[0].trim(),
      body: trimmed.slice(sentence[0].length).trim(),
    };
  }

  if (trimmed.length <= SUMMARY_LIMIT) return { summary: trimmed, body: '' };

  const cut = trimmed.slice(0, SUMMARY_LIMIT);
  const space = cut.lastIndexOf(' ');

  return {
    summary: `${space > SUMMARY_LIMIT * 0.6 ? cut.slice(0, space) : cut}…`,
    body: trimmed,
  };
}

export async function writeSections(params: {
  plan: SectionsPlan;
  state: ChatState;
  source: CorpusSource;
  map: CorpusMap;
  llm: Llm;
  config: RagConfig;
  emit: Emit;
  alive: () => boolean;
}): Promise<string[]> {
  const written: { title: string; tail: string }[] = [];
  const sources = new Set<string>();
  const budget = Math.max(4_000, params.config.contextCharBudget / 2);

  for (const [index, section] of params.plan.sections.entries()) {
    if (!params.alive()) break;

    params.emit({ type: 'section', index, title: section.title, phase: 'start' });
    params.emit({
      type: 'stage',
      stage: 'write',
      note: `Пишу раздел ${index + 1} из ${params.plan.sections.length}: ${section.title}`,
    });

    const pages = materialOf({
      section,
      state: params.state,
      source: params.source,
      map: params.map,
    });
    const { text, truncated } = renderSectionMaterial(pages, budget, params.config);

    for (const page of pages.slice(0, 6)) {
      params.emit({
        type: 'reading',
        path: page.path,
        chars: page.text.length,
        truncated: truncated.includes(page.path),
      });
    }

    const messages: ChatMessage[] = [
      { role: 'system', content: WRITE_SYSTEM },
      {
        role: 'user',
        content: [
          `ВОПРОС РАЗБОРА: ${params.state.question}`,
          `ЧТО УСТАНАВЛИВАЕТ РАЗБОР: ${params.plan.thesis}`,
          '',
          `РАЗДЕЛ: ${section.title}`,
          `ВОПРОС РАЗДЕЛА: ${section.question}`,
          section.why ? `ЗАЧЕМ: ${section.why}` : '',
          '',
          previousText(written),
          '',
          'МАТЕРИАЛ:',
          '',
          text,
        ]
          .filter(Boolean)
          .join('\n'),
      },
    ];

    account(params.state, messages);

    /**
     * Поток идёт в состояние как есть, но суть отделяется на лету.
     *
     * Как только первый абзац закрыт, отдаём `section-summary`: карточка
     * раздела показывает выжимку сразу, не дожидаясь конца раздела. Без
     * этого читатель ждал бы весь текст — а он и есть то, что сворачивается.
     */
    let accumulated = '';
    let summarySent = false;

    const answer = await params.llm.stream(
      { model: params.config.heavyModel, messages },
      (delta) => {
        accumulated += delta;
        params.emit({ type: 'delta', text: delta, section: index });

        if (summarySent) return;

        const split = splitSummary(accumulated);
        // Первый абзац закрыт — выжимка готова, тело уже началось.
        if (split.body.length > 0 || accumulated.length > SUMMARY_LIMIT) {
          summarySent = true;
          params.emit({ type: 'section-summary', index, summary: split.summary });
        }
      },
    );

    const split = splitSummary(answer.text);

    if (!summarySent && split.summary) {
      params.emit({ type: 'section-summary', index, summary: split.summary });
    }

    params.emit({
      type: 'section-done',
      index,
      title: section.title,
      summary: split.summary,
      body: split.body || split.summary,
    });
    params.emit({ type: 'section', index, title: section.title, phase: 'end' });

    for (const page of pages) sources.add(page.path);
    written.push({ title: section.title, tail: tailOf(answer.text) });
  }

  return [...sources];
}

/** Хвост раздела: следующему нужно знать, о чём уже сказано. */
function tailOf(text: string, limit = 700): string {
  const flat = text.trim();

  return flat.length <= limit ? flat : `…${flat.slice(flat.length - limit)}`;
}
