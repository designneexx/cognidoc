import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FileStore } from '../system/being/fileStore';
import { scanBeing } from '../system/being/fsScanner';
import { computeClaimMetrics } from '../system/claims';
import { emitRepresentation } from '../system/emit/representation';
import { buildDependencyGraph } from '../system/graph/importGraph';
import { computeTopology } from '../system/graph/topology';
import type { Claim, ClaimStatus, FileRepresentation } from '../types';

import { makeProject } from './fixture';

/**
 * Доказательство того, что статус утверждения доходит до страницы.
 *
 * Проверять это на прогоне нельзя: в сухом режиме все заглушки ссылаются
 * на несуществующие пути и потому отвергаются машинно, а раздел непроверенных
 * не появляется вовсе. Между «утверждение отсутствует, потому что отвергнуто»
 * и «отсутствует, потому что потерялось» разница как раз та, ради которой
 * всё это и делалось, поэтому проверяется отдельно.
 */

const SOURCE = ['export function load() {', '  return null;', '}', ''].join('\n');

function claim(statement: string, status: ClaimStatus): Claim {
  return {
    statement,
    confidence: 0.9,
    evidence: [{ relPath: 'src/store.ts', fromLine: 1, toLine: 3 }],
    verdict: { status, reason: `причина: ${status}`, checkedBy: 'critic' },
  };
}

describe('запись страниц: статус утверждения доходит до документа', () => {
  let project: { rootDir: string; cleanup: () => void };
  let page: string;

  beforeEach(() => {
    project = makeProject({ 'src/store.ts': SOURCE });

    const being = scanBeing(project.rootDir, { hardFileCharLimit: 400_000 });
    const store = new FileStore(24_000, 12_000);
    const { graph } = buildDependencyGraph(being, store);
    const topology = computeTopology(
      being.files.map((file) => file.id),
      graph,
    );

    const component = topology.components[0]!;
    const claims = [
      claim('подтверждённое утверждение о загрузке', 'supported'),
      claim('утверждение без свидетельств', 'insufficient_evidence'),
      claim('утверждение, проверка которого сорвалась', 'unverified'),
      claim('утверждение, отвергнутое критиком', 'refuted'),
    ];

    const representation: FileRepresentation = {
      componentId: component.id,
      relPaths: ['src/store.ts'],
      purpose: 'читает файл и отдаёт содержимое',
      responsibilities: [],
      entities: ['load'],
      claims,
      confidence: 0.8,
      openQuestions: [],
    };

    const emitted = emitRepresentation({
      being,
      topology,
      graph,
      representations: new Map([[component.id, representation]]),
      verdicts: new Map(),
      classification: {
        groups: [{ name: 'Ядро', rationale: 'единственная группа', componentIds: [component.id] }],
      },
      metrics: computeClaimMetrics(claims),
      mainDocument: '# проект\n\nтекст главного документа',
      projectName: 'проба',
      purpose: 'проверка записи',
    });

    page = readFileSync(join(emitted.rootDir, 'details', 'src', 'store_ts.md'), 'utf-8');
  });

  afterEach(() => project.cleanup());

  it('подтверждённое утверждение попадает в раздел утверждений о коде', () => {
    expect(page).toContain('## Утверждения о коде');
    expect(page).toContain('подтверждённое утверждение о загрузке');
  });

  it('непроверенные утверждения вынесены в отдельный раздел, а не смешаны с фактами', () => {
    expect(page).toContain('## Непроверенные утверждения');

    const facts = page.slice(
      page.indexOf('## Утверждения о коде'),
      page.indexOf('## Непроверенные утверждения'),
    );

    expect(facts).not.toContain('утверждение без свидетельств');
    expect(facts).not.toContain('утверждение, проверка которого сорвалась');
  });

  it('недостаточность свидетельств названа на странице своим именем', () => {
    expect(page).toContain('утверждение без свидетельств');
    expect(page).toContain('недостаточно свидетельств');
  });

  it('сорвавшаяся проверка названа на странице своим именем', () => {
    expect(page).toContain('утверждение, проверка которого сорвалась');
    expect(page).toContain('проверка не состоялась');
  });

  it('опровергнутое утверждение не попадает на страницу вовсе', () => {
    expect(page).not.toContain('утверждение, отвергнутое критиком');
  });

  it('число отвергнутых утверждений показано в подвале страницы', () => {
    expect(page).toContain('утверждений отвергнуто при проверке: 1');
  });
});
