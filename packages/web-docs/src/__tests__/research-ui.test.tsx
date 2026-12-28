import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AnswerActions } from '../components/AnswerActions';
import { ProcessPanel } from '../components/ProcessPanel';
import { ResearchProgress } from '../components/ResearchProgress';
import { RunControls } from '../components/RunControls';

describe('исследование в интерфейсе', () => {
  it('показывает статистику даже без журнала и предупреждает о неполном ответе до раскрытия', () => {
    const usage = { calls: 1, chars: 10, pages: 2, rounds: 1 };
    const html = renderToStaticMarkup(
      <ProcessPanel
        value={{
          lines: [],
          working: false,
          error: false,
          usage: {
            ...usage,
            elapsedMs: 480,
            estimated: true,
            tokenCeiling: 985.3,
            unstable: true,
            sourceChecks: [
              { path: 'legacy.ts', status: 'unknown' },
              { path: 'read.ts', status: 'unknown', readAt: '2026-12-23T10:00:00Z' },
            ],
          },
        }}
        open={false}
        onToggle={() => {}}
      />,
    );
    expect(html).toContain('480 мс');
    expect(html).toContain('оценка до 986 токенов');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('role="alert"');
    expect(html).toContain('Ответ неполный. Файлы продолжали меняться');
    expect(html).toContain('Без сверки с исходником · 1');
    const legacy = renderToStaticMarkup(
      <ProcessPanel
        value={{
          lines: [{ kind: 'stage', done: true, note: 'Читаю' }],
          working: false,
          error: false,
          usage,
        }}
        open={false}
        onToggle={() => {}}
      />,
    );
    expect(legacy).toContain('1 обр. к модели, 2 ед.');
    expect(legacy).not.toContain('токенов');
  });

  it('различает продолжение паузы и необратимую остановку', () => {
    const paused = renderToStaticMarkup(
      <RunControls state="paused" ready busy={false} onControl={() => {}} />,
    );
    expect(paused).toContain('Продолжить');
    expect(paused).toContain('Остановить');
    const stopped = renderToStaticMarkup(
      <RunControls state="cancelled" ready busy={false} onControl={() => {}} />,
    );
    expect(stopped).toBe('');
  });

  it('показывает найденные файлы и связи до финального ответа', () => {
    const html = renderToStaticMarkup(
      <ResearchProgress
        findings={[
          {
            round: 1,
            note: 'Найдена связь импорта',
            paths: ['entry.ts'],
            edges: [{ from: 'entry.ts', to: 'handler.ts', reason: 'импорт обработчика' }],
          },
        ]}
      />,
    );
    expect(html).toContain('Найдено по ходу исследования');
    expect(html).toContain('entry.ts');
    expect(html).toContain('handler.ts');
    expect(html).toContain('импорт обработчика');
  });

  it('предлагает оценить готовый ответ и продолжить исследование', () => {
    const html = renderToStaticMarkup(
      <AnswerActions
        message={{
          role: 'assistant',
          content: 'Ответ',
          run: { runId: 'id', controlToken: 'secret', state: 'completed' },
        }}
        disabled={false}
        onRefine={() => {}}
      />,
    );
    expect(html).toContain('Ответ помог?');
    expect(html).toContain('>Помог</button>');
    expect(html).not.toMatch(/Нужно улучшить|textarea|<form/);
    expect(html).toContain('Продолжить исследование');
    expect(html).not.toContain('secret');
  });
});
