import type { ResearchEvidence } from '../../corpus/types';
import { renderSourceExcerpt } from '../../research/excerpts';
import { allocateByNeed, truncate } from '../../retrieve/budget';
import type { CitationBlock } from '../citations';

const HEADING = [
  'СОХРАНЁННЫЕ МАТЕРИАЛЫ ИССЛЕДОВАНИЯ:',
  'Заметки — выводы модели по указанным источникам, а не независимая проверка.',
  'Сопоставляй их с исходниками. Сокращение исходника ниже не отменяет уже найденных сведений.',
].join('\n');

function entries(evidence: ResearchEvidence) {
  return [
    ...evidence.findings.map((item) => ({
      heading: `Вывод исследователя (${item.sources.join(', ')}):`,
      text: item.text,
      fromLine: undefined,
    })),
    ...evidence.fileDescriptions.map((item) => ({
      heading: `Заметка исследователя о ${item.path}:`,
      text: item.description,
      fromLine: undefined,
    })),
    ...evidence.excerpts.map((item) => ({
      heading: `Выбранный исходник ${item.path}:${item.fromLine}-${item.toLine}:`,
      text: item.text,
      fromLine: item.fromLine,
      path: item.path,
    })),
  ];
}

/** Место для заметок и выбранных строк учитывается до распределения остального кода. */
export function researchEvidenceSize(evidence: ResearchEvidence | undefined): number {
  if (!evidence) return 0;
  const items = entries(evidence);
  if (!items.length) return 0;
  return (
    HEADING.length +
    2 +
    items.reduce(
      (size, item) =>
        size +
        item.heading.length +
        3 +
        item.text.length +
        (item.fromLine === undefined ? 0 : item.text.split('\n').length * 10),
      0,
    )
  );
}

/** Заметки всех файлов получают долю бюджета; отобранные диапазоны сохраняют номера строк. */
export function renderResearchEvidence(
  evidence: ResearchEvidence | undefined,
  budget: number,
  question: string,
  proofs?: CitationBlock[],
): string {
  if (!evidence || !researchEvidenceSize(evidence) || budget <= HEADING.length) return '';
  const items = entries(evidence);
  const wrappers = HEADING.length + items.reduce((size, item) => size + item.heading.length + 3, 2);
  const limits = allocateByNeed(
    items.map(
      (item) =>
        item.text.length + (item.fromLine === undefined ? 0 : item.text.split('\n').length * 10),
    ),
    Math.max(0, budget - wrappers),
  );
  const rendered = items.flatMap((item, index) => {
    const limit = limits[index] ?? 0;
    const text =
      item.fromLine === undefined
        ? truncate(item.text, limit)
        : renderSourceExcerpt(item.text, limit, question, item.fromLine);
    if (!text) return [];
    const rendered = `${item.heading}\n${text}`;
    if (item.fromLine !== undefined)
      proofs?.push({ path: item.path, rendered, raw: text, numbered: true });
    return [rendered];
  });
  return rendered.length ? truncate([HEADING, ...rendered].join('\n\n'), budget) : '';
}
