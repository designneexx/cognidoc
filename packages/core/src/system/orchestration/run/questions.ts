import type { FileRepresentation } from '../../../types';
import { info, phase, warn } from '../../io/logger';
import { canAfford } from '../convergence';
import { resolveQuestions, type Resolution, type ResolutionDeps } from '../questionResolution';
import { runPool, successes } from '../scheduler';
import type { RunContext } from './context';
import type { ProjectStructure } from './structure';

type Representations = Map<string, FileRepresentation>;

/**
 * Фаза 4: вопросы, оставшиеся после разбора.
 *
 * Инженер разбирает снизу вверх и не может ответить ни на «где это
 * используется» (зависимые ещё не разобраны), ни на «что делает зависимость»
 * (он видел её назначение одной строкой). Оба ответа существуют, но только
 * теперь, когда разобрано всё. Материалы собирает код, Разрешитель объясняет.
 */
export async function resolveOpenQuestions(
  run: RunContext,
  structure: ProjectStructure,
  representations: Representations,
): Promise<void> {
  const withQuestions = [...representations.values()].filter(
    (representation) => representation.openQuestions.length > 0,
  );
  const questionCount = withQuestions.reduce((sum, item) => sum + item.openQuestions.length, 0);

  phase(4, 'Разрешитель: вопросы, оставшиеся после разбора', withQuestions.length);
  info(`вопросов без ответа: ${questionCount} у ${withQuestions.length} компонент`);
  if (withQuestions.length === 0) return;

  if (!canAfford(run.budget, withQuestions.length)) {
    run.failures.push('resolver: недостаточно бюджета');
    warn(
      'бюджета на разрешение вопросов не хватило — на страницах останутся вопросы вместо объяснений',
    );
    return;
  }

  const deps = resolutionDeps(run, structure, representations);
  const ports = { search: run.ports.search, questions: run.ports.questions };
  const results = await runPool(withQuestions, run.config.concurrency, (representation) =>
    resolveQuestions(run.author, representation, deps, ports),
  );
  if (results.some((result) => !result.ok)) run.failures.push('resolver: сбой этапа');

  applyResolutions(representations, successes(results));
  run.artifacts.write('04-resolution', successes(results));
}

/**
 * Вопрос, ставший ответом или границей разбора, вопросом больше не является:
 * на страницу представления не должно попасть ни одного.
 */
function applyResolutions(representations: Representations, resolutions: Resolution[]): void {
  let answered = 0;
  let boundaries = 0;

  for (const resolution of resolutions) {
    const representation = representations.get(resolution.componentId);
    if (!representation) continue;

    representation.resolved = resolution.answers;
    representation.openQuestions = [];
    answered += resolution.answers.filter((item) => item.answered).length;
    boundaries += resolution.answers.filter((item) => !item.answered).length;
  }

  info(`разобрано вопросов: ${answered}, объявлено границей разбора: ${boundaries}`);
}

function resolutionDeps(
  run: RunContext,
  structure: ProjectStructure,
  representations: Representations,
): ResolutionDeps {
  return {
    topology: structure.topology,
    graph: structure.graph,
    fileById: structure.fileById,
    fileByPath: structure.fileByPath,
    componentByFile: structure.componentByFile,
    representations,
    store: run.store,
    being: run.being,
    index: structure.index,
  };
}
