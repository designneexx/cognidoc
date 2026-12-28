import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runChat, type ResearchQuestions } from '../ask/chat';
import { applyResearchEvent, historyOf, withRunState } from '../ask/lifecycle';
import { collectResearchProgress } from '../ask/progress';
import { submitResearchFocus } from '../ask/questions';
import { Bubble, chatModeOf } from '../components/AskParts';
import { ResearchQuestions as QuestionBoard } from '../components/ResearchQuestions';

vi.mock('../components/PipelineGraph', () => ({ PipelineGraph: () => null }));
vi.mock('../components/CallTraceGraph', () => ({ CallTraceGraph: () => null }));
vi.mock('../components/MarkdownView', () => ({
  MarkdownView: ({ markdown }: { markdown: string }) => <div>{markdown}</div>,
}));

const run = { runId: 'one', controlToken: 'private', state: 'running' as const };
const board: ResearchQuestions = {
  items: [
    { id: 'q1', text: 'Как выбирается каталог?', status: 'open' },
    { id: 'q2', text: 'Какие языки поддерживаются?', status: 'resolved' },
  ],
  selectedIds: ['q1'],
  revision: 2,
  accepting: true,
};
afterEach(() => vi.unstubAllGlobals());

describe('оставшиеся вопросы и режим ответа', () => {
  it('обычный режим и запрос без режима используют chat, рассуждения включаются явно', async () => {
    expect(chatModeOf('ask')).toBe('chat');
    expect(chatModeOf('reasoning')).toBe('reasoning');
    expect(chatModeOf('askShort')).toBe('short');
    const fetch = vi.fn().mockResolvedValue(new Response(''));
    vi.stubGlobal('fetch', fetch);
    await runChat('Вопрос', [], () => {});
    expect(JSON.parse(fetch.mock.calls[0]![1].body).mode).toBe('chat');
  });

  it('не добавляет блок вопросов перед ответом в процессе исследования', () => {
    const html = renderToStaticMarkup(
      <Bubble
        message={{
          role: 'assistant',
          content: 'Полный ответ',
          summary: 'Общий вывод',
          run,
          questions: { ...board, items: [] },
          research: [{ kind: 'finding', round: 1, note: 'Найденный факт', paths: [] }],
        }}
        processOpen={false}
        onToggleProcess={() => {}}
        onRefine={() => {}}
      />,
    );
    expect(html).not.toMatch(/Определяю, что нужно проверить|ask__questions|Оставшиеся вопросы/);
    expect(html).not.toContain('Продолжить исследование');
    expect(html.indexOf('Общий вывод')).toBeLessThan(html.indexOf('Полный ответ'));
    expect(
      historyOf([{ role: 'assistant', content: 'Полный ответ', summary: 'Общий вывод' }])[0]
        ?.content,
    ).toBe('Общий вывод\n\nПолный ответ');
  });

  it('сохраняет ручной фокус в раскрытом журнале текущего исследования', () => {
    const html = renderToStaticMarkup(
      <Bubble
        message={{
          role: 'assistant',
          content: '',
          questions: board,
          run,
          process: {
            working: true,
            error: false,
            lines: [{ kind: 'stage', note: 'Поиск', done: false }],
          },
        }}
        processOpen
        onToggleProcess={() => {}}
        onRefine={() => {}}
      />,
    );
    expect(html).toContain('Уточнить ход исследования');
    expect(html).toContain('Исследовать выбранное');
    expect(html).not.toContain('Оставшиеся вопросы');
  });

  it('завершённый ответ можно продолжить без формы и повторного списка вопросов', () => {
    const html = renderToStaticMarkup(
      <Bubble
        message={{
          role: 'assistant',
          content: 'Ответ',
          questions: { ...board, accepting: false },
          research: [{ kind: 'finding', round: 1, note: 'Факт', paths: [] }],
          run: { ...run, state: 'completed' },
        }}
        processOpen={false}
        onToggleProcess={() => {}}
        onRefine={() => {}}
      />,
    );
    expect(html).not.toMatch(/Оставшиеся вопросы|Исследовать выбранное|<textarea/);
    expect(html).toContain('<details class="ask__materials"><summary>Материалы исследования');
    expect(html).toContain('Продолжить исследование');
  });

  it('разделы рассуждений сохраняют сводку над телом без дубликата', () => {
    const html = renderToStaticMarkup(
      <Bubble
        message={{
          role: 'assistant',
          content: '',
          summary: 'Общий вывод',
          run,
          questions: board,
          sections: [
            { index: 0, title: 'Разбор', summary: 'Суть', body: 'Подробности', writing: false },
          ],
        }}
        processOpen={false}
        onToggleProcess={() => {}}
      />,
    );
    expect(html.match(/Общий вывод/g)).toHaveLength(1);
    expect(html.indexOf('Общий вывод')).toBeLessThan(html.indexOf('Подробности'));
  });

  it('показывает открытые и выясненные пункты с отдельным полем дополнений', () => {
    const html = renderToStaticMarkup(
      <QuestionBoard board={board} run={run} onRefine={() => {}} />,
    );
    expect(html.match(/type="checkbox"/g)).toHaveLength(2);
    expect(html).toContain('Открыт');
    expect(html).toContain('Выяснено');
    expect(html).toContain('Вопросы и предложения');
    expect(html).toContain('Исследовать выбранное');
    expect(html).not.toContain('private');
  });

  it('отправляет выбор в активный или приостановленный run без нового запроса', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response('{"revision":3}'));
    vi.stubGlobal('fetch', fetch);
    const refine = vi.fn();
    expect(
      await submitResearchFocus({ ...run, state: 'paused' }, board, ['q1'], 'Проверь cwd', refine),
    ).toBe('focused');
    expect(fetch.mock.calls[0]?.[0]).toBe('/api/chat/one/focus');
    expect(JSON.parse(fetch.mock.calls[0]?.[1].body)).toEqual({
      token: 'private',
      selectedIds: ['q1'],
      note: 'Проверь cwd',
    });
    expect(refine).not.toHaveBeenCalled();
  });

  it('после закрытия приёма использует родителя для связанного уточнения', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const refine = vi.fn();
    expect(
      await submitResearchFocus(run, { ...board, accepting: false }, ['q1'], 'Проверь cwd', refine),
    ).toBe('refinement');
    expect(refine).toHaveBeenCalledWith(
      'Исследуй следующие вопросы:\n- Как выбирается каталог?\n\nПроверь cwd',
      run,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('ошибка focus не мутирует выбор и заметку, не запускает неявный повтор', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(new Response('{"error":"Сейчас завершается ответ"}', { status: 409 })),
    );
    const selected = ['q1'];
    const note = 'Проверь cwd';
    const refine = vi.fn();
    await expect(submitResearchFocus(run, board, selected, note, refine)).rejects.toThrow(
      'Сейчас завершается ответ',
    );
    expect(selected).toEqual(['q1']);
    expect(note).toBe('Проверь cwd');
    expect(refine).not.toHaveBeenCalled();
  });

  it('старое состояние доски не перезаписывает более новую ревизию', () => {
    const turn = { role: 'assistant' as const, content: '', questions: board };
    expect(
      applyResearchEvent(turn, {
        type: 'research-questions',
        ...board,
        revision: 1,
        selectedIds: [],
      }),
    ).toBe(turn);
    expect(
      applyResearchEvent(turn, {
        type: 'research-questions',
        ...board,
        revision: 3,
        accepting: false,
      }).questions?.accepting,
    ).toBe(false);
    expect(withRunState(turn, 'failed').questions?.accepting).toBe(false);
  });

  it('объединяет старые и новые source события и глобальные ребра без повторных сообщений о пути', () => {
    const edge = { from: 'a.ts', to: 'b.ts', reason: 'import' };
    const progress = collectResearchProgress([
      { kind: 'source', round: 1, note: 'Материал сохранён: a.ts', paths: ['a.ts'], edges: [edge] },
      {
        round: 2,
        note: 'Использую сохранённую документацию: a.ts',
        paths: ['a.ts'],
        edges: [edge],
      },
      { kind: 'finding', round: 2, note: 'Найден вызов', paths: ['a.ts'], edges: [edge] },
      { kind: 'finding', round: 3, note: 'Найден вызов', paths: ['b.ts'], edges: [edge] },
    ]);
    expect(progress.sources).toEqual(['a.ts']);
    expect(progress.edges).toEqual([edge]);
    expect(progress.findings).toHaveLength(1);
    expect(progress.findings[0]?.paths).toEqual(['a.ts', 'b.ts']);
  });
});
