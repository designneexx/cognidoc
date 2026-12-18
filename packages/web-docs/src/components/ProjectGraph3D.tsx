import type { AnswerResearchGraph } from '../ask/researchGraph';
import { AnswerGraphScene } from './AnswerGraphScene';

/** Отображает файлы и связи конкретного ответа Спроси Вики. */
export function ProjectGraph3D({
  answerGraph,
  onUnavailable = () => undefined,
}: {
  answerGraph: AnswerResearchGraph;
  onUnavailable?: () => void;
}) {
  return <AnswerGraphScene graph={answerGraph} onUnavailable={onUnavailable} />;
}
