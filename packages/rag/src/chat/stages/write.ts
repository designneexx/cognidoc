import type { RagConfig } from '../../config';
import type { CorpusSource } from '../../corpus/load';
import { readingSource, sourceNotice } from '../../corpus/source';
import type { CorpusPage } from '../../corpus/types';
import { IncompleteResponseError, type ChatMessage, type Llm } from '../../llm';
import { renderSourceExcerpt } from '../../research/excerpts';
import { allocateByNeed, truncate } from '../../retrieve/budget';
import { CITATION_RULE, Citations, pageBlock, type CitationBlock } from '../citations';
import { reviewDiagnosis } from '../diagnosis';
import type { Emit } from '../events';
import { account, type ChatState } from '../state';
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
import { renderResearchEvidence, researchEvidenceSize } from './researchEvidence';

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

const AUTHORING_POLICY = [
  'По просьбе написать документацию, инструкцию, README, SKILL.md или пример кода',
  'верни готовый текст прямо в ответе. Для подготовки текста переход в Планировщик не нужен.',
  'Если запрошены материалы для нескольких пакетов, подготовь материал для каждого:',
  'сохрани названные пакеты и запрошенный формат, не заменяй результат советом продолжить исследование.',
  'Конкретные факты проверяй по материалам; недостающие сведения уточняй через блок дочитывания.',
  'Направляй в Планировщик правок, только если пользователь просит применить изменения,',
  'создать, сохранить или удалить файлы в репозитории. Само чтение кода для подготовки ответа',
  'не требует Планировщика. Не утверждай, что файлы записаны или изменения применены.',
].join('\n');

const SYSTEM = [
  'Ты — Вики, помощник по этому проекту. Ты рассказываешь, как всё устроено.',
  'Тебе дают ПЕРЕЧЕНЬ исследованных единиц документации, ПОДРОБНОСТИ с описаниями',
  'и, где есть, ИСХОДНЫЙ ТЕКСТ файлов.',
  '',
  'КАК ОТВЕЧАТЬ:',
  '- простым языком. Читатель может быть новым человеком в проекте и не обязан',
  '  знать внутренние термины. Если термин нужен — объясни его в скобках одним',
  '  словом, а не предполагай, что он знаком;',
  '- дружелюбно и по делу. Без снисходительности и без «как вы знаете»;',
  '- приводи пример только когда он действительно проясняет ответ;',
  '- называй важные сущности, пути и точные значения из исходника; раскрывай',
  '  внутреннее устройство, только когда оно нужно для ответа или явно запрошено;',
  '- поясняй причину решения, только если она подтверждается документацией;',
  '',
  AUTHORING_POLICY,
  '',
  'Отвечай по тому, что тебе дали, и используй всё, что дали.',
  'Если в исходнике есть команда, строка скрипта, значение параметра — приводи их',
  'дословно: это самый проверяемый вид ответа.',
  '',
  'Если для ответа не хватает конкретного кода — не описывай нехватку прозой,',
  'а в самом конце добавь блок:',
  GAP_OPEN,
  'src/файл.ts:120-160',
  GAP_CLOSE,
  'Только пути из перечня единиц и до шести небольших точных диапазонов. Запрашивай только новые строки, не повторяй уже переданные фрагменты. Блок будет прочитан,',
  'и ответ переписан с этими строками. Фразы «тело не приведено», «содержимое',
  'не показано» бесполезны — их место занимает блок.',
  '',
  'ФОРМАТ: первое предложение — прямой ответ на вопрос, без вступления.',
  'Резюме будет показано отдельно: не вставляй в тело блок «Коротко» или отдельную сводку.',
  'Затем — только важные пояснения, которые добавляют новую информацию; не',
  'повторяй одну мысль разными словами. Структурируй ответ списком, если так',
  'несколько важных пунктов яснее, чем абзац.',
  '',
  'Ограничения формулируй от документации, а не от собеседника:',
  '  плохо: «вы не предоставили», «в этой выборке нет», «данные не были переданы»;',
  '  хорошо: «в исследованных файлах параметр пока не найден» — и только если',
  '  его действительно нет ни в описаниях, ни в показанных исходниках.',
  'Если исходник помечен «НЕДОСТУПЕН» или «ПУСТ» — это состояние чтения, а не факт',
  'о проекте: скажи об этом прямо, но не выдавай сбой за отсутствие кода.',
  'Перечень ограничен текущим исследованием. По нему нельзя утверждать отсутствие кода или поведения во всём проекте.',
  'Краткое описание можно упомянуть, но опираться на него как на разобранный код нельзя.',
  '«Входящих связей не найдено» — результат разбора, а не доказательство неиспользования:',
  'публичная сущность может вызываться только внешними потребителями.',
  'Не достраивай по общим соображениям о программировании.',
  '',
  'Обычно достаточно 3–7 коротких абзацев или компактного списка: ответ должен быстро читаться',
  'и раскрывать важные условия, связи и ограничения. На простой вопрос отвечай короче;',
  'не растягивай ответ ради объёма. Явно запрошенные формат и полнота результата важнее обычной краткости:',
  'готовые документы и несколько материалов не сокращай до общего обзора.',
  CITATION_RULE,
  'Отвечай по-русски, markdown-ом.',
].join('\n');

