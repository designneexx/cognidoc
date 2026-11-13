import { describe, expect, it } from 'vitest';
import { extractCalls } from '../calls/extract';

/**
 * Разбор кода проверяется на обещаниях, ради которых анализатор и заведён:
 * вызов отличается от упоминания, обработчик события — от обычного вызова,
 * а `fetch` распознаётся вместе с методом и путём.
 */

const read = (relPath: string, text: string) => extractCalls(relPath, text);

describe('извлечение вызовов', () => {
  it('видит прямой вызов функции по имени', () => {
    const { functions } = read(
      'a.ts',
      `export function outer() {\n  inner();\n}\nfunction inner() {}`,
    );

    const outer = functions.find((fn) => fn.name === 'outer');
    expect(outer?.calls.map((call) => `${call.kind}:${call.name}`)).toContain('calls:inner');
  });

  it('отличает вызов метода от прямого вызова', () => {
    const { functions } = read('a.ts', `function f(wiki) {\n  wiki.chat('q');\n}`);

    const call = functions[0]?.calls[0];
    expect(call?.kind).toBe('method-call');
    expect(call?.name).toBe('chat');
  });

  it('понимает обработчик события в JSX', () => {
    const { functions } = read(
      'a.tsx',
      `export function Form() {\n  return <form onSubmit={handleSubmit}><button onClick={stop} /></form>;\n}`,
    );

    const handlers = functions[0]?.calls.filter((call) => call.kind === 'event-handler');
    expect(handlers?.map((call) => call.name)).toEqual(['handleSubmit', 'stop']);
  });

  it('узнаёт fetch с методом и путём', () => {
    const { functions } = read(
      'a.ts',
      `function send() {\n  return fetch('/api/chat', { method: 'POST', body: x });\n}`,
    );

    const call = functions[0]?.calls.find((item) => item.kind === 'http-request');
    expect(call?.http).toEqual({ method: 'POST', path: '/api/chat' });
  });

  it('по умолчанию считает запрос GET', () => {
    const { functions } = read('a.ts', `function load() {\n  fetch('/api/documentation');\n}`);

    expect(functions[0]?.calls[0]?.http).toEqual({ method: 'GET', path: '/api/documentation' });
  });

  it('не принимает импорт за вызов', () => {
    const { functions, moduleCalls } = read(
      'a.ts',
      `import { runChat } from './chat';\nexport function f() { runChat(); }`,
    );

    expect(moduleCalls).toEqual([]);
    expect(functions[0]?.calls.map((call) => call.name)).toEqual(['runChat']);
  });

  it('индексирует вложенные функции отдельно, а не приписывает их родителю', () => {
    const { functions } = read(
      'a.tsx',
      `export function Form() {\n  function onSubmit(e) { send(); }\n  return <form onSubmit={onSubmit} />;\n}`,
    );

    const form = functions.find((fn) => fn.name === 'Form');
    const submit = functions.find((fn) => fn.name === 'onSubmit');

    expect(submit?.calls.map((call) => call.name)).toEqual(['send']);
    // Родитель получает только подписку, а тело обработчика — не его.
    expect(form?.calls.map((call) => call.name)).toEqual(['onSubmit']);
    expect(form?.calls[0]?.kind).toBe('event-handler');
  });

  it('запоминает, откуда пришли имена', () => {
    const { imports } = read(
      'a.ts',
      `import { runChat as chat } from '../ask/chat';\nimport type { X } from '@cognidoc/rag';`,
    );

    expect(imports).toEqual(
      expect.arrayContaining([
        { local: 'chat', from: '../ask/chat', imported: 'runChat' },
        { local: 'X', from: '@cognidoc/rag', imported: 'X' },
      ]),
    );
  });

  it('не падает на синтаксически битом файле', () => {
    expect(() => read('a.ts', `function f( {`)).not.toThrow();
  });
});
