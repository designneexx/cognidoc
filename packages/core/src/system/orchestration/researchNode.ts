import { resolveCallBudget, type AtomicNode, type CoreSettings } from '@cognidoc/contracts';
import { fitAuthorInput } from '../../authors/inputBudget';
import {
  answers,
  article,
  foundations,
  review,
  scenario,
  studyPlan,
  type ResearchMaterial,
  type ResearchReview,
} from '../../authors/nodeResearch';
import { consult, consultProse, type AuthorContext, type ProseSpec } from '../../authors/types';
import { AuthorRole, loadConfig, modelFor } from '../../config';
import { createProvider } from '../../llm/provider';
import { throwIfAborted } from '../io/abort';
import { Budget } from '../io/budget';
import { Cache, RunArtifacts } from '../io/cache';
import { createInMemoryCache } from '../io/fsCache';
import { createInMemoryOutputSink } from '../io/fsOutputSink';
import type { CallContract } from '../nodeGraph/callContract';
import { inspectNodeArticle } from './nodeArticle';

export type NodeResearchOptions = {
  node: AtomicNode;
  /** Ограниченная выборка графа, исходников (строки вида "12| код") и тестов. */
  context: string;
  /** Явная сигнатура из того же дерева, что и пронумерованный исходник. */
  contract?: CallContract;
  settings?: CoreSettings;
  signal?: AbortSignal;
  progress?: (stage: string, note: string, step: number, total: number) => void;
};

const stages = [
  [foundations.role, 'Философ-эпистемолог определяет роль узла и формулирует вопросы.'],
  [answers.role, 'Разрешитель вопросов сверяет сценарии и границы поведения с кодом.'],
  [scenario.role, 'Аналитик-синтетик восстанавливает передачу данных по цепочке вызовов.'],
  [review.role, 'Критик проверяет выводы и цитаты по исходникам.'],
  [studyPlan.role, 'Методолог обучения выстраивает порядок объяснения.'],
  [article.role, 'Технический писатель готовит документ по узлу.'],
] as const;

export function createNodeAuthors({
  settings,
  signal,
  progress,
  chapters,
}: Pick<NodeResearchOptions, 'settings' | 'signal' | 'progress'> & {
  chapters?: boolean;
}): AuthorContext {
  const config = loadConfig({ mode: 'full' }, settings);
  const budget = new Budget(config.tokenBudget);
  const transport = createProvider(config, budget, settings?.llm, settings?.customLlm);
  let writerAttempt = 0;
  return {
    config,
    signal,
    budget,
    // Общий кэш готовых статей принадлежит хранилищу исследования. Черновики локальны.
    cache: new Cache(createInMemoryCache()),
    artifacts: new RunArtifacts(createInMemoryOutputSink()),
    provider: {
      async complete(request, retry) {
        const position = stages.findIndex(([role]) => role === request.role);
        const writing = !chapters && request.role === article.role;
        if (writing) writerAttempt++;
        const note =
          writing && writerAttempt > 1
            ? `Технический писатель исправляет структуру статьи. Попытка ${writerAttempt} из ${config.maxRetries}.`
            : retry
              ? 'Критик уточняет форму ответа.'
              : stages[position][1];
        progress?.(request.role, note, position + 1, stages.length);
        const result = await transport.complete(request, writing ? writerAttempt > 1 : retry);
        if (!['stop', 'end_turn', 'completed', 'eos_token'].includes(result.finishReason)) {
          throw new Error(`${request.role}: ответ не завершён (${result.finishReason}).`);
        }
        return result;
      },
    },
    // После отбора цитат нельзя незаметно потерять часть материала для следующего автора.
    onFailure(_role, error) {
      throw error;
    },
  };
}

/** Совпадение цитаты проверяет её происхождение. Уместность оценивает Критик. */
function verifiedNotes(result: ResearchReview, lines: string[]): string[] {
  const facts = result.supported.filter(({ statement, excerpt }) => {
    const quote = excerpt.trim();
    return (
      statement.trim() && /[\p{L}\p{N}]/u.test(quote) && lines.some((line) => line.includes(quote))
    );
  });
  if (!facts.length)
    throw new Error('Критик не подтвердил ни одного вывода с цитатой из исходников.');
  const dropped = result.supported.length - facts.length + result.rejected.length;
  return [
    'Подтверждено Критиком и снабжено цитатами\n' +
      facts.map((f) => f.statement + ' — «' + f.excerpt + '»').join('\n'),
    'Открытые вопросы и гипотезы\n' + result.uncertain.join('\n'),
    'Отброшено тезисов при проверке — ' + dropped + '.',
  ];
}

