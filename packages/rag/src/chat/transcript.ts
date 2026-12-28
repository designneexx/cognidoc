import type { ChatEvent } from './events';

type Section = { title: string; summary: string; body: string };

/** Итоговый текст для уточнений: готовый раздел заменяет его поток, а не дублирует. */
export function createAnswerTranscript(): { accept(event: ChatEvent): void; text(): string } {
  let plain = '';
  let overview = '';
  const sections = new Map<number, Section>();
  const section = (index: number): Section => {
    let current = sections.get(index);
    if (!current) {
      current = { title: '', summary: '', body: '' };
      sections.set(index, current);
    }
    return current;
  };
  return {
    accept(event) {
      if (event.type === 'answer-reset') {
        plain = '';
        overview = '';
        sections.clear();
      } else if (event.type === 'answer-done') {
        plain = event.text;
        overview = '';
        sections.clear();
      } else if (event.type === 'delta') {
        if (event.section === undefined) plain += event.text;
        else section(event.section).body += event.text;
      } else if (event.type === 'section') section(event.index).title = event.title;
      else if (event.type === 'section-summary') section(event.index).summary = event.summary;
      else if (event.type === 'section-done') {
        sections.set(event.index, { title: event.title, summary: event.summary, body: event.body });
      } else if (event.type === 'answer-summary') overview = event.summary;
    },
    text() {
      return [
        overview,
        plain === overview ? '' : plain,
        ...[...sections]
          .sort(([a], [b]) => a - b)
          .map(([, current]) =>
            [
              current.title ? `## ${current.title}` : '',
              current.body.startsWith(current.summary.replace(/…$/, '')) ? '' : current.summary,
              current.body,
            ]
              .filter(Boolean)
              .join('\n\n'),
          ),
      ]
        .filter(Boolean)
        .join('\n\n');
    },
  };
}
