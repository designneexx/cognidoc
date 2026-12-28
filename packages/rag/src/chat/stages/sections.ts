import type { RagConfig } from '../../config';
import { isTestPath, type CorpusSource } from '../../corpus/load';
import { readingSource, sourceNotice } from '../../corpus/source';
import type { CorpusPage } from '../../corpus/types';
import { extractJson } from '../../json';
import { IncompleteResponseError, type ChatMessage, type Llm } from '../../llm';
import { renderSourceExcerpt } from '../../research/excerpts';
import { allocateByNeed, truncate } from '../../retrieve/budget';
import { lexicalScores } from '../../retrieve/lexical';
import type { CorpusMap } from '../../retrieve/map';
import { sectionsSchema, type SectionsPlan } from '../../schemas/chat';
import { CITATION_RULE, Citations, pageBlock, type CitationBlock } from '../citations';
import { reviewDiagnosis } from '../diagnosis';
import type { Emit } from '../events';
import { renderLedger, sourceLedger, type SourceLedger } from '../ledger';
import { account, materialPages, pinPage, takePage, type ChatState } from '../state';
import { contextMessages, promptQuestion } from './budget';
import {
  GAP_CLOSE,
  GAP_OPEN,
  nextRepair,
  repairResult,
  unshown,
  SUPPLEMENT_SHORTENED,
  visibleLength,
  withSupplement,
} from './repair';
import type { WrittenSection } from './summary';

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
  'Если в блоке «УЖЕ НАПИСАНО» сказано «Это первый раздел», начни ответ отдельной',
  'строкой «💡 Коротко: ...» — одним предложением с главным выводом разбора.',
  'Затем продолжай формат раздела ниже без иных изменений.',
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
  '- «входящих связей не найдено» — результат разбора, а не доказательство, что',
  '  сущность не используется: публичная сущность может вызываться только снаружи;',
  '- если исходник помечен «НЕДОСТУПЕН» или «ПУСТ» — это состояние чтения, а не',
  '  вывод о проекте: скажи об этом прямо, но не выдавай сбой за отсутствие кода;',
  '- у каждого раздела свой набор единиц. Строка «НЕ ПРИВЕДЁН В ЭТОМ РАЗДЕЛЕ»',
  '  относится только к этому разделу: не говори, что кода нет или он недоступен,',
  '  если в предыдущих разделах он был разобран, и не называй недоступным приведённое;',
  '- строка «В РАЗБОРЕ ЕСТЬ ИСХОДНИК» — про весь разбор: этот файл доступен,',
  '  возможно в другом разделе. «В РАЗБОРЕ НЕТ ИСХОДНИКА» — про сбой чтения;',
  '- не восстанавливай связи, которых нет в твоём материале, и не утверждай',
  '  «исходник недоступен» о том, чего ты просто не видишь в этом разделе;',
  '- связи между частями — главное. Если A влияет на B, скажи через что:',
  '  вызов, общая возможность, общий контракт;',
  CITATION_RULE,
  '- в «УЖЕ НАПИСАНО» перечислены суть прежних разделов и их единицы: не повторяй',
  '  это и не называй отсутствующим то, что там уже разобрано; добавляй новое;',
  '- включай только важные пояснения; списки используй, когда они делают несколько',
  '  пунктов яснее;',
  '- никаких вступлений и заключений; каждый абзац несёт факт, путь или связь;',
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
  '  предоставили», а «в исследованных файлах пока не установлено» —',
  '  и только если этого действительно нет в показанном материале. Выборка не доказывает отсутствие во всём проекте;',
  '- markdown, без заголовка первого уровня: заголовок раздела уже задан.',
  '',
  'Длина — по потребности вопроса: сначала суть, затем только важные детали.',
  'Не больше 900 слов на раздел. Суть — не больше 250 знаков: карточка свёрнута, длинное в неё не влезет.',
  '',
  'ЕСЛИ В МАТЕРИАЛЕ НЕ ХВАТАЕТ КОДА — не описывай нехватку прозой, а в самом конце',
  'текста добавь блок:',
  GAP_OPEN,
  'src/файл.ts:120-160',
  GAP_CLOSE,
  'Блок читается с диска, и раздел переписывается с этими строками. Поэтому фразы',
  '«тело не приведено», «содержимое не показано», «этих тестов нет в материале»',
  'бесполезны: их место — этот блок. Путь бери только из перечня единиц, строки —',
  'точным диапазоном. До шести небольших участков за раз. Не повторяй уже полученные участки. Если приведённого достаточно — блока нет.',
].join('\n');

