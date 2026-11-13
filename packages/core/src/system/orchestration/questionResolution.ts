import type { QuestionResolver, SearchProvider } from '@cognidoc/contracts';
import { checkEvidence } from '../../authors/critic';
import { resolverSpec } from '../../authors/resolver';
import { consultOrFallback, type AuthorContext } from '../../authors/types';
import type {
  Being,
  Component,
  DependencyGraph,
  FileNode,
  FileRepresentation,
  ResolvedQuestion,
  Topology,
} from '../../types';
import { FileStore, type SyncFileReader } from '../being/fileStore';
import type { buildSymbolIndex } from '../being/symbolIndex';
import { itemDone, itemFailed, itemStarted, step } from '../io/logger';
import { gatherMaterials } from './inquiry';

/**
 * SystemModel. Разрешение вопросов одной компоненты (фаза 4).
 *
 * Перенесено из дирижёра без изменения логики.
 */

export type ResolutionDeps = {
  topology: Topology;
  graph: DependencyGraph;
  fileById: Map<string, FileNode>;
  fileByPath: Map<string, FileNode>;
  componentByFile: Map<string, Component>;
  representations: Map<string, FileRepresentation>;
  store: SyncFileReader;
  being: Being;
  index: ReturnType<typeof buildSymbolIndex>;
};

export type Resolution = {
  componentId: string;
  relPaths: string[];
  answers: ResolvedQuestion[];
};

/**
 * Вопросы одного файла разом.
 *
 * Разом — потому что материалы у вопросов одного файла в основном общие:
 * те же зависимости, тот же код, те же соседи. Отдельный вызов на вопрос
 * платил бы за одно и то же по три раза.
 */
