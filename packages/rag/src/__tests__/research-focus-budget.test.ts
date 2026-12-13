import { contextInputTokens, estimateContextMessagesTokens } from '@cognidoc/contracts';
import { describe, expect, it, vi } from 'vitest';
import { createResearchControl } from '../chat/control';
import { loadRagConfig } from '../config';
import type { CompleteParams, Llm } from '../llm';
import { decide } from '../research/decision';
import { createQuestionGuidance } from '../research/questions';
import type { Exploration } from '../research/types';

function stateOf(): Exploration {
  return {
    files: new Map(),
    known: new Set(['README.md']),
    directories: new Map([['.', ['README.md']]]),
    edges: [],
    errors: [],
    rounds: 1,
    calls: 0,
    chars: 0,
    analysisEvidence: new Map(),
    attempts: new Set(),
    queries: new Set(),
    findings: [],
    excerpts: new Map(),
    enough: false,
    discoveries: [],
    newFiles: 0,
  };
}

describe('сжатие фокуса исследования', () => {
  it('сохраняет точные id и статусы вне резюме и переиспользует сжатие при повторе', async () => {
    const config = loadRagConfig({ contextTokens: 32768, contextCharBudget: 1_000_000 });
    const guidance = createQuestionGuidance(() => {});
    guidance.initialize(['Назначение проекта', 'Как проверить запуск?'], 'Общий вопрос');
    const note = 'Нужны подробности запуска. '.repeat(400) + 'ПОСЛЕДНЕЕ УСЛОВИЕ';
    guidance.focus(['q2'], note);
    const summaries: string[] = [];
    const plans: string[] = [];
    const complete = vi.fn(async (params: CompleteParams) => {
      expect(estimateContextMessagesTokens(params.messages)).toBeLessThanOrEqual(
        contextInputTokens(32768),
      );
      const text = params.messages.at(-1)!.content;
      if (params.messages[0]!.content.startsWith('Ты сжимаешь длинный запрос')) {
        summaries.push(text);
        // Резюме намеренно не повторяет id/status: они обязаны сохраниться отдельно.
        return text.includes('НОВЫЙ ПРИОРИТЕТ')
          ? 'Проверь новый приоритет.'
          : 'Проверь запуск и последнее условие.';
      }
      plans.push(text);
      return plans.length === 1
        ? JSON.stringify({ read: [42] })
        : JSON.stringify({ read: ['README.md'] });
    });
    const llm: Llm = { complete, completeFull: vi.fn(), stream: vi.fn() };
    const state = stateOf();
    const request = {
      question: 'Исследуй настройки запуска. '.repeat(180),
      llm,
      config,
      control: createResearchControl(),
      guidance,
      emit: () => {},
    };
    await expect(decide(state, [], request, [])).resolves.toMatchObject({ read: ['README.md'] });
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toContain('ПОСЛЕДНЕЕ УСЛОВИЕ');
    expect(plans[1]).toContain('read[0]');
    for (const prompt of plans) {
      expect(prompt).toContain('"selectedIds":["q2"]');
      expect(prompt).toContain('"id":"q2","text":"Как проверить запуск?","status":"open"');
      expect(prompt).not.toContain('"id":"q1"');
    }
    guidance.resolve([{ id: 'q2', sources: ['README.md'] }], new Set(['README.md']));
    await decide(state, [], request, []);
    expect(summaries).toHaveLength(1);
    expect(plans.at(-1)).toContain('"status":"resolved"');
    guidance.focus(['q2'], note + ' НОВЫЙ ПРИОРИТЕТ');
    await decide(state, [], request, []);
    expect(summaries).toHaveLength(2);
    expect(plans.at(-1)).toContain('Проверь новый приоритет.');
  }, 30_000);
});
