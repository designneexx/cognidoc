import { describe, expect, it } from 'vitest';
import { resolveDocLink } from '../docs/links';

describe('resolveDocLink', () => {
  it('разворачивает ссылку со страницы файла на справочник', () => {
    const link = resolveDocLink('details/packages/core/src/index_ts.md', '../../../../index.md');

    expect(link).toEqual({ kind: 'page', route: '/index.md' });
  });

  it('разворачивает ссылку с корневой страницы вглубь details', () => {
    const link = resolveDocLink('index.md', './details/packages/core.md');

    expect(link).toEqual({ kind: 'page', route: '/details/packages/core.md' });
  });

  it('сохраняет якорь при переходе на другую страницу', () => {
    const link = resolveDocLink('main.md', './index.md#packagescoresrcindexts');

    expect(link).toEqual({ kind: 'page', route: '/index.md#packagescoresrcindexts' });
  });

  it('оставляет якорь без страницы якорем', () => {
    expect(resolveDocLink('index.md', '#anchor')).toEqual({ kind: 'anchor', hash: '#anchor' });
  });

  it('не трогает внешние адреса', () => {
    const href = 'https://example.com/a';

    expect(resolveDocLink('main.md', href)).toEqual({ kind: 'external', href });
  });
});
