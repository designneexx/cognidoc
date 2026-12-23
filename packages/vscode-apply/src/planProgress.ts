type FileProgress = { path: string; detail: string; chars: number };

export type PlanProgress = {
  started: number;
  updated: number;
  outcome: 'running' | 'done' | 'error' | 'stopped';
  stage: string;
  stages: string[];
  selection: { edit: string[]; read: string[]; create: string[]; missing: string[] };
  files: FileProgress[];
  steps: number;
};

export function startProgress(): PlanProgress {
  const now = Date.now();
  return {
    started: now,
    updated: now,
    outcome: 'running',
    stage: 'Подключение',
    stages: [],
    files: [],
    selection: { edit: [], read: [], create: [], missing: [] },
    steps: 0,
  };
}

function paths(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((s): s is string => typeof s === 'string'))]
    : [];
}

const phases = new Map([
  ['select', 'Исследование'],
  ['write', 'Составление плана'],
  ['diff', 'Сравнение файлов'],
]);
const content = new Map([
  ['full', 'целиком'],
  ['partial', 'частично'],
  ['chunks', 'все фрагменты'],
  ['missing', 'недоступен'],
  ['new', 'новый файл'],
]);

export function recordProgress(progress: PlanProgress, event: Record<string, unknown>) {
  progress.updated = Date.now();
  if (event.type === 'stage') {
    progress.stage = phases.get(String(event.stage)) ?? 'Работа над планом';
    if (typeof event.note === 'string' && event.note && progress.stages.at(-1) !== event.note)
      progress.stages.push(event.note);
  } else if (event.type === 'selection') {
    progress.selection = {
      edit: paths(event.edit),
      read: paths(event.read),
      create: paths(event.create),
      missing: paths(event.missing),
    };
  } else if (event.type === 'reading' && typeof event.path === 'string') {
    const kind =
      event.status === 'missing'
        ? 'missing'
        : (event.content ?? (event.truncated ? 'partial' : 'full'));
    const detail = [content.get(String(kind)), event.editable ? 'для правки' : 'для справки']
      .filter(Boolean)
      .join(' · ');
    const file = {
      path: event.path,
      detail,
      chars: typeof event.chars === 'number' ? event.chars : 0,
    };
    const existing = progress.files.findIndex((item) => item.path === file.path);
    if (existing < 0) progress.files.push(file);
    else progress.files[existing] = file;
  } else if (event.type === 'step') progress.steps++;
}
