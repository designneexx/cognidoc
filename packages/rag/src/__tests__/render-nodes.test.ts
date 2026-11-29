import { describe, expect, it } from 'vitest';
import { renderPage } from '../corpus/render';
import type { RawNode, RawPage } from '../corpus/types';

/**
 * Отсутствие входящих связей — утверждение разбора, и оно должно быть видно
 * в тексте страницы. Молчание читалось как «сущность не используется», хотя
 * публичная сущность может вызываться только снаружи.
 */

function node(name: string, dependents: RawNode['dependents'] = []): RawNode {
  return {
    name,
    kind: 'функция',
    description: 'делает что-то',
    relPath: 'src/index.ts',
    fromLine: 1,
    toLine: 3,
    dependencies: [],
    dependents,
  };
}

function page(nodes: RawNode[]): RawPage {
  return { relPath: 'src/index.ts', nodes };
}

describe('страница о сущностях', () => {
  it('печатает реальные входящие связи с адресом', () => {
    const text = renderPage(
      page([
        node('Bench', [
          {
            name: 'createBench',
            relPath: 'src/example.ts',
            fromLine: 4,
            toLine: 4,
            usages: [{ relPath: 'src/example.ts', line: 4, text: 'new Bench()' }],
          },
        ]),
      ]),
    );

    expect(text).toContain('Используется в:');
    expect(text).toContain('src/example.ts:4 — new Bench()');
  });

  it('явно говорит, что входящих связей не найдено', () => {
    const text = renderPage(page([node('helper')]));

    expect(text).toContain('Входящих связей в документации не найдено');
  });
});