const SHORT_SYSTEM = [
  'Ты — Вики, помощник по документации этого проекта.',
  AUTHORING_POLICY,
  'Резюме показывается отдельно: не вставляй в ответ блок «Коротко» или отдельную сводку.',
  'Ответь прямо на вопрос, сухо и по делу, без вступления и воды.',
  'Используй только предоставленные материалы; не додумывай отсутствующие факты.',
  'Если исходник помечен недоступным — это сбой чтения, а не отсутствие кода; скажи об этом.',
  'Если нужен конкретный код, которого нет — допиши в конце блок:',
  GAP_OPEN,
  'src/файл.ts:120-160',
  GAP_CLOSE,
  'Блок будет прочитан, и ответ переписан. Краткость — не повод остановиться на «не прочитано».',
  'Не пиши вместо блока «не показано», «тела нет»: назови путь в блоке — его прочтут.',
  'Обычно достаточно одного-двух предложений. Не составляй разделы и списки, если без них можно ответить.',
  'Если явно запрошены готовые документы или несколько материалов, сохрани их формат и полноту.',
  CITATION_RULE,
  'Отвечай по-русски, markdown-ом.',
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
function split(budget: number, sourceLength?: number): { description: number; source: number } {
  const description = Math.min(DESCRIPTION_CAP, Math.floor(budget * 0.4));
  const source = budget - description;

  // У небольшого узла исходник целиком умещается, а свидетельства бывают длиннее кода.
  if (sourceLength !== undefined && sourceLength <= source)
    return { description: Math.min(DESCRIPTION_CAP, budget - sourceLength), source: sourceLength };
  if (source >= MIN_SOURCE_CHARS) return { description, source };

  return {
    description: Math.max(0, budget - MIN_SOURCE_CHARS),
    source: Math.min(MIN_SOURCE_CHARS, budget),
  };
}

function renderUnit(
  page: CorpusPage,
  budget: number,
  question: string,
): { text: string; truncated: boolean; sourceComplete: boolean; source?: string } {
  const raw = page.raw ?? '';
  const description = page.text;
  const boilerplate = page.summary
    ? `Назначение: ${truncate(page.summary, Math.min(1000, Math.floor(budget / 10)))}\n`
    : '';
  const notice = sourceNotice(page.path, page.rawState);

  if (!raw) {
    const text = [boilerplate, notice, description].filter(Boolean).join('\n');

    return { text: text.slice(0, budget), truncated: text.length > budget, sourceComplete: false };
  }

  const { description: descriptionShare, source: sourceShare } = split(
    Math.max(0, budget - boilerplate.length - 80),
    page.nodeEvidence ? raw.length : undefined,
  );

  const shown = description.slice(0, descriptionShare);
  const descriptionCut = description.length > descriptionShare;
  const source = raw.length <= sourceShare ? raw : renderSourceExcerpt(raw, sourceShare, question);

  const text = [
    boilerplate,
    descriptionCut ? `${shown}\n…[описание обрезано]` : shown,
    '',
    'ИСХОДНИК:',
    '```',
    source,
    '```',
  ].join('\n');

  return {
    text: truncate(text, budget),
    source,
    truncated: descriptionCut || raw.length > sourceShare,
    sourceComplete:
      raw.length <= sourceShare &&
      text.length <= budget &&
      page.rawMode !== 'fragment' &&
      (!page.rawState || page.rawState === 'ok'),
  };
}

function renderDetails(
  pages: CorpusPage[],
  budget: number,
  config: RagConfig,
  citations: Citations,
  proofs: CitationBlock[],
  allSelected = false,
  question = '',
): { text: string; truncated: string[]; complete: string[] } {
  /**
   * К подробным добавляются мелкие единицы, даже если они не попали в первые
   * четыре. Корневой `package.json` — это три килобайта, в которых лежит
   * ответ на «как запустить», и оставлять его в кратком перечне значит снова
   * отвечать «команд не приведено». Порог мал намеренно: дорогие единицы
   * по-прежнему идут кратко.
   */
  const head = pages.slice(0, DETAILED_UNITS);
  const small = pages.slice(DETAILED_UNITS).filter((page) => {
    // Пустой `raw` — это ещё и недоступный исходник, а не только пустой файл.
    // По нему страница выглядела крошечной и уходила в краткие, теряя пометку.
    const size = page.raw ? page.raw.length : page.text.length;

    return size > 0 && size <= SMALL_UNIT_CHARS;
  });

  const detailed = allSelected ? pages : [...head, ...small].slice(0, DETAILED_UNITS + SMALL_EXTRA);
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
  const needs = detailed.map((page) => (page.raw || page.text).length + DESCRIPTION_CAP);
  const briefs = truncate(
    rest.map((page) => `### \`${page.path}\`\n${page.brief}`).join('\n\n'),
    Math.floor(budget / 5),
  );
  const wrappers = detailed.reduce((total, page) => total + page.path.length + 20, 180);
  const limits = allocateByNeed(needs, Math.max(0, budget - wrappers - briefs.length));

  const rendered = detailed.map((page, index) => ({
    path: page.path,
    ...renderUnit(page, Math.min(limits[index] ?? 0, config.maxUnitChars), question),
  }));

  const details = rendered
    .map((item, index) => {
      const block = `### \`${item.path}\` ${citations.label(item.path)}\n\n${item.text}`;
      if (item.text.trim()) proofs.push(pageBlock(detailed[index]!, block, item.source));
      return block;
    })
    .join('\n\n---\n\n');

  return {
    text: truncate(
      [
        'ПОДРОБНОСТИ ОТОБРАННЫХ ЕДИНИЦ:',
        '',
        details,
        briefs
          ? `\n\nКРАТКО О СВЯЗАННЫХ (упоминать можно, опираться как на код нельзя):\n\n${briefs}`
          : '',
      ].join('\n'),
      budget,
    ),
    truncated: rendered.filter((item) => item.truncated).map((item) => item.path),
    complete: rendered.filter((item) => item.sourceComplete).map((item) => item.path),
  };
}

/** Поток без служебного блока: хвост, похожий на его начало, придерживается. */
async function streamAnswer(params: {
  llm: Llm;
  model: string;
  messages: ChatMessage[];
  emit: Emit;
}): Promise<{ text: string; incomplete: boolean }> {
  let accumulated = '';
  let shown = 0;

  const answer = await params.llm.stream(
    { model: params.model, messages: params.messages },
    (delta) => {
      accumulated += delta;

      const visible = accumulated.slice(0, visibleLength(accumulated));
      if (visible.length > shown) {
        params.emit({ type: 'delta', text: visible.slice(shown) });
        shown = visible.length;
      }
    },
  );

  // Хвост, придержанный ради маркера, отдаётся после потока: иначе последние
  // символы ответа остались бы только в итоговом тексте и пропали бы из экрана.
  const tail = answer.text.slice(0, visibleLength(answer.text));
  if (tail.length > shown) {
    params.emit({ type: 'delta', text: tail.slice(shown) });
  }

  return { text: answer.text, incomplete: answer.stop === 'length' };
}

/** Сколько раз дочитывать по заявке: дальше это уже перебор материала. */
const MAX_ATTEMPTS = 3;

/** Одна дочитка: прочитанное дописывается к запросу, ответ переписывается. */
async function repairOnce(params: {
  messages: ChatMessage[];
  state: ChatState;
  llm: Llm;
  model: string;
  emit: Emit;
  body: string;
  supplement: string;
  resolved: { text: string; paths: string[] };
  config: RagConfig;
  citations: Citations;
  proofs: CitationBlock[];
}): Promise<{ draft: string; shortened: boolean }> {
  params.emit({
    type: 'stage',
    stage: 'write',
    note: `Дочитываю: ${params.resolved.paths.join(', ')}`,
  });

  let shown = '';
  const messages = withSupplement(params.messages, params.supplement, params.body, {
    shown: (text) => {
      shown = text;
    },
    config: params.config,
    question: promptQuestion(params.state),
  });
  account(params.state, messages);

  const draft = await params.llm.complete({ model: params.model, messages });
  params.citations.local(params.proofs, shown);
  if (!shown.startsWith(params.resolved.text)) unshown(params.citations, params.proofs, shown);

  return { draft, shortened: !shown.startsWith(params.resolved.text) };
}

/**
 * Дочитывание по заявке.
 *
 * Короткий ответ обязан ответить, а не остановиться на «исходник обрезан»:
 * заявленный адрес проверяется, читается с диска, и ответ переписывается.
 * Повтор ограничен — заявка не повод читать проект заново.
 */
async function repairAnswer(params: {
  messages: ChatMessage[];
  state: ChatState;
  source: CorpusSource;
  present: string[];
  llm: Llm;
  config: RagConfig;
  emit: Emit;
  text: string;
  citations: Citations;
  incomplete?: boolean;
}): Promise<{ text: string; paths: string[]; incomplete: boolean }> {
  let draft = params.text;
  let body = '';
  const reasons = new Set<string>();
  let supplement = '';
  let incomplete = params.incomplete ?? false;
  const paths = new Set<string>();
  const proofs: CitationBlock[] = [];

  for (let attempt = 0; attempt <= MAX_ATTEMPTS; attempt++) {
    const repair = nextRepair({
      text: draft,
      source: params.source,
      present: [...params.present, ...paths],
      proofs,
      reasons,
      canRead: attempt < MAX_ATTEMPTS,
      citations: params.citations,
    });
    body = repair.body;
    const { resolved } = repair;
    if (!resolved) break;

    for (const path of resolved.paths) paths.add(path);
    supplement = [resolved.text, supplement].filter(Boolean).join('\n\n');

    try {
      const next = await repairOnce({
        messages: params.messages,
        state: params.state,
        llm: params.llm,
        model: params.config.answerModel,
        emit: params.emit,
        body,
        supplement,
        citations: params.citations,
        proofs,
        resolved,
        config: params.config,
      });
      draft = next.draft;
      if (next.shortened) reasons.add(SUPPLEMENT_SHORTENED);
    } catch (error) {
      if (!(error instanceof IncompleteResponseError)) throw error;
      unshown(params.citations, proofs, '');
      incomplete = true;
      break;
    }

    incomplete = false;
  }

  const result = repairResult(params.citations, reasons, incomplete);
  return {
    text: body,
    paths: [...paths],
    incomplete: result.incomplete,
  };
}

export async function writeSingle(params: {
  state: ChatState;
  pages: CorpusPage[];
  source: CorpusSource;
  inventory: string;
  history: ChatMessage[];
  llm: Llm;
  config: RagConfig;
  mode?: 'chat' | 'reasoning' | 'full' | 'short';
  allSelected?: boolean;
  citations?: Citations;
  emit: Emit;
}): Promise<{ truncated: string[]; text: string; incomplete: boolean }> {
  params.emit({ type: 'stage', stage: 'write', note: 'Пишу ответ' });

  params.emit({ type: 'shape', kind: 'single', why: '' });

  let truncated: string[] = [];
  let present: string[] = [];
  const citations = params.citations ?? new Citations();
  const proofs: CitationBlock[] = [];
  const question = promptQuestion(params.state);
  const messages = contextMessages({
    system: params.mode === 'short' ? SHORT_SYSTEM : SYSTEM,
    question: `Вопрос: ${question}`,
    history: params.history,
    config: params.config,
    model: params.config.answerModel,
    // Короткий ответ не означает повторное урезание уже исследованного материала.
    cap: params.allSelected ? undefined : params.config.fastContextChars,
    blocks: [
      {
        heading: 'ПЕРЕЧЕНЬ ИССЛЕДОВАННЫХ ЕДИНИЦ ДОКУМЕНТАЦИИ (может быть сокращён):',
        text: params.inventory,
      },
      {
        heading: 'МАТЕРИАЛ:',
        text: params.pages.map((page) => page.raw || page.text).join('\n'),
        shown: (text) => citations.local(proofs, text),
        render: (limit) => {
          proofs.length = 0;
          const [evidenceLimit] = allocateByNeed(
            [researchEvidenceSize(params.source.research), Number.MAX_SAFE_INTEGER],
            limit,
          );
          const evidence = renderResearchEvidence(
            params.source.research,
            evidenceLimit ?? 0,
            question,
            proofs,
          );
          const material = renderDetails(
            params.pages,
            Math.max(0, limit - evidence.length - (evidence ? 2 : 0)),
            params.config,
            citations,
            proofs,
            params.allSelected,
            question,
          );
          truncated = material.truncated;
          present = material.complete;
          return [evidence, material.text].filter(Boolean).join('\n\n');
        },
      },
    ],
  });

  for (const page of params.pages.slice(0, DETAILED_UNITS)) {
    params.emit({
      type: 'reading',
      path: page.path,
      chars: (page.raw || page.text).length,
      truncated: truncated.includes(page.path),
      source: readingSource(page),
    });
  }

  account(params.state, messages);

  const answer = await streamAnswer({
    llm: params.llm,
    model: params.config.answerModel,
    messages,
    emit: params.emit,
  });

  const repaired = await repairAnswer({
    messages,
    state: params.state,
    source: params.source,
    present,
    llm: params.llm,
    config: params.config,
    emit: params.emit,
    text: answer.text,
    incomplete: answer.incomplete,
    citations,
  });

  const checked = citations.check(repaired.text);
  params.emit({ type: 'answer-done', text: checked.text });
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
  return {
    truncated: [...new Set([...truncated, ...repaired.paths])],
    incomplete: repaired.incomplete || checked.rejected || final.rejected,
    text: checked.text,
  };
}
