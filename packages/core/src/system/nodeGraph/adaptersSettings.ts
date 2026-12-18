type Setting = { from: number; to: number; name: string; owner?: string; declaration: string };

function field(from: number, to: number, name: string, owner?: string): Setting {
  return { from, to, name, owner, declaration: owner ? owner + '.' + name : name };
}

/** JSON.parse проверяет грамматику. Токены нужны только для диапазонов в исходном тексте. */
function jsonSettings(content: string): Setting[] {
  try {
    const root = JSON.parse(content);
    if (!root || typeof root !== 'object' || Array.isArray(root)) return [];
  } catch {
    return [];
  }
  const fields: Setting[] = [];
  const stack: Setting[] = [];
  let pending: Setting | undefined;
  let arrayDepth = 0;
  for (const match of content.matchAll(/"(?:\\.|[^"\\])*"|[{}[\]]|[^\s,:{}[\]"]+/g)) {
    const token = match[0];
    const end = match.index + token.length;
    if (token === '[') arrayDepth++;
    if (arrayDepth) {
      // Массив — значение настройки. Индекс меняется при перестановке элементов.
      if (token === ']' && --arrayDepth === 0 && pending) {
        pending.to = end;
        pending = undefined;
      }
      continue;
    }
    if (token === '{') {
      if (pending) stack.push(pending);
      if (stack.length > 32) return [];
      pending = undefined;
    } else if (token === '}') {
      const group = stack.pop();
      if (group) group.to = end;
    } else if (pending) {
      pending.to = end;
      pending = undefined;
    } else {
      const name = JSON.parse(token);
      if (!name) return [];
      pending = field(match.index, end, name, stack.at(-1)?.declaration);
      fields.push(pending);
    }
  }
  return fields;
}

/** Только секции INI и простые YAML-отображения. Списки, анкоры, теги и блочные значения — фрагменты. */
function lineSettings(content: string, ini: boolean): Setting[] {
  const fields: Setting[] = [];
  const stack: { depth: number; item: Setting; indent?: number }[] = [];
  let offset = 0;
  for (const row of content.split('\n')) {
    const start = offset;
    offset += row.length + 1;
    const text = row.trimEnd();
    const end = start + text.length;
    if (!text.trim() || /^\s*#/.test(text) || (ini && /^\s*;/.test(text))) continue;
    const section = ini && /^\[([\w.-]+)\]$/.exec(text);
    if (section) {
      const item = field(start, end, section[1]!);
      fields.push(item);
      stack.splice(0, stack.length, { depth: -1, item });
      continue;
    }
    const hit = ini
      ? /^( *)([\w.-]+)\s*=(.*)$/.exec(text)
      : /^( *)([\w.-]+):(?:\s+(.*))?$/.exec(text);
    if (!hit) return [];
    const value = hit[3]?.trim() ?? '';
    if (!ini && (/^[|>&*!{[?%@]/.test(value) || /:\s/.test(value))) return [];
    if (ini && value.endsWith('\\')) return [];
    const depth = hit[1]!.length;
    while (stack.length && stack.at(-1)!.depth >= depth) stack.pop();
    const parent = stack.at(-1);
    if (!ini && depth && !parent) return [];
    if (parent && !ini) {
      parent.indent ??= depth;
      if (parent.indent !== depth) return [];
    }
    for (const group of stack) group.item.to = end;
    const item = field(start + depth, end, hit[2]!, parent?.item.declaration);
    fields.push(item);
    if (!ini && (!value || value.startsWith('#'))) stack.push({ depth, item });
    if (stack.length > 32) return [];
  }
  return fields;
}

export function settingsOf(ext: string, content: string): Setting[] {
  if (!['.json', '.ini', '.yaml', '.yml'].includes(ext)) return [];
  const fields = ext === '.json' ? jsonSettings(content) : lineSettings(content, ext === '.ini');
  const unique = new Set<string>();
  for (const item of fields) {
    if (item.declaration.length > 256 || unique.has(item.declaration)) return [];
    unique.add(item.declaration);
  }
  return fields;
}
