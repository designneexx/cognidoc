import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AnswerActions } from '../components/AnswerActions';
import { ResearchProgress } from '../components/ResearchProgress';
import { RunControls } from '../components/RunControls';

describe('исследование в интерфейсе', () => {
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
        run={{ runId: 'id', controlToken: 'secret' }}
        disabled={false}
        onRefine={() => {}}
      />,
    );
    expect(html).toContain('Ответ помог?');
    expect(html).toContain('Нужно улучшить');
    expect(html).toContain('Продолжить исследование');
    expect(html).not.toContain('secret');
  });
});
