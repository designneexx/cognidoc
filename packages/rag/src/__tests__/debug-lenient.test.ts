import { describe, it } from 'vitest';
import { parseLenientJson } from '../planner/lenient';

describe('debug', () => {
  it('печатает', () => {
    for (const raw of [
      '{"summary":"ок","steps":[{"order":1,"file":"a.ts","title":"т","action":"д"},]}',
      '{"steps": , }',
      '{"summary: "делаю", "steps":[{"order: 1, "file": "a.ts"}]}',
    ]) {
      console.log('RAW  ', JSON.stringify(raw));
      console.log('PARSE', JSON.stringify(parseLenientJson(raw)));
    }
  });
});
