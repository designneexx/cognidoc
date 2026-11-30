import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import type { AnswerSection } from '../ask/turn';

/**
 * Разметку проверяем без браузера: `renderToStaticMarkup` даёт тот же порядок
 * блоков, что увидит читатель, а MarkdownView заменён заглушкой — здесь важно
 * место сводки, а не разбор markdown.
 */
vi.mock('../components/MarkdownView', () => ({
  MarkdownView: ({ markdown }: { markdown: string }) => <div data-md="">{markdown}</div>,
}));

const { AnswerSections } = await import('../components/AnswerSections');

function section(index: number, title: string): AnswerSection {
  return { index, title, summary: `суть ${title}`, body: `тело ${title}`, writing: false };
}

function position(html: string, text: string): number {
  return html.indexOf(text);
}

describe('порядок ответа в режиме «Спроси Вики»', () => {
  it('ставит сводку перед разделами', () => {
    const html = renderToStaticMarkup(
      <AnswerSections
        sections={[section(0, 'Первый'), section(1, 'Второй')]}
        summary="общий вывод"
      />,
    );

    expect(position(html, 'общий вывод')).toBeGreaterThan(-1);
    expect(position(html, 'общий вывод')).toBeLessThan(position(html, 'Первый'));
  });

  it('показывает, что сводка собирается, пока её нет', () => {
    const html = renderToStaticMarkup(
      <AnswerSections sections={[section(0, 'Первый')]} streaming />,
    );

    expect(position(html, 'Собираю сводку')).toBeGreaterThan(-1);
    expect(position(html, 'Собираю сводку')).toBeLessThan(position(html, 'Первый'));
  });

  it('не выводит строку ожидания после завершения и не теряет разделы', () => {
    const html = renderToStaticMarkup(
      <AnswerSections sections={[section(0, 'Первый'), section(1, 'Второй')]} />,
    );

    expect(html).not.toContain('Собираю сводку');
    expect(html).toContain('Первый');
    expect(html).toContain('Второй');
  });
});
