import type { ResearchGraphNode } from '../ask/researchGraph';

const PENDING_DESCRIPTIONS = [
  'Исходник прочитан. Поведение следует из приведённого кода; подробный анализ ещё не выполнялся.',
  'Исходник прочитан. Описание по результатам исследования ещё не получено.',
];

function withoutRepeatedHeading(text: string, path: string): string {
  const lines = text.trim().split('\n');
  const heading = lines[0]?.trim();
  if (heading === `# ${path}` || heading === path) lines.shift();
  return lines
    .filter((line) => {
      const value = line.trim().replace(/^Назначение: /, '');
      return !PENDING_DESCRIPTIONS.includes(value);
    })
    .join('\n')
    .trim();
}

/** Old stored answers may contain source placeholders rather than model descriptions. */
export function answerNodeDescription(node: ResearchGraphNode): string {
  const description = withoutRepeatedHeading(node.description, node.path);
  const findings = (node.findings ?? []).map((finding) => finding.trim()).filter(Boolean);
  const parts =
    node.descriptionKind === 'research' ? [description, ...findings] : [...findings, description];
  return (
    parts.filter((part, index) => part && parts.indexOf(part) === index).join('\n\n') ||
    'Описание по этому файлу ещё не сформировано.'
  );
}

/** Read order and research round are different counters, even for files read together. */
export function answerNodeStage(node: ResearchGraphNode): string {
  let label: string;
  if (node.descriptionKind === 'research' || node.findings?.some((finding) => finding.trim()))
    label = 'Вывод исследования';
  else if (node.descriptionKind === 'metadata')
    label = node.stage === 'cache' ? 'Сохранённые сведения о файле' : 'Сведения о файле';
  else if (node.descriptionKind === 'analysis' || node.stage === 'documentation')
    label = node.stage === 'cache' ? 'Сохранённая документация' : 'Документация подготовлена';
  else if (node.descriptionKind === 'pending' || node.stage === 'source')
    label = 'Исходник прочитан';
  else label = 'Сохранённый материал';
  return [
    `Чтение ${node.order}`,
    label,
    ...(node.round > 0 ? [`раунд исследования ${node.round}`] : []),
  ].join(' · ');
}
