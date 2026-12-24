import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../components/AskWiki', () => ({
  AskWiki: ({ active }: { active: boolean }) =>
    active ? <section data-page="ask">Спроси Вики</section> : null,
}));

const { WikiRoutes } = await import('../App');
const { Sidebar } = await import('../components/Sidebar');

describe('режимы приложения', () => {
  it('открывает визуализацию отдельно от чатов и оставляет загрузку видимой', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/visualization']}>
        <Sidebar />
        <WikiRoutes />
      </MemoryRouter>,
    );
    expect(html).toContain('href="/visualization"');
    expect(html).toContain('Загружаю структуру галактики');
    expect(html).not.toContain('data-page="ask"');
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
  });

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

  it('показывает создание чата, отдельные режимы и действия над разговором', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Sidebar />
      </MemoryRouter>,
    );
    expect(html).toMatch(/href="\/ask\/[^"]+"/);
    expect(html).toContain('Новый чат');
    expect(html).toContain('Режим нового чата');
    expect(html).toContain('Закрепить чат');
    expect(html).toContain('Удалить чат');
    expect(html).toContain('Рассуждения');
    expect(html).toContain('Планировщик правок');
    expect(html).toContain('Спроси Вики');
    expect(html).not.toContain('Обзор галактики');
    expect(html).not.toContain('Поиск по возможностям');
  });
});
