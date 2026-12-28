import type { AskRequestMessage, ChatEvent, RunState } from './chat';
import type { ChatTurn } from './turn';

export function isTerminal(state: RunState | undefined): boolean {
  return state === 'cancelled' || state === 'completed' || state === 'failed';
}

/** Терминальное состояние не может откатиться из-за запоздавшего ответа control. */
export function withRunState(turn: ChatTurn, state: RunState): ChatTurn {
  if (isTerminal(turn.run?.state)) return turn;
  return {
    ...turn,
    ...(turn.run ? { run: { ...turn.run, state } } : {}),
    questions:
      isTerminal(state) && turn.questions
        ? { ...turn.questions, accepting: false }
        : turn.questions,
    streaming: state === 'running',
    sections: isTerminal(state)
      ? turn.sections?.map((section) => ({ ...section, writing: false }))
      : turn.sections,
    process: turn.process
      ? { ...turn.process, working: state === 'running', error: state === 'failed' }
      : undefined,
  };
}

export function applyResearchEvent(
  turn: ChatTurn,
  event: Extract<ChatEvent, { type: 'run' | 'run-state' | 'research' | 'research-questions' }>,
): ChatTurn {
  if (event.type === 'run')
    return {
      ...turn,
      run: { runId: event.runId, controlToken: event.controlToken, state: 'running' },
    };
  if (event.type === 'run-state') return withRunState(turn, event.state);
  if (event.type === 'research-questions') {
    if (turn.questions && event.revision < turn.questions.revision) return turn;
    return {
      ...turn,
      questions: {
        items: event.items,
        selectedIds: event.selectedIds,
        revision: event.revision,
        accepting: event.accepting,
      },
    };
  }
  return {
    ...turn,
    research: [
      ...(turn.research ?? []),
      {
        round: event.round,
        kind: event.kind,
        note: event.note,
        paths: event.paths,
        edges: event.edges,
      },
    ],
  };
}

/** Текст для читателя остаётся целым. Спорный ответ в следующем запросе
 * представляют только подтверждённые тезисы, без сводки и замечаний Критика. */
function historyText(turn: ChatTurn): string {
  const report = turn.verification;
  if (
    turn.role === 'assistant' &&
    report &&
    (report.refuted.length || report.details?.citations.length || report.details?.claims.length)
  )
    return report.confirmed.map((item) => item.claim).join('\n\n');
  if (turn.sections?.length) {
    return [
      turn.summary,
      ...turn.sections.map((section) => `${section.title}\n${section.body || section.summary}`),
    ]
      .filter(Boolean)
      .join('\n\n');
  }
  return [turn.summary, turn.content].filter(Boolean).join('\n\n');
}

/** Разделы сохраняются в истории; сетевое окно ограничено контрактом API. */
export function historyOf(turns: readonly ChatTurn[]): AskRequestMessage[] {
  const messages = turns
    .map((turn) => ({ role: turn.role, content: historyText(turn) }))
    .filter((turn) => turn.content.trim().length > 0)
    .slice(-20);
  // Исходная лента остаётся целой. Вместе с новым вопросом JSON должен
  // укладываться в лимит HTTP body; исходный ответ уточнения есть у сервера.
  let remaining = 120_000;
  const result: AskRequestMessage[] = [];
  for (const message of [...messages].reverse()) {
    if (remaining <= 0) break;
    const content = message.content.slice(-remaining);
    remaining -= content.length;
    result.unshift({ ...message, content });
  }
  return result;
}
