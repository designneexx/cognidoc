import { marked, type Token } from 'marked';

const words = /\p{L}/u;

// Жирный заголовок занимает строку или отделяется от текста двоеточием.
// «**Итог** передаётся вызывающему коду» — обычное предложение.
const label = /^(\*\*|__)(.+?)\1(.*)$/u;

function sectionLabel(line: string): string | undefined {
  const match = label.exec(line.trim());
  if (!match || !words.test(match[2])) return;
  const rest = match[3].trim();
  if (!rest || match[2].endsWith(':')) return rest;
  if (rest.startsWith(':')) return rest.slice(1);
}

/** Проверяем структуру, сохраняя исходный Markdown, номера разделов и адреса строк. */
export function inspectNodeArticle(markdown: string): { markdown: string; problem?: string } {
  const blocks = marked.lexer(markdown);
  // Markdown допускает конец документа вместо закрывающей ограды, но ответ мог оборваться.
  let unclosed = false;
  marked.walkTokens(blocks, (t) => {
    if (t.type !== 'code' || t.codeBlockStyle === 'indented') return;
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(t.raw)?.[1];
    const close = /\n {0,3}(`{3,}|~{3,})$/.exec(t.raw.trimEnd())?.[1];
    if (open && !close?.startsWith(open)) unclosed = true;
  });
  if (unclosed) return { markdown, problem: 'Заверши пример и закрой блок кода той же оградой.' };

  let allowLabels = false;
  const sections: { depth: number; body: boolean }[] = [];
  function heading(depth: number) {
    sections.push({ depth, body: false });
  }

  function body(text: string) {
    const section = sections.at(-1);
    if (section && words.test(text)) section.body = true;
  }

  function inspect(block: Token) {
    if (block.type === 'heading') {
      if (words.test(block.text)) heading(block.depth);
    } else if (block.type === 'list' && block.ordered) {
      for (const item of block.items) item.tokens.forEach(inspect);
    } else if (block.type === 'paragraph' || block.type === 'text') {
      if (!allowLabels) return body(block.text);
      // В одном абзаце могут идти несколько заголовков без пустых строк.
      const text =
        block.tokens
          ?.map((t) => (t.type === 'codespan' ? t.raw.replaceAll('\n', ' ') : t.raw))
          .join('') ?? block.text;
      for (const line of text.split('\n')) {
        const rest = sectionLabel(line);
        if (rest !== undefined) heading(7);
        body(rest ?? line);
      }
    } else if (['list', 'table', 'blockquote', 'code'].includes(block.type)) {
      body(block.type === 'code' ? block.text : block.raw);
    }
  }

  blocks.forEach(inspect);
  // В статье с обычными заголовками выделение может быть всем текстом раздела.
  if (sections.filter((s) => s.body).length < 2) {
    sections.length = 0;
    allowLabels = true;
    blocks.forEach(inspect);
  }
  // Название статьи и родитель с подразделами допустимы без введения.
  if (sections.some((s, i) => i > 0 && !s.body && (sections[i + 1]?.depth ?? 0) <= s.depth)) {
    return {
      markdown,
      problem:
        'Один из разделов пуст. Допиши объяснение под каждым заголовком или удали пустой раздел.',
    };
  }
  if (sections.filter((s) => s.body).length < 2) {
    return {
      markdown,
      problem:
        'Нужны минимум два содержательных раздела. Оформи каждый отдельным Markdown-заголовком и раскрой его текстом.',
    };
  }
  return { markdown };
}
