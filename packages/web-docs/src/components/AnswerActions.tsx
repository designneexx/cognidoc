import { useState } from 'react';
import { rateRun } from '../ask/chat';
import { continuationPrompt, type Refine } from '../ask/questions';
import type { ChatTurn } from '../ask/turn';

export function AnswerActions({
  message,
  question,
  disabled,
  onRefine,
}: {
  message: ChatTurn;
  question?: string;
  disabled: boolean;
  onRefine: Refine;
}) {
  const { run } = message;
  const [helped, setHelped] = useState(false);
  const [ratingPending, setRatingPending] = useState(false);
  const [error, setError] = useState('');

  async function rate(): Promise<void> {
    if (!run || ratingPending || helped) return;
    setRatingPending(true);
    setError('');
    try {
      await rateRun(run, 'good');
      setHelped(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Не удалось сохранить оценку');
    } finally {
      setRatingPending(false);
    }
  }

  return (
    <div className="ask__answer-actions">
      <div className="ask__feedback" aria-label="Действия с ответом">
        {run && (
          <>
            <span>Ответ помог?</span>
            <button
              type="button"
              aria-pressed={helped}
              disabled={ratingPending || helped}
              onClick={() => void rate()}
            >
              Помог
            </button>
          </>
        )}
        <button
          type="button"
          disabled={disabled}
          onClick={() =>
            onRefine(
              continuationPrompt(message, question),
              run,
              message.verification?.details?.read,
            )
          }
        >
          Продолжить исследование
        </button>
        {helped ? <span role="status">Оценка сохранена</span> : null}
      </div>
      {error ? <p role="alert">{error}</p> : null}
    </div>
  );
}
