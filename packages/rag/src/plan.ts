import { instructionsSchema, type Instructions } from '@cognidoc/apply';
import type { RagConfig } from './config';
import type { CorpusSource } from './corpus/load';
import type { Llm } from './llm';
import { lexicalScores } from './retrieve/lexical';

/**
 * Составление инструкций над проектом.
 *
 * Отличие от ответа на вопрос одно, но определяющее: здесь модели нужен не
 * пересказ документации, а текущий текст файлов. Переписать файл, не видя
 * его, нельзя — точнее, можно, и результат будет правдоподобным мусором,
 * затирающим рабочий код. Поэтому в контекст идут исходники отобранных
 * частей, а не только их описания.
 */

const SYSTEM = [
  'Ты составляешь инструкции по правке проекта. Код ты не применяешь —',
  'его применит отдельный инструмент, которому ты отдаёшь план.',
  '',
  'Отвечай строго объектом JSON:',
  '{"version":1,"summary":"...","operations":[...]}',
  '',
  'Операции:',
  '- {"op":"write","path":"относительный/путь","content":"ПОЛНОЕ новое содержимое","reason":"зачем"}',
  '- {"op":"delete","path":"относительный/путь","reason":"зачем"}',
  '- {"op":"install","packages":["имя"],"dev":false,"reason":"зачем"}',
  '',
  'Правила, нарушение которых делает инструкцию негодной:',
  '- content — файл целиком, от первой строки до последней. Не фрагмент,',
  '  не диff, не «...остальное без изменений». Файл будет записан ровно тем,',
  '  что ты пришлёшь, и обрезанный текст уничтожит остаток кода;',
  '- путь относительный, внутри проекта. Ни абсолютных, ни "..";',
  '- правь только то, что нужно для задачи. Лишняя операция — это риск',
  '  без выгоды;',
  '- если в конце исходника стоит пометка об обрезке, НЕ переписывай этот файл:',
  '  ты видишь не весь текст, и запись затрёт невидимый тебе остаток. Скажи',
  '  об этом в summary и пропусти операцию;',
  '- если исходник нужного файла тебе не показали, не угадывай его содержимое.',
  '  Скажи об этом в summary и не включай операцию над ним;',
  '- соблюдай стиль и соглашения, видимые в показанных исходниках.',
].join('\n');

function renderSources(pages: { path: string; raw?: string }[], budget: number): string {
  const parts: string[] = [];
  let left = budget;

  for (const page of pages) {
    const source = page.raw ?? '';
    if (!source || left <= 0) continue;

    const text = source.length <= left ? source : `${source.slice(0, left)}\n…[обрезано]`;
    parts.push(`### ${page.path}\n\n${text}`);
    left -= text.length;
  }

  return parts.join('\n\n---\n\n');
}

function parseInstructions(raw: string): Instructions {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');

  if (start === -1 || end === -1) throw new Error('модель вернула не JSON');

  const parsed = instructionsSchema.safeParse(JSON.parse(raw.slice(start, end + 1)));

  if (!parsed.success) {
    const where = parsed.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');

    throw new Error(`план не соответствует формату — ${where}`);
  }

  return parsed.data;
}

export async function buildPlan(params: {
  task: string;
  source: CorpusSource;
  inventory: string;
  llm: Llm;
  config: RagConfig;
}): Promise<Instructions> {
  /**
   * Исходники отбираются по задаче, а не берутся все подряд.
   *
   * Прежде сюда шли все 133 страницы, и `renderSources` набивала бюджет
   * подряд: планировщик видел первые двадцать файлов в порядке вставки,
   * а не те, что относятся к делу. Он справлялся вопреки отбору, а не
   * благодаря ему, и любая правка в конце списка оставалась без контекста.
   */
  const selected = lexicalScores(params.task, params.source.pages)
    .filter((item) => item.page.kind === 'page')
    .slice(0, params.config.planPages)
    .map((item) => item.page);

  const budget = Math.max(params.config.contextCharBudget - params.inventory.length, 4_000);

  const raw = await params.llm.complete({
    model: params.config.answerModel,
    json: true,
    messages: [
      { role: 'system', content: SYSTEM },
      {
        role: 'user',
        content: [
          `Задача: ${params.task}`,
          '',
          'ПЕРЕЧЕНЬ ВСЕХ ЧАСТЕЙ ПРОЕКТА:',
          params.inventory,
          '',
          'ИСХОДНИКИ ОТОБРАННЫХ ЧАСТЕЙ:',
          '',
          renderSources(selected, budget),
        ].join('\n'),
      },
    ],
  });

  return parseInstructions(raw);
}