export async function resolveQuestions(
  ctx: AuthorContext,
  representation: FileRepresentation,
  deps: ResolutionDeps,
  ports: { search?: SearchProvider; questions?: QuestionResolver },
): Promise<Resolution> {
  const what = representation.relPaths.join(', ');
  itemStarted(what);
  const startedAt = Date.now();

  const component = deps.topology.components.find(
    (candidate) => candidate.id === representation.componentId,
  );

  /**
   * Вопросы с кандидатами, проверенными по проекту.
   *
   * Выдуманный путь отбрасывается здесь же, как и любая ссылка на код:
   * с ним Разрешитель пошёл бы читать несуществующий файл и вернулся
   * с выдуманным ответом. Остаются только имена, которые в Бытии есть.
   */
  const questions = representation.openQuestions
    .slice(0, ctx.config.resolveQuestionLimit)
    .map((item) => ({
      question: item.question,
      candidates: (item.candidates ?? []).filter(
        (candidate) => deps.fileByPath.has(candidate) || deps.index.declarations.has(candidate),
      ),
    }));
  const dropped = representation.openQuestions.length - questions.length;

  if (!component) {
    itemFailed(what, 'компонента потерялась между фазами');
    return {
      componentId: representation.componentId,
      relPaths: representation.relPaths,
      answers: [],
    };
  }
  const materials = gatherMaterials({
    component,
    representation,
    questions: questions.map((item) => item.question),
    /**
     * Кандидаты идут отдельно от текста вопроса: индекс материалов строится
     * по словам вопроса, а здесь — прямые адреса от того, кто эти вопросы
     * поставил. Слить их в строку значило бы снова искать вслепую.
     */
    suggested: questions.flatMap((item) => item.candidates ?? []),
    graph: deps.graph,
    fileById: deps.fileById,
    fileByPath: deps.fileByPath,
    componentByFile: deps.componentByFile,
    representations: deps.representations,
    index: deps.index,
    store: deps.store,
    excerptLines: ctx.config.inquiryExcerptLines,
    usageLimit: ctx.config.inquiryUsageLimit,
  });

  // Поиск вне кода проекта: семантический индекс, база знаний, история задач.
  // Найденное добавляется в материалы как контекст, но не как доказательство —
  // ответ всё равно обязан ссылаться на строки кода.
  if (ports.search) {
    try {
      const hits = await ports.search.search({
        reason: 'open-questions',
        componentFiles: representation.relPaths,
        componentPurpose: representation.purpose,
        questions: questions.map((item) => item.question),
        limit: 5,
      });

      for (const hit of hits) {
        // Попадание в код проекта: добавляем выдержку, если файл существует.
        if (hit.relPath && hit.fromLine && hit.toLine) {
          const file = deps.fileByPath.get(hit.relPath);
          const loaded = file ? deps.store.load(file) : null;
          if (loaded) {
            const lines = loaded.content.split('\n').slice(hit.fromLine - 1, hit.toLine);
            materials.excerpts.push({
              relPath: hit.relPath,
              fromLine: hit.fromLine,
              toLine: hit.toLine,
              why: 'найдено поиском',
              text: FileStore.withLineNumbers(lines.join('\n'), hit.fromLine),
            });
            continue;
          }
        }
        // Попадание вне проекта: идёт в контекст.
        materials.context.push({ source: hit.source, text: hit.text });
      }
    } catch (error) {
      step(`Поиск · ${what}: сбой (${error instanceof Error ? error.message : String(error)})`);
    }
  }

  // Код разбираемого файла: вопрос задан про него, и без него ответ
  // получится про соседей.
  const source = representation.relPaths
    .map((relPath) => {
      const node = deps.fileByPath.get(relPath);
      const loaded = node ? deps.store.load(node) : null;
      if (!loaded) return '';
      return `=== ${relPath} ===\n${FileStore.withLineNumbers(loaded.content)}`;
    })
    .filter(Boolean)
    .join('\n\n');

  // Внешний разрешитель: может отказаться (`undefined`), тогда ядро ответит само.
  if (ports.questions) {
    try {
      const externalAnswers = await ports.questions.resolve({
        componentFiles: representation.relPaths,
        purpose: representation.purpose,
        questions: questions.map((item) => ({
          question: item.question,
          candidates: item.candidates,
        })),
        source,
        excerpts: materials.excerpts.map((ex) => ({
          relPath: ex.relPath,
          fromLine: ex.fromLine,
          toLine: ex.toLine,
          why: ex.why,
          text: ex.text,
        })),
        usages: materials.usages,
        dependencies: materials.dependencies,
        dependents: materials.dependents,
        externals: materials.externals,
        unknownNames: materials.unknownNames,
        context: materials.context,
      });

      if (externalAnswers !== undefined) {
        // Проверка ссылок — та же, что для встроенного Разрешителя.
        const answers = externalAnswers.map((answer): ResolvedQuestion => {
          if (!answer.answered) return answer;

          const check = checkEvidence(
            { statement: answer.answer, confidence: 1, evidence: answer.evidence },
            deps.being,
            deps.store,
          );
          if (check.ok) return answer;

          step(`Внешний разрешитель · ${what}: ссылка не подтвердилась (${check.reason})`);
          return {
            ...answer,
            answered: false,
            answer:
              `${answer.answer} (ответ не подтверждён: ${check.reason}, ` +
              `поэтому принят только как указание направления)`,
            evidence: [],
          };
        });

        const answered = answers.filter((a) => a.answered).length;
        itemDone(
          what,
          Date.now() - startedAt,
          `внешний разрешитель: ${answered} из ${answers.length}` +
            (dropped > 0 ? `, вне лимита ${dropped}` : ''),
        );

        return {
          componentId: representation.componentId,
          relPaths: representation.relPaths,
          answers,
        };
      }
    } catch (error) {
      step(
        `Внешний разрешитель · ${what}: сбой (${error instanceof Error ? error.message : String(error)}), ` +
          `отвечает встроенный`,
      );
    }
  }

  // Встроенный Разрешитель: вызывается, если внешнего нет или он отказался.
  const result = await consultOrFallback(
    ctx,
    resolverSpec,
    {
      relPaths: representation.relPaths,
      purpose: representation.purpose,
      questions: questions.map((item) => item.question),
      materials,
      source,
    },
    { answers: [] },
  );

  /**
  // Встроенный Разрешитель: вызывается, если внешнего нет или он отказался.
  const result = await consultOrFallback(
    ctx,
    resolverSpec,
    {
      relPaths: representation.relPaths,
      purpose: representation.purpose,
      questions: questions.map((item) => item.question),
      materials,
      source,
    },
    { answers: [] },
  );

  /**
   * Машинная проверка ссылок — та же, что у Критика.
   * Ответ, ссылающийся на несуществующие строки, объяснением быть не может:
   * либо строки выдуманы, либо ответ не про них. В обоих случаях он
   * понижается до границы разбора, а не попадает в документацию как факт.
   */
  const answers = result.answers.map((answer): ResolvedQuestion => {
    if (!answer.answered) return answer;

    const check = checkEvidence(
      { statement: answer.answer, confidence: 1, evidence: answer.evidence },
      deps.being,
      deps.store,
    );
    if (check.ok) return answer;

    step(`Разрешитель · ${what}: ссылка не подтвердилась (${check.reason})`);
    return {
      ...answer,
      answered: false,
      answer:
        `${answer.answer} (ответ не подтверждён: ${check.reason}, ` +
        `поэтому принят только как указание направления)`,
      evidence: [],
    };
  });

  // Вопросы за пределами лимита тоже надо закрыть: иначе они молча исчезнут.
  for (const item of representation.openQuestions.slice(questions.length)) {
    answers.push({
      question: item.question,
      answered: false,
      answer:
        `Вопрос не разбирался: на файл разбирается не больше ` +
        `${ctx.config.resolveQuestionLimit} вопросов за прогон.`,
      scope: 'project',
      evidence: [],
    });
  }

  const answered = answers.filter((answer) => answer.answered).length;
  itemDone(
    what,
    Date.now() - startedAt,
    `разобрано ${answered} из ${answers.length}` + (dropped > 0 ? `, вне лимита ${dropped}` : ''),
  );

  return {
    componentId: representation.componentId,
    relPaths: representation.relPaths,
    answers,
  };
}
