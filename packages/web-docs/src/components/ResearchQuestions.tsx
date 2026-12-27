import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { ResearchQuestions as Board, RunCredentials, RunState } from '../ask/chat';
import { isTerminal } from '../ask/lifecycle';
import { canFocus, submitResearchFocus } from '../ask/questions';

export function ResearchQuestions({
  board,
  run,
  onRefine,
}: {
  board: Board;
  run?: RunCredentials & { state: RunState };
  onRefine?: (question: string, parent: RunCredentials) => void;
}) {
  const [selected, setSelected] = useState<string[]>();
  const [note, setNote] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const dirty = useRef(false);
  const busy = useRef(false);
  const ids = (selected ?? board.selectedIds).filter((id) =>
    board.items.some((item) => item.id === id),
  );
  useEffect(() => {
    if (!dirty.current) setSelected(undefined);
  }, [board.revision]);

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!run || !onRefine || busy.current) return;
    busy.current = true;
    setPending(true);
    setError('');
    setStatus('');
    try {
      const result = await submitResearchFocus(run, board, ids, note, onRefine);
      dirty.current = false;
      setNote('');
      setStatus(
        result === 'focused' ? 'Выбор принят.' : 'Уточнение добавлено к следующему исследованию.',
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Не удалось отправить уточнение');
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  return (
    <details className="ask__questions" open={board.accepting || !!note || pending || !!error}>
      <summary>
        Оставшиеся вопросы · {board.items.filter((item) => item.status === 'open').length}
      </summary>
      {board.items.length === 0 ? (
        <p>
          {board.accepting
            ? 'Определяю, что нужно проверить. Можно добавить свой вопрос.'
            : 'Открытых вопросов нет. Можно предложить уточнение.'}
        </p>
      ) : null}
      <form onSubmit={(event) => void submit(event)}>
        <ul>
          {board.items.map((item) => (
            <li key={item.id}>
              <label>
                <input
                  type="checkbox"
                  checked={ids.includes(item.id)}
                  disabled={pending}
                  onChange={(event) => {
                    dirty.current = true;
                    setSelected(
                      event.target.checked ? [...ids, item.id] : ids.filter((id) => id !== item.id),
                    );
                  }}
                />
                <span>{item.text}</span>
                <span className="ask__question-state">
                  {item.status === 'resolved' ? 'Выяснено' : 'Открыт'}
                </span>
              </label>
            </li>
          ))}
        </ul>
        <label className="ask__question-note">
          Вопросы и предложения
          <textarea
            value={note}
            onChange={(event) => setNote(event.target.value)}
            maxLength={12_000}
            rows={2}
            disabled={pending}
          />
        </label>
        <button
          type="submit"
          disabled={pending || !run || !onRefine || (ids.length === 0 && !note.trim())}
        >
          Исследовать выбранное
        </button>
        {run && !canFocus(run, board) ? (
          <p>
            {isTerminal(run.state)
              ? 'Выбор начнёт связанное уточнение.'
              : 'Выбор начнёт связанное уточнение после текущего ответа.'}
          </p>
        ) : null}
        {status ? <p role="status">{status}</p> : null}
        {error ? <p role="alert">{error}</p> : null}
      </form>
    </details>
  );
}