async function draft(
  ctx: AuthorContext,
  spec: ProseSpec<ResearchMaterial>,
  input: ResearchMaterial,
): Promise<string> {
  const text = await consultProse(ctx, spec, input);
  if (!text) throw new Error(spec.role + ': отсутствует содержательная часть ответа.');
  return text;
}

/** Повторяем только оформление. Одинаковый промпт вернул бы отвергнутый
 * черновик из кэша consultProse. Не накапливаем ответы в окне модели. */
async function writeArticle(author: AuthorContext, material: ResearchMaterial): Promise<string> {
  const attempts = author.config.maxRetries;
  let problem = '';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const input =
      attempt === 1
        ? material
        : {
            ...material,
            notes: [
              ...material.notes,
              `Исправь статью, попытка ${attempt}. ${problem} Верни полный документ. Каждый раздел начни с отдельной строки «## Название раздела», затем напиши объяснение. Не обсуждай исправление.`,
            ],
          };
    const text = await consultProse(author, article, input);
    throwIfAborted(author.signal);
    const checked = inspectNodeArticle(text);
    if (!checked.problem) return checked.markdown;
    problem = checked.problem;
  }
  throw new Error(`Писатель не подготовил полный документ. Попыток — ${attempts}. ${problem}`);
}

/** Адресный запуск работает только с переданными свидетельствами, без обхода и публикации проекта. */
export async function researchNode(options: NodeResearchOptions): Promise<string> {
  const { node, signal } = options;
  throwIfAborted(signal);
  const author = createNodeAuthors(options);
  // Резерв для выводов остальных авторов. Все шесть шагов видят один набор исходников.
  const model = modelFor(author.config, AuthorRole.Writer);
  const { requestTokens } = resolveCallBudget(author.config, { model, forMaterial: true });
  const fitted = fitAuthorInput(
    options.context,
    (text) => text,
    '',
    requestTokens ? Math.max(1, Math.floor(requestTokens * 0.7)) : 0,
    [],
    author.config.budget,
    model,
  );
  const lines = fitted.user.split('\n').flatMap((line) => {
    const match = /^\s*\d+\|\s*(.+)$/u.exec(line);
    return match && match[1].trim() ? [match[1]] : [];
  });
  if (!lines.length) throw new Error('Для исследования узла нужны строки исходного кода.');
  const material: ResearchMaterial = {
    address: `Узел ${node.owner ? node.owner + '.' : ''}${node.name} (${node.kind}), ${node.relPath}:${node.fromLine}–${node.toLine}. Проект ${node.projectId}, id ${node.id}.`,
    context: fitted.user,
    notes: [],
  };
  const { contract } = options;
  if (contract) {
    material.contract = [
      'Контракт из синтаксического дерева, проверен по исходнику',
      contract.signature,
      contract.parameters.length ? 'Параметры по порядку' : 'Явных параметров в списке нет.',
      ...contract.parameters.map((value, index) => index + 1 + '. ' + value),
      contract.result
        ? 'Объявленный тип результата — ' + contract.result
        : 'Результат проверь по реализации и вызовам.',
    ].join('\n');
  }
  const initial = await draft(author, foundations, material);
  material.notes.push('Предпосылки и вопросы\n' + initial);
  const resolution = await draft(author, answers, material);
  material.notes.push('Разбор вопросов\n' + resolution);
  const synthesis = await draft(author, scenario, material);
  material.notes.push('Реконструкция сценария\n' + synthesis);

  // Дальше идут только проверенные тезисы и явно обозначенные пробелы.
  const verdict = await consult(author, review, material);
  material.notes = verifiedNotes(verdict, lines);
  const plan = await draft(author, studyPlan, material);
  material.notes.push('Порядок объяснения\n' + plan);
  let markdown = await writeArticle(author, material);
  // Сохраняем точный контракт даже если модель ограничилась пересказом.
  if (
    contract &&
    !markdown.replace(/\s+/g, ' ').includes(contract.signature.replace(/\s+/g, ' '))
  ) {
    const fence = '`'.repeat(
      Math.max(3, ...Array.from(contract.signature.matchAll(/`+/g), (m) => m[0].length + 1)),
    );
    const title = /^#[ \t]+[^\r\n]+\r?\n/.exec(markdown)?.[0] ?? '';
    markdown =
      (title ? title + '\n' : '') +
      fence +
      '\n' +
      contract.signature +
      '\n' +
      fence +
      '\n\n' +
      markdown.slice(title.length).trimStart();
  }
  return fitted.limited
    ? markdown +
        '\n\n> Часть материалов не попала в окно модели. Выводы ограничены показанными фрагментами.'
    : markdown;
}
