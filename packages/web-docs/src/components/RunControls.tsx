import type { RunAction, RunState } from '../ask/chat';
import { isTerminal } from '../ask/lifecycle';

export function RunControls({
  state,
  ready,
  busy,
  onControl,
}: {
  state?: RunState;
  ready: boolean;
  busy: boolean;
  onControl: (action: RunAction) => void;
}) {
  if (isTerminal(state)) return null;
  return (
    <div className="ask__run-controls">
      <button
        type="button"
        disabled={!ready || busy}
        onClick={() => onControl(state === 'paused' ? 'resume' : 'pause')}
      >
        {state === 'paused' ? 'Продолжить' : 'Пауза'}
      </button>
      <button type="button" disabled={busy} onClick={() => onControl('stop')}>
        Остановить
      </button>
    </div>
  );
}