const RELATED_PER_HIT = 2;
/** Сколько попаданий брать по одному запросу: обычный раздел и тестовый. */
const HITS_PER_QUERY = 3;
const TEST_HITS_PER_QUERY = 5;

/** Слова тестового раздела: перечисление проверок требует больше единиц, чем вывод. */
const TEST_WORDS = ['тест', 'test', 'spec', 'фикстур'];

/** Насколько расширить окно раздела, который говорит о тестах. */
const TEST_SECTION_BONUS = 3;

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

/** Разбор плана: битый ответ модели — не исключение, а повод отступить к запасу. */
function readPlan(raw: string): unknown {
  try {
    return extractJson(raw);
  } catch {
    return undefined;
  }
}

export async function planSections(params: {
  state: ChatState;
  pages: CorpusPage[];
  llm: Llm;
  config: RagConfig;
  emit: Emit;
  /**
   * Разделы обязательны, и план — не повод отменить ответ.
   *
   * Это для режима, где разделы обещаны всегда: разбор плана сорвался,
   * и один раздел по самому вопросу лучше ошибки на весь ответ.
   */
  fallback?: boolean;
}): Promise<SectionsPlan> {
  params.emit({ type: 'stage', stage: 'sections', note: 'Составляю план разделов' });

  const messages = contextMessages({
    system: `${PLAN_SYSTEM}\n\nФОРМАТ ОТВЕТА: только JSON по образцу\n${shapeHint()}`,
    question: `ВОПРОС ИЛИ ЗАДАЧА:\n${promptQuestion(params.state)}`,
    blocks: [{ heading: 'МАТЕРИАЛ:', text: renderMaterialIndex(params.pages) }],
    config: params.config,
    model: params.config.heavyModel,
  });

  account(params.state, messages);

  const raw = await params.llm.complete({
    model: params.config.heavyModel,
    json: true,
    messages,
  });

  const parsed = sectionsSchema.safeParse(readPlan(raw));

  /**
   * План не разобрался — разделы не пишутся. Писать без плана значит
   * вернуться к одному длинному ответу, который обрывается на пределе окна:
   * обрывок, выданный за результат, хуже честного одного вызова.
   */
  if (!parsed.success) {
    if (!params.fallback) throw new Error('план разделов не соответствует формату');

    params.emit({
      type: 'stage',
      stage: 'sections',
      note: 'План не разобрался — пишу один раздел по вопросу',
    });

    return {
      thesis: params.state.question,
      sections: [
        {
          title: 'Ответ',
          question: params.state.question,
          why: '',
          queries: [params.state.ask],
        },
      ],
    };
  }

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
export function materialOf(params: {
  section: SectionsPlan['sections'][number];
  state: ChatState;
  source: CorpusSource;
  map: CorpusMap;
}): CorpusPage[] {
  const byPath = new Map(params.source.pages.map((page) => [page.path, page]));
  const own = new Set<string>();

  /**
   * Тестовому разделу нужно больше единиц.
   *
   * Вопрос «какие тесты это проверяют» отвечается перечислением файлов, а не
   * выводом: пяти страниц хватало на два теста, и раздел писал, что остальных
   * в материалах нет. Поэтому тестовый раздел и находит, и берёт больше —
   * иначе расширенное окно осталось бы пустым.
   */
  const about = `${params.section.title} ${params.section.question}`.toLowerCase();
  const testByWords = TEST_WORDS.some((word) => about.includes(word));
  const perQuery = testByWords ? TEST_HITS_PER_QUERY : HITS_PER_QUERY;

  for (const query of params.section.queries) {
    const hits = lexicalScores(query, params.source.pages)
      .filter((item) => item.page.kind === 'page')
      .slice(0, perQuery);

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

  const isTestSection = testByWords || [...own].some((path) => isTestPath(path));
  const limit = params.state.maxSectionPages + (isTestSection ? TEST_SECTION_BONUS : 0);

  /**
   * Закреплённые идут первыми и всегда.
   *
   * Это единицы, названные в самом вопросе. Раздел, у которого свои попадания
   * заняли весь лимит, не видел их — и писал «исходник недоступен» о том, что
   * уже разобрано. Потолок остаётся прежним: закреплённые лишь меняют состав.
   */
  const pinned = [...params.state.pinned]
    .map((path) => byPath.get(path))
    .filter((page): page is CorpusPage => page !== undefined && page.kind === 'page');

  const rest = [
    ...gathered.filter((page) => own.has(page.path)),
    ...gathered.filter((page) => !own.has(page.path)),
  ].filter((page) => !params.state.pinned.has(page.path));

  return [...pinned, ...rest].slice(0, Math.max(limit, pinned.length));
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

/**
 * Что именно приведено в разделе.
 *
 * Раздел — отдельный вызов со своим набором единиц, и отсутствие исходника
 * в нём модель трактовала как отсутствие кода в проекте. Строка отделяет
 * «не приведено здесь» от «недоступно вообще»: первое — свойство раздела,
 * второе — сбой чтения, и только о нём можно сказать читателю.
 */
function availabilityOf(rendered: { path: string; hasSource: boolean }[]): string {
  const withSource = rendered.filter((item) => item.hasSource).map((item) => item.path);
  const withoutSource = rendered.filter((item) => !item.hasSource).map((item) => item.path);

  return [
    withSource.length > 0 ? `ИСХОДНИК ПРИВЕДЁН: ${withSource.join(', ')}` : '',
    withoutSource.length > 0
      ? `ИСХОДНИК НЕ ПРИВЕДЁН В ЭТОМ РАЗДЕЛЕ: ${withoutSource.join(', ')}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export function renderSectionMaterial(
  pages: CorpusPage[],
  budget: number,
  config: RagConfig,
  ledger?: SourceLedger,
  question = '',
  citations = new Citations(),
  proofs?: CitationBlock[],
): {
  text: string;
  truncated: string[];
} {
  /**
   * Бюджет по потребности, а не поровну — по той же причине, что в одиночном
   * ответе: манифест в два килобайта и модуль в пятнадцать не должны получать
   * одинаковый срез, иначе мелкому не хватит его же короткого текста.
   */
  const needs = pages.map((page) => (page.raw || page.text).length + DESCRIPTION_CAP);
  const ledgerText = ledger ? truncate(renderLedger(ledger), Math.floor(budget / 6)) : '';
  const wrappers = pages.reduce((total, page) => total + page.path.length * 2 + 40, 200);
  const limits = allocateByNeed(needs, Math.max(0, budget - ledgerText.length - wrappers));

  const rendered = pages.map((page, index) => {
    const raw = page.raw ?? '';
    const description = page.text;
    const limit = Math.min(limits[index] ?? 0, config.maxUnitChars);

    if (!raw) {
      const text = [
        page.summary ? `Назначение: ${page.summary}\n` : '',
        sourceNotice(page.path, page.rawState),
        description,
      ]
        .filter(Boolean)
        .join('\n');

      return {
        path: page.path,
        text: text.slice(0, limit),
        truncated: text.length > limit,
        hasSource: false,
      };
    }

    const summary = page.summary
      ? `Назначение: ${truncate(page.summary, Math.min(1000, Math.floor(limit / 10)))}\n`
      : '';
    const bodyLimit = Math.max(0, limit - summary.length - 80);
    const descriptionShare = Math.min(
      DESCRIPTION_CAP,
      Math.max(Math.floor(bodyLimit * 0.4), page.nodeEvidence ? bodyLimit - raw.length : 0),
    );
    const sourceShare = bodyLimit - descriptionShare;
    const source =
      raw.length <= sourceShare ? raw : renderSourceExcerpt(raw, sourceShare, question);

    return {
      path: page.path,
      source,
      text: truncate(
        [
          summary,
          description.length > descriptionShare
            ? `${description.slice(0, descriptionShare)}\n…[описание обрезано]`
            : description,
          '',
          'ИСХОДНИК:',
          '```',
          source,
          '```',
        ].join('\n'),
        limit,
      ),
      truncated: description.length > descriptionShare || raw.length > sourceShare,
      hasSource: true,
    };
  });

  const availability = availabilityOf(rendered);

  return {
    text: truncate(
      [
        /**
         * Реестр разбора идёт первым: он отвечает на «есть ли это вообще»,
         * и только потом читатель видит, что есть в этом разделе.
         */
        ledgerText,
        availability,
        rendered
          .map((item, index) => {
            const block = `### \`${item.path}\` ${citations.label(item.path)}\n\n${item.text}`;
            if (item.text.trim()) proofs?.push(pageBlock(pages[index]!, block, item.source));
            return block;
          })
          .join('\n\n---\n\n'),
      ]
        .filter(Boolean)
        .join('\n\n'),
      budget,
    ),
    truncated: rendered.filter((item) => item.truncated).map((item) => item.path),
  };
}

