import type { CorePorts } from '@cognidoc/contracts';
import type { Config } from '../../config';
import { prepareRun, readRunInputs, type ConductorResult } from './run/context';
import { analyseLayers, refineWithSearch } from './run/engineering';
import { enrich } from './run/enrichment';
import { takeInventory } from './run/inventory';
import { preparationSummary, prepareRepresentations } from './run/preparation';
import { planCurriculum, publish, verifyClaims, writeMainDocument } from './run/publication';
import { resolveOpenQuestions } from './run/questions';
import { reuseGeneration } from './run/reuse';
import { mapStructure } from './run/structure';
import { reviewArchitecture, sketchArchitecture, synthesizeCapabilities } from './run/synthesis';

export type { ConductorResult } from './run/context';
export type { Resolution } from './questionResolution';

/**
 * Дирижёр.
 *
 * Определяет, кто из авторов когда работает и что видит на входе. Сам он
 * не рассуждает ни о чём — все суждения принадлежат авторам, все факты
 * системным модулям, а он лишь соединяет одно с другим в правильном порядке.
 *
 * Порядок и есть главное, что он даёт. Инженер разбирает src/main.ts не раньше,
 * чем готовы представления package.json и src/core/scanner.ts, потому что
 * иначе про main.ts можно сказать только то, что видно из него самого.
 *
 * Каждый этап живёт в `run/`, и по его сигнатуре видно, от каких фаз он
 * зависит: знание передаётся явно, а не через общий изменяемый объект.
 * Порты необязательны — без них ядро работает с диском, как прежде.
 */
export async function conduct(
  rootDir: string,
  config: Config,
  ports: CorePorts = {},
): Promise<ConductorResult> {
  const inputs = await readRunInputs(rootDir, config, ports);
  const ready = await reuseGeneration(inputs);
  if (ready) return ready;
  const run = await prepareRun(inputs);
  await takeInventory(run);
  if (config.nodeGraph) {
    const { conductNodeGraph } = await import('../nodeGraph/pipeline');
    return conductNodeGraph(run);
  }

  const sketch = await sketchArchitecture(run);
  const structure = await mapStructure(run);

  const fast = config.mode === 'fast';
  const representations = fast
    ? prepareRepresentations(run, structure)
    : await analyseLayers(run, structure);
  if (!fast) {
    await refineWithSearch(run, structure, representations);
    await resolveOpenQuestions(run, structure, representations);
  }

  const enrichment = await enrich(run, structure, representations, sketch);
  const roots = fast
    ? preparationSummary(representations)
    : await synthesizeCapabilities(run, representations, enrichment);
  const draftView = await reviewArchitecture(run, structure, sketch, roots);
  const verification = await verifyClaims(run, representations, enrichment.verdicts, draftView);

  const knowledge = { representations, verdicts: enrichment.verdicts, verification, roots };
  const curriculum = await planCurriculum(run, structure, knowledge);
  const mainDocument = await writeMainDocument(run, structure, { ...knowledge, curriculum });

  return publish(run, structure, { ...knowledge, enrichment, mainDocument });
}
