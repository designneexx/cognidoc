import { describe, it, expect } from 'vitest';
import { loadConfig } from '../config';
import {
  selectClaimsForVerification,
  shouldEscalate,
  targetGroupCount,
  type ClaimCandidate,
} from '../system/orchestration/convergence';
import type { FileNode } from '../types';

const config = loadConfig();

const file = (relPath: string, ext: string): FileNode => ({
  id: relPath,
  relPath,
  absPath: relPath,
  name: relPath,
  ext,
  sizeBytes: 100,
  isBinary: false,
});

const candidate = (
  statement: string,
  confidence: number,
  componentId: string,
  primacy = 0.5,
): ClaimCandidate => ({
  claim: { statement, confidence, evidence: [{ relPath: 'a.ts', fromLine: 1, toLine: 2 }] },
  componentId,
  relPaths: [componentId],
  primacy,
});

describe('shouldEscalate', () => {
  it('зовёт методолога при низкой уверенности инженера', () => {
    const decision = shouldEscalate(config, file('a.ts', '.ts'), { confidence: 0.2 }, false);
    expect(decision).toEqual({ escalate: true, reason: 'низкая уверенность' });
  });

  it('не зовёт при высокой уверенности и известном языке', () => {
    expect(shouldEscalate(config, file('a.ts', '.ts'), { confidence: 0.9 }, false).escalate).toBe(
      false,
    );
  });

  it('зовёт для языка без адаптера: зависимости не извлечены, контекста нет', () => {
    const decision = shouldEscalate(config, file('a.zig', '.zig'), { confidence: 0.9 }, false);
    expect(decision).toEqual({ escalate: true, reason: 'незнакомый язык' });
  });

  it('не зовёт повторно — эскалация одноразовая', () => {
    expect(shouldEscalate(config, file('a.ts', '.ts'), { confidence: 0.1 }, true).escalate).toBe(
      false,
    );
  });
});

describe('selectClaimsForVerification', () => {
  it('ранжирует по уверенности и первичности', () => {
    const selection = selectClaimsForVerification(
      [
        candidate('слабое', 0.3, 'c1'),
        candidate('сильное', 0.95, 'c2'),
        candidate('среднее', 0.6, 'c3'),
      ],
      3,
      5,
    );

    expect(selection.selected.map((item) => item.claim.statement)).toEqual([
      'сильное',
      'среднее',
      'слабое',
    ]);
  });

  it('первичность поднимает утверждение при равной уверенности', () => {
    const selection = selectClaimsForVerification(
      [candidate('о периферии', 0.8, 'c1', 0.1), candidate('о фундаменте', 0.8, 'c2', 0.9)],
      1,
      5,
    );

    expect(selection.selected[0]!.claim.statement).toBe('о фундаменте');
  });

  it('соблюдает квоту на компоненту, чтобы один файл не занял выборку', () => {
    const selection = selectClaimsForVerification(
      [
        candidate('a1', 0.99, 'болтливый'),
        candidate('a2', 0.98, 'болтливый'),
        candidate('a3', 0.97, 'болтливый'),
        candidate('b1', 0.5, 'скромный'),
      ],
      4,
      2,
    );

    const ids = selection.selected.map((item) => item.componentId);
    expect(ids.filter((id) => id === 'болтливый')).toHaveLength(2);
    expect(ids).toContain('скромный');
  });

  it('убирает дубли по тексту без учёта регистра', () => {
    const selection = selectClaimsForVerification(
      [candidate('Одно и то же', 0.9, 'c1'), candidate('одно и то же', 0.8, 'c2')],
      10,
      5,
    );

    expect(selection.selected).toHaveLength(1);
    expect(selection.droppedAsDuplicate).toBe(1);
  });

  it('честно сообщает, сколько осталось за пределом', () => {
    const many = Array.from({ length: 50 }, (_, i) => candidate(`утв ${i}`, 0.5, `c${i}`));
    const selection = selectClaimsForVerification(many, 10, 2);

    expect(selection.selected).toHaveLength(10);
    // Молчаливое усечение читалось бы как «проверено всё».
    expect(selection.droppedByLimit).toBe(40);
  });
});

describe('targetGroupCount', () => {
  it('для горстки элементов не дробит', () => {
    expect(targetGroupCount(3)).toBe(3);
  });

  it('растёт медленнее числа элементов', () => {
    expect(targetGroupCount(100)).toBeLessThan(100);
    expect(targetGroupCount(100)).toBeGreaterThanOrEqual(3);
  });

  it('не выходит за верхнюю границу', () => {
    expect(targetGroupCount(10_000)).toBeLessThanOrEqual(12);
  });
});