type PreviousSection = Pick<WrittenSection, 'title' | 'summary' | 'paths'>;

/**
 * Что уже сказано.
 *
 * Прежде следующему разделу отдавался хвост предыдущего — то есть вывод без
 * начала. Раздел не видел, о чём уже сказано, и повторял это своими словами,
 * а иногда и объявлял те же сведения отсутствующими. Суть и перечень единиц
 * дают ровно то, что нужно: что покрыто и на чём.
 */
function previousText(written: PreviousSection[]): string {
  if (written.length === 0) return 'Это первый раздел.';

  const items = written.map((item) =>
    [
      `## ${item.title}`,
      item.summary ? `Суть: ${item.summary}` : '',
      item.paths.length > 0 ? `Единицы: ${item.paths.join(', ')}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  );

  return [
    'УЖЕ НАПИСАНО (это уже сказано — не повторяй и не называй эти сведения отсутствующими):',
    ...items,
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

/**
 * Сколько раз раздел переписывается после заявки на недостающий код.
 *
 * Три — включая первую попытку: одной дочитки обычно хватает, вторая
 * страхует неточный диапазон. Дальше растёт только время ожидания.
 */
const MAX_ATTEMPTS = 3;

/** Первая попытка идёт потоком; починки — без него: черновик уже показан. */
async function streamSection(params: {
  messages: ChatMessage[];
  llm: Llm;
  model: string;
  emit: Emit;
  index: number;
}): Promise<{ text: string; incomplete: boolean }> {
  let accumulated = '';
  let shown = 0;
  let summarySent = false;

  const answer = await params.llm.stream(
    { model: params.model, messages: params.messages },
    (delta) => {
      accumulated += delta;

      // Служебный блок не для читателя: хвост, который может оказаться его
      // началом, придерживается до следующего куска.
      const visible = accumulated.slice(0, visibleLength(accumulated));
      if (visible.length > shown) {
        params.emit({ type: 'delta', text: visible.slice(shown), section: params.index });
        shown = visible.length;
      }

      if (summarySent) return;

      const split = splitSummary(visible);
      if (split.body.length > 0 || visible.length > SUMMARY_LIMIT) {
        summarySent = true;
        params.emit({ type: 'section-summary', index: params.index, summary: split.summary });
      }
    },
  );

  // Придержанный хвост отдаётся после потока: короткий раздел иначе не показал
  // бы ни одного символа, пока маркер не будет исключён окончательно.
  const tail = answer.text.slice(0, visibleLength(answer.text));
  if (tail.length > shown) {
    params.emit({ type: 'delta', text: tail.slice(shown), section: params.index });
  }

  return { text: answer.text, incomplete: answer.stop === 'length' };
}

/**
 * Текст раздела с починкой по заявке.
 *
 * Раздел сам называет адрес, которого ему не хватило. Адрес проверяется по
 * корпусу и файлу, участок читается с диска, раздел переписывается. Пустое
 * место вместо тела метода перестаёт быть тупиком — и остаётся в пределах
 * трёх попыток, о которых договорились.
 */
async function writeSectionText(params: {
  messages: ChatMessage[];
  source: CorpusSource;
  state: ChatState;
  llm: Llm;
  config: RagConfig;
  emit: Emit;
  index: number;
  present: string[];
  citations: Citations;
  alive: () => boolean;
}) {
  let incomplete = false;
  const reasons = new Set<string>();
  let text = '';
  let supplement = '';
  let latest = '';
  let draft = '';
  const present = new Set(params.present);
  const proofs: CitationBlock[] = [];

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (!params.alive()) break;

    let shown = '';
    const messages = withSupplement(params.messages, supplement, draft, {
      shown: (value) => {
        shown = value;
      },
      config: params.config,
      model: params.config.heavyModel,
      question: promptQuestion(params.state),
    });
    account(params.state, messages);

    try {
      if (attempt === 0) {
        ({ text, incomplete } = await streamSection({
          messages,
          llm: params.llm,
          model: params.config.heavyModel,
          emit: params.emit,
          index: params.index,
        }));
      } else {
        text = await params.llm.complete({ model: params.config.heavyModel, messages });
        params.citations.local(proofs, shown);
        if (!shown.startsWith(latest)) {
          reasons.add(SUPPLEMENT_SHORTENED);
          unshown(params.citations, proofs, shown);
        }
        incomplete = false;
      }
    } catch (error) {
      if (!(error instanceof IncompleteResponseError)) throw error;
      unshown(params.citations, proofs, '');
      incomplete = true;
      break;
    }

    const repair = nextRepair({
      text,
      source: params.source,
      present,
      proofs,
      reasons,
      canRead: attempt + 1 < MAX_ATTEMPTS,
      citations: params.citations,
    });
    text = repair.body;
    const { resolved } = repair;
    if (!resolved) break;

    for (const path of resolved.paths) {
      present.add(path);
      // Дочитанное одним разделом остаётся всем следующим: факт, найденный
      // один раз, не должен снова считаться отсутствующим в соседнем разделе.
      pinPage(params.state, path);
    }

    params.emit({
      type: 'stage',
      stage: 'write',
      note: `Дочитываю для раздела: ${resolved.paths.join(', ')}`,
    });

    latest = resolved.text;
    supplement = [latest, supplement].filter(Boolean).join('\n\n');
    draft = text;
  }

  return { text, ...repairResult(params.citations, reasons, incomplete) };
}

export async function writeSections(params: {
  plan: SectionsPlan;
  citations?: Citations;
  state: ChatState;
  source: CorpusSource;
  map: CorpusMap;
  llm: Llm;
  config: RagConfig;
  emit: Emit;
  alive: () => boolean;
}): Promise<{ sources: string[]; sections: WrittenSection[]; incomplete: boolean }> {
  const written: WrittenSection[] = [];
  const citations = params.citations ?? new Citations();
  const sources = new Set<string>();
  let incomplete = false;
  // Половина безопасного бюджета на раздел: остальное уходит в предыдущие
  // разделы и в системную установку. Нижнего порога в 4 000 нет: на маленьком
  // окне он сам выводил раздел за предел, и запрос отвергался целиком.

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

    /**
     * Реестр считается по всему собранному, а не по набору раздела: он отвечает
     * на «есть ли это в разборе вообще», и именно этого не знал раздел.
     */
    const ledger = sourceLedger(materialPages(params.state));
    const proofs: CitationBlock[] = [];
    let truncated: string[] = [];
    const question = promptQuestion(params.state);
    const messages = contextMessages({
      system: WRITE_SYSTEM,
      question: `ВОПРОС РАЗБОРА: ${question}\nРАЗДЕЛ: ${section.title}\nВОПРОС РАЗДЕЛА: ${section.question}`,
      config: params.config,
      model: params.config.heavyModel,
      blocks: [
        { heading: 'ЧТО УСТАНАВЛИВАЕТ РАЗБОР:', text: params.plan.thesis },
        { heading: 'ЗАЧЕМ:', text: section.why ?? '' },
        { heading: 'ПРЕДЫДУЩИЕ РАЗДЕЛЫ:', text: previousText(written) },
        {
          heading: 'МАТЕРИАЛ:',
          text: pages.map((page) => page.raw || page.text).join('\n'),
          shown: (text) => citations.local(proofs, text),
          render: (limit) => {
            proofs.length = 0;
            const material = renderSectionMaterial(
              pages,
              limit,
              params.config,
              ledger,
              `${question} ${section.question}`,
              citations,
              proofs,
            );
            truncated = material.truncated;
            return material.text;
          },
        },
      ],
    });

    for (const page of pages.slice(0, 6)) {
      params.emit({
        type: 'reading',
        path: page.path,
        chars: (page.raw || page.text).length,
        truncated: truncated.includes(page.path),
        source: readingSource(page),
      });
    }

    const answer = await writeSectionText({
      messages,
      citations,
      source: params.source,
      state: params.state,
      llm: params.llm,
      config: params.config,
      emit: params.emit,
      index,
      present: pages.map((page) => page.path),
      alive: params.alive,
    });

    const checked = citations.check(answer.text);
    const heading = citations.check(section.title);
    const title = heading.text;
    const body = checked.text;
    const { summary } = splitSummary(body);

    // Суть уточняется по итоговому тексту: первая попытка могла не содержать
    // дочитанных строк, а карточка обязана показывать последнюю версию.
    if (summary) {
      params.emit({ type: 'section-summary', index, summary });
    }

    params.emit({
      type: 'section-done',
      index,
      title,
      summary,
      body,
    });
    params.emit({ type: 'section', index, title, phase: 'end' });

    const final = await reviewDiagnosis({
      text: checked.text,
      source: params.source,
      question,
      citations,
      config: params.config,
      llm: params.llm,
      emit: params.emit,
      account: (messages) => account(params.state, messages),
    });
    incomplete ||= answer.incomplete || checked.rejected || heading.rejected || final.rejected;

    for (const page of pages) sources.add(page.path);
    written.push({
      index,
      title,
      question: section.question,
      summary,
      body,
      paths: pages.map((page) => page.path),
    });
  }

  return { sources: [...sources], sections: written, incomplete };
}
