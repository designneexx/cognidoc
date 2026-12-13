import { useState, type FormEvent } from 'react';
import { rateRun, type FeedbackRating, type RunCredentials } from '../ask/chat';

export function AnswerActions({
  run,
  disabled,
  onRefine,
}: {
  run: RunCredentials;
  disabled: boolean;
  onRefine: (question: string, parent: RunCredentials) => void;
}) {
  const [rating, setRating] = useState<FeedbackRating>();
  const [ratingPending, setRatingPending] = useState(false);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');

  async function rate(value: FeedbackRating): Promise<void> {
    if (ratingPending) return;
    setRatingPending(true);
    setError('');
    try {
      await rateRun(run, value);
      setRating(value);
      if (value === 'bad') setOpen(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Не удалось сохранить оценку');
    } finally {
      setRatingPending(false);
    }
  }

  function refine(event: FormEvent): void {
    event.preventDefault();
    if (disabled || !draft.trim()) return;
    onRefine(draft.trim(), run);
    setOpen(false);
    setDraft('');
  }

  return (
    <div className="ask__answer-actions">
      <div className="ask__feedback" aria-label="Оценка ответа">
        <span>Ответ помог?</span>
        <button
          type="button"
          aria-pressed={rating === 'good'}
          disabled={ratingPending}
          onClick={() => void rate('good')}
        >
          Помог
        </button>
        <button
          type="button"
          aria-pressed={rating === 'bad'}
          disabled={ratingPending}
          onClick={() => void rate('bad')}
        >
          Нужно улучшить
        </button>
        <button type="button" disabled={disabled} onClick={() => setOpen((value) => !value)}>
          Продолжить исследование
        </button>
        {rating ? <span role="status">Оценка сохранена</span> : null}
      </div>
      {error ? <p role="alert">{error}</p> : null}
      {open ? (
        <form className="ask__refinement" onSubmit={refine}>
          <label>
            Что проверить или объяснить подробнее?
            <textarea
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              disabled={disabled}
              maxLength={120_000}
              rows={3}
            />
          </label>
          <button type="submit" disabled={disabled || !draft.trim()}>
            Исследовать с уточнением
          </button>
        </form>
      ) : null}
    </div>
  );
}
