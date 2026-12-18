import { describe, expect, it } from 'vitest';
import { allocateByNeed } from '../retrieve/budget';

describe('распределение ограниченного контекста между источниками', () => {
  it('не расходует всё на первые помещающиеся файлы, оставляя крупные без материала', () => {
    expect(allocateByNeed([4000, 4000, 4000, 10000], 10000)).toEqual([2500, 2500, 2500, 2500]);
  });

  it('сохраняет маленький файл целиком и справедливо делит остаток между крупными', () => {
    expect(allocateByNeed([10000, 100, 10000], 1000)).toEqual([450, 100, 450]);
  });

  it('не меняет доли при перестановке файлов разных размеров', () => {
    const needs = [40, 180, 2000, 10000, 70];
    const limits = allocateByNeed(needs, 1200);
    expect(allocateByNeed([...needs].reverse(), 1200).reverse()).toEqual(limits);
    expect(limits.reduce((sum, limit) => sum + limit, 0)).toBeLessThanOrEqual(1200);
    expect(limits[2]).toBeGreaterThan(0);
    expect(limits[3]).toBe(limits[2]);
  });

  it('полностью сохраняет материал, когда бюджета хватает, и выдерживает нулевой бюджет', () => {
    expect(allocateByNeed([0, 100, 5000], 6000)).toEqual([0, 100, 5000]);
    expect(allocateByNeed([0, 100, 5000], 0)).toEqual([0, 0, 0]);
    expect(allocateByNeed([], 100)).toEqual([]);
  });
});
