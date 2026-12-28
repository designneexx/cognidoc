import type { ProcLine, Process } from './turn';

export function pushLine(process: Process, line: ProcLine): Process {
  // Одинаковые подряд идущие «читаю» сливаются в одну строку: иначе на разделе
  // из десяти единиц панель превращается в столбик из десяти одинаковых строк.
  const last = process.lines.at(-1);

  if (line.kind === 'reading' && last?.kind === 'reading') {
    const files = [...(last.files ?? [])];

    for (const file of line.files ?? []) {
      const at = files.findIndex((item) => item.path === file.path);

      if (at === -1) files.push(file);
      else files[at] = file;
    }

    const merged: ProcLine = {
      kind: 'reading',
      paths: [...new Set([...last.paths, ...line.paths])],
      chars: last.chars + line.chars,
      unavailable: [...new Set([...last.unavailable, ...line.unavailable])],
      ...(files.length > 0 ? { files } : {}),
    };

    return { ...process, lines: [...process.lines.slice(0, -1), merged] };
  }

  return { ...process, lines: [...process.lines, line] };
}

/** Стадии превращаются в одну строку «что происходит», а не в список. */
export function withStage(process: Process, note: string, verification = false): Process {
  const last = process.lines.at(-1);
  const stage: ProcLine = {
    kind: 'stage',
    note,
    done: false,
    ...(verification && { verification }),
  };

  if (last?.kind === 'stage' && !!last.verification === verification) {
    return {
      ...process,
      lines: [...process.lines.slice(0, -1), stage],
    };
  }

  return pushLine(process, stage);
}
