import { describe, expect, it } from 'vitest';
import { parseLenientJson } from '../planner/lenient';

/**
 * Слитый ключ: `"file: packages/a.tsx"`.
 *
 * Это не выдуманная поломка, а то, что реально пришло на запрос про `<select>`:
 * модель поставила двоеточие внутри кавычек, и каждый член объекта стал одной
 * строкой. Разбор обязан вернуть поля, а не «JSON повреждён».
 */

function parsed(raw: string): Record<string, unknown> {
  const result = parseLenientJson(raw);

  if ('problem' in result) throw new Error(result.problem);

  return result.value as Record<string, unknown>;
}

describe('слитый ключ и значение', () => {
  it('делит `"file: путь"` на имя и значение', () => {
    const value = parsed(
      '{"steps":[{"order":1,"title":"заменить","file: packages/a.tsx","action":"правка"}]}',
    );
    const step = (value.steps as Record<string, unknown>[])[0]!;

    expect(step.file).toBe('packages/a.tsx');
    expect(step.title).toBe('заменить');
  });

  it('делит `"path: путь"` в операции', () => {
    const value = parsed('{"operations":[{"op":"patch","path: packages/a.tsx","find":"a"}]}');
    const operation = (value.operations as Record<string, unknown>[])[0]!;

    expect(operation.path).toBe('packages/a.tsx');
  });

  it('делит `"title: текст"` без кавычек вокруг значения', () => {
    const value = parsed('{"steps":[{"order":1,"title: Добавить CSS","file":"a.css"}]}');
    const step = (value.steps as Record<string, unknown>[])[0]!;

    expect(step.title).toBe('Добавить CSS');
  });

  it('не портит исправные ключи и значения с двоеточием', () => {
    const raw = '{"summary":"как в C:\\\\tmp","steps":[{"order":1,"file":"a.ts"}]}';

    expect(parsed(raw).summary).toBe('как в C:\\tmp');
  });

  it('по-прежнему чинит потерянную закрывающую кавычку', () => {
    const value = parsed('{"summary: "делаю", "steps":[{"order: 1", "file": "a.ts"}]}');

    expect(value.summary).toBe('делаю');
    // Числовое поле в слитой записи не превращается в строку.
    expect((value.steps as Record<string, unknown>[])[0]!.order).toBe(1);
  });

  it('ответ целиком: шаги и операции без потерь', () => {
    const raw = JSON.stringify({
      version: 1,
      summary: 'Замена стандартного <select> на кастомный',
      steps: [
        {
          order: 1,
          title: 'Заменить стандартный <select> на кастомный компонент',
          file: 'packages/web-docs/src/components/AskWiki.tsx',
          entity: 'AskWiki',
          place: 'строки 183–189',
          action: 'заменить стандартный <select> на кастомный компонент',
          why: '',
          code: '<CustomSelect value={mode} />',
        },
      ],
      operations: [
        {
          op: 'patch',
          path: 'packages/web-docs/src/components/AskWiki.tsx',
          find: '<select value={mode} />',
          replace: '<CustomSelect value={mode} />',
        },
      ],
    })
      .replace('"file":', '"file:')
      .replace('"path":', '"path:');

    const value = parsed(raw);
    const step = (value.steps as Record<string, unknown>[])[0]!;
    const operation = (value.operations as Record<string, unknown>[])[0]!;

    expect(step.file).toBe('packages/web-docs/src/components/AskWiki.tsx');
    expect(operation.path).toBe('packages/web-docs/src/components/AskWiki.tsx');
  });
});
