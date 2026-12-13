import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../components/AskWiki', () => ({
  AskWiki: () => <section data-page="ask">Спроси Вики</section>,
}));

const { WikiRoutes } = await import('../App');
const { Sidebar } = await import('../components/Sidebar');

describe('единственная страница приложения', () => {
  it.each(['/', '/ask', '/category/Архитектура', '/page/src%2Findex.ts', '/unknown'])(
    '%s открывает «Спроси Вики», в том числе по старой закладке',
    (path) => {
      const html = renderToStaticMarkup(
        <MemoryRouter initialEntries={[path]}>
          <WikiRoutes />
        </MemoryRouter>,
      );
      expect(html).toBe('<section data-page="ask">Спроси Вики</section>');
    },
  );

  it('оставляет в навигации только ссылку на вопросы', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Sidebar />
      </MemoryRouter>,
    );
    expect(html.match(/href="[^"]*"/g)).toEqual(['href="/ask"']);
    expect(html).toContain('Спроси Вики');
    expect(html).not.toContain('Обзор проекта');
    expect(html).not.toContain('Поиск по возможностям');
  });
});
