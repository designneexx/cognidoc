import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FileStore } from '../system/being/fileStore';
import { scanBeing } from '../system/being/fsScanner';
import { computeClaimMetrics } from '../system/claims';
import type { Documentation } from '../system/emit/documentation';
import { emitRepresentation } from '../system/emit/representation';
import { buildDependencyGraph } from '../system/graph/importGraph';
import { computeTopology } from '../system/graph/topology';
import { createFsOutputSink } from '../system/io/fsOutputSink';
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
  let doc: Documentation;
  let page: string;

  beforeEach(async () => {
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
      title: 'Хранилище',
      purpose: 'читает файл и отдаёт содержимое',
      responsibilities: [],
      entities: ['load'],
      claims,
      confidence: 0.8,
      openQuestions: [],
    };

    const emitted = await emitRepresentation(createFsOutputSink(project.rootDir), {
      being,
      topology,
      graph,
      representations: new Map([[component.id, representation]]),
      verdicts: new Map(),
      capabilities: [
        {
          id: 'core',
          name: 'Ядро',
          rationale: 'единственная группа',
          aliases: [],
          origin: 'final',
          confidence: 0.9,
        },
      ],
      metrics: computeClaimMetrics(claims),
      synthesis: [],
      mainDocument: '# проект\n\nтекст главного документа',
      projectName: 'проба',
      purpose: 'проверка записи',
      // Проверяется доставка утверждений до страницы, а не переходы.
      boundaries: [],
    });

    doc = JSON.parse(readFileSync(emitted.documentPath, 'utf-8')) as Documentation;
    page = JSON.stringify(doc);
  });

  afterEach(() => project.cleanup());

  it('подтверждённое утверждение попадает в документацию', () => {
    const statements = doc.pages['src/store.ts']?.claims.map((item) => item.statement);

    expect(statements).toEqual(['подтверждённое утверждение о загрузке']);
  });

  // Прежде непроверенные утверждения публиковались отдельным разделом с
  // оговоркой. Теперь опубликованная страница — только результат, а рабочий
  // материал остаётся в артефакте прогона. Проверки ниже закрепляют именно
  // это: утечка непроверенного обратно в документацию тихо не пройдёт.

  it('непроверенное утверждение не публикуется ни в каком виде', () => {
    expect(page).not.toContain('## Непроверенные утверждения');
    expect(page).not.toContain('утверждение без свидетельств');
    expect(page).not.toContain('утверждение, проверка которого сорвалась');
  });

  it('опровергнутое утверждение не попадает на страницу вовсе', () => {
    expect(page).not.toContain('утверждение, отвергнутое критиком');
  });

  it('служебные итоги разбора не публикуются', () => {
    expect(page).not.toContain('утверждений отвергнуто при проверке');
    expect(page).not.toContain('уверенность разбора');
    expect(page).not.toContain('## Границы разбора');
  });
});
