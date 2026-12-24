(() => {
  const api = acquireVsCodeApi();
  const el = (id) => document.getElementById(id);
  const post = (type, args = {}) => api.postMessage({ type, ...args });
  const input = el('input');
  const list = el('messages');
  const drafts = new Map();
  const keyOf = (s) => s.mode + '/' + (s.active || '');
  let state = { mode: 'wiki', busy: false };
  const node = (tag, text, cls) => {
    const result = document.createElement(tag);
    if (text) result.textContent = text;
    if (cls) result.className = cls;
    return result;
  };

  // Ответ и логи остаются текстом. Внешние ссылки, HTML и команды не исполняются.
  function markdown(parent, text) {
    let code;
    for (const line of text.split(/\r?\n/)) {
      if (/^\s*\x60{3}/.test(line)) {
        if (code) code = undefined;
        else {
          code = node('pre');
          parent.append(code);
        }
      } else if (code) code.append(line + '\n');
      else {
        const heading = /^#{1,6} +/.exec(line);
        const block = node('div', '', heading ? 'heading' : line ? 'line' : 'space');
        const parts = line
          .slice(heading?.[0].length || 0)
          .replace(/^(\s*)[-*] /, '$1• ')
          .split(/(\x60[^\x60]+\x60|\*\*[^*]+\*\*)/g);
        for (const part of parts) {
          if (/^\x60.+\x60$/.test(part)) block.append(node('code', part.slice(1, -1)));
          else if (/^\*\*.+\*\*$/.test(part)) block.append(node('strong', part.slice(2, -2)));
          else block.append(part);
        }
        parent.append(block);
      }
    }
  }

  function welcome(plan) {
    const intro = node('div', '', 'welcome');
    intro.append(
      node('h2', plan ? 'Что нужно изменить?' : 'С чего начнём?'),
      node(
        'p',
        plan
          ? 'Опишите задачу. Сравните версии файлов и подтвердите правки. Затем выберите проверки.'
          : 'Задайте вопрос об открытой галактике. Вики найдёт нужные файлы и объяснит связи.',
      ),
    );
    for (const prompt of plan
      ? ['Добавь тесты для ', 'Исправь ошибку в ']
      : ['Как устроен запуск галактики?', 'Какие модули зависят от ']) {
      const btn = node('button', prompt.trimEnd() + (prompt.endsWith(' ') ? '…' : ''));
      btn.onclick = () => {
        input.value = prompt;
        enable();
        input.focus();
      };
      intro.append(btn);
    }
    return intro;
  }

  function enable() {
    el('send').disabled = state.busy || state.remote || !!state.blocked || !input.value.trim();
    el('disk').disabled = state.busy || !input.value.trim();
    drafts.set(keyOf(state), input.value);
  }

  const duration = (ms) => {
    const seconds = Math.max(0, Math.floor(ms / 1000));
    return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
  };
  let running;
  function tick() {
    if (!running) return;
    const now = Date.now();
    const gap = now - running.updated;
    el('timer').textContent =
      running.stage +
      ' · ' +
      duration(now - running.started) +
      (gap >= 15000 ? ' · Без новых событий ' + duration(gap) : '');
  }
  setInterval(tick, 1000);

  function trace(progress) {
    const active = progress.outcome === 'running';
    const titles = {
      running: 'Составляю план',
      done: 'План готов',
      error: 'План не составлен',
      stopped: 'Остановлено',
    };
    const block = node('details', '', 'trace ' + progress.outcome);
    const old = list.querySelector('details[data-start="' + progress.started + '"]');
    block.dataset.start = String(progress.started);
    block.open = old && old.classList.contains(progress.outcome) ? old.open : active;
    const elapsed = active ? '' : ' · ' + duration(progress.updated - progress.started);
    block.append(node('summary', titles[progress.outcome] + elapsed));
    const counts = node(
      'div',
      'Файлов · ' + progress.files.length + '   Шагов · ' + progress.steps,
      'counts',
    );
    block.append(counts);
    const names = {
      edit: 'Для правки',
      read: 'Для справки',
      create: 'Создать',
      missing: 'Не найдены',
    };
    for (const [key, paths] of Object.entries(progress.selection)) {
      if (!paths.length) continue;
      const group = node('details');
      group.className = key;
      group.open = !!old?.querySelector('.' + key)?.open;
      group.append(node('summary', names[key] + ' · ' + paths.length));
      for (const path of paths) group.append(node('div', path, 'file'));
      block.append(group);
    }
    for (const [i, note] of progress.stages.entries()) {
      const latest = i === progress.stages.length - 1;
      const mark = latest && active ? '● ' : latest && progress.outcome !== 'done' ? '■ ' : '✓ ';
      block.append(node('div', mark + note, latest && active ? 'current' : 'stage'));
    }
    for (const file of progress.files) {
      const line = node('div', file.path, 'file');
      line.append(node('small', file.detail + ' · ' + file.chars.toLocaleString('ru-RU') + ' зн.'));
      block.append(line);
    }
    return block;
  }

  function render(next) {
    const switched =
      state.mode !== next.mode || state.folder !== next.folder || state.active !== next.active;
    if (
      switched &&
      state.active === undefined &&
      next.busy &&
      next.mode === state.mode &&
      next.active
    )
      drafts.set(keyOf(next), input.value);
    const stick = switched || list.scrollTop + list.clientHeight >= list.scrollHeight - 55;
    if (state.revision !== next.revision) {
      drafts.clear();
      input.value = el('feedback').value = '';
      el('context').hidden = true;
    }
    if (state.feedback !== next.feedback || switched) el('context').hidden = true;
    state = next;
    const plan = state.mode === 'plan';
    if (switched) input.value = drafts.get(keyOf(state)) ?? state.draft ?? '';
    el('history').hidden = !state.synced;
    const chats = el('chats');
    const choices = [new Option('Новый диалог', '')];
    for (const c of state.chats || []) {
      const prefix =
        (c.pinned ? '★ ' : '') +
        (c.live ? '● ' : '') +
        (c.mode === 'askShort' ? 'Кратко · ' : c.mode === 'reasoning' ? 'Рассуждения · ' : '');
      choices.push(new Option(prefix + c.title, c.id));
    }
    const optionKey = JSON.stringify(choices.map((c) => [c.text, c.value]));
    if (chats.dataset.key !== optionKey) {
      chats.dataset.key = optionKey;
      chats.replaceChildren(...choices);
    }
    chats.value = state.active || '';
    chats.disabled = state.busy;
    el('pin').textContent = state.pinned ? '★' : '☆';
    el('pin').title = state.pinned ? 'Открепить чат' : 'Закрепить чат';
    el('pin').setAttribute('aria-label', el('pin').title);
    el('pin').disabled = el('delete').disabled = !state.active || state.busy || state.remote;
    const scope = el('scope');
    scope.hidden = !state.galaxy;
    if (state.galaxy) {
      const name = state.scope === 'all' ? state.galaxy : state.scope.galaxyName;
      scope.replaceChildren(
        new Option('Вся вселенная', 'all'),
        new Option('Галактика · ' + name, 'local'),
      );
      scope.value = state.scope === 'all' ? 'all' : 'local';
      scope.disabled = state.busy || !!state.active;
    }
    const remote = state.remote && !state.busy;
    el('sync').textContent = state.syncIssue || (remote ? 'Ответ поступает из другого окна…' : '');
    el('sync').hidden = !el('sync').textContent;
    for (const id of ['wiki', 'plan'])
      el(id).setAttribute('aria-pressed', String(id === state.mode));
    for (const id of ['wiki', 'plan', 'new', 'check', 'docs', 'folder', 'apply', 'repair'])
      el(id).disabled = state.busy;
    el('folder').disabled = state.busy || !state.multi;
    el('folder').textContent = (state.folder || 'Выбрать галактику') + (state.multi ? ' ▾' : '');
    el('check').hidden = !plan;
    el('notice').hidden = !state.stale;
    el('blocked').hidden = !state.blocked || state.busy;
    el('dirtyFiles').textContent = state.blocked?.join('\n') || '';
    el('git').hidden = !state.warning;
    if (state.warning) {
      el('git').className = 'alert ' + state.warning.level;
      el('git').replaceChildren(
        node('strong', state.warning.title),
        node('div', state.warning.detail),
      );
    }
    el('status').hidden = !state.busy;
    el('status').textContent = state.status;
    el('stop').hidden = !state.busy || !state.cancellable;
    el('send').hidden = state.busy;
    el('send').textContent = state.blocked
      ? 'Ожидаю сохранения'
      : plan
        ? 'Составить план ↑'
        : 'Отправить ↑';
    el('actions').hidden = !plan || !state.proposalId || state.busy;
    el('diffs').replaceChildren(
      ...state.files.map((file, index) => {
        const btn = node('button', '±  ' + file);
        btn.title = 'Сравнить в редакторе';
        btn.onclick = () => post('diff', { index });
        return btn;
      }),
    );
    el('apply').hidden = !state.apply;
    el('apply').disabled = state.busy || !state.apply;
    el('reject').disabled = state.busy || !state.proposalId;
    el('repair').hidden = !state.feedback || !el('context').hidden;
    el('feedback').disabled = input.disabled = state.busy || state.remote;
    input.placeholder = plan ? 'Опишите задачу или уточните план' : 'Задайте вопрос о галактике';
    enable();
    const content = document.createDocumentFragment();
    running = undefined;
    if (!state.entries.length) content.append(welcome(plan));
    for (const entry of state.entries) {
      if (!entry.content && !entry.progress && !entry.trace?.length) continue;
      const block = node('article', '', entry.role);
      if (entry.role === 'assistant') {
        block.append(node('div', plan ? 'Планировщик' : 'Спроси Вики', 'byline'));
        if (entry.progress) {
          if (entry.progress.outcome === 'running') running = entry.progress;
          block.append(trace(entry.progress));
          if (entry.content && ['error', 'stopped'].includes(entry.progress.outcome))
            block.append(node('strong', 'Незавершённый черновик'));
        }
        if (entry.trace?.length) {
          const details = node('details', '', 'trace');
          details.append(node('summary', 'Ход работы · ' + entry.trace.length));
          for (const note of entry.trace) details.append(node('div', note, 'stage'));
          block.append(details);
        }
        markdown(block, entry.content);
      } else block.textContent = entry.content;
      content.append(block);
    }
    list.replaceChildren(content);
    el('timer').hidden = !running;
    tick();
    if (stick) list.scrollTop = list.scrollHeight;
  }

  el('chats').onchange = () =>
    el('chats').value ? post('open', { id: el('chats').value }) : post('clear');
  el('scope').onchange = () => post('scope', { value: el('scope').value });
  for (const action of ['pin', 'delete'])
    el(action).onclick = () => post(action, { id: state.active });
  for (const mode of ['wiki', 'plan']) el(mode).onclick = () => post('mode', { mode });
  for (const type of ['folder', 'check', 'docs', 'stop']) el(type).onclick = () => post(type);
  for (const type of ['apply', 'reject'])
    el(type).onclick = () => {
      if (state.busy || !state.proposalId) return;
      el('apply').disabled = el('reject').disabled = true;
      post(type, { id: state.proposalId });
    };
  el('new').onclick = () => {
    input.value = '';
    enable();
    el('context').hidden = true;
    post('clear');
  };
  el('repair').onclick = () => {
    el('context').hidden = false;
    el('repair').hidden = true;
    el('feedback').value = state.feedback.slice(0, 7600);
    if (!input.value.trim())
      input.value =
        'Исправь оставшиеся ошибки с учётом результатов проверок. Проверь текущее состояние файлов, сохрани уже внесённые изменения и не повторяй их.';
    enable();
    input.focus();
  };
  el('remove').onclick = () => {
    el('context').hidden = true;
    el('repair').hidden = false;
  };
  input.oninput = enable;
  input.onkeydown = (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      input.form.requestSubmit();
    }
  };
  function submit(disk) {
    if (state.busy || state.remote || !input.value.trim() || (state.blocked && !disk)) return;
    el('disk').disabled = el('send').disabled = true;
    post('send', {
      disk,
      text: input.value,
      feedback: el('context').hidden ? '' : el('feedback').value,
    });
  }
  el('disk').onclick = () => submit(true);
  input.form.onsubmit = (event) => {
    event.preventDefault();
    submit(false);
  };
  window.addEventListener('message', ({ data }) => {
    if (data.type === 'sent') {
      drafts.delete(data.mode + '/');
      drafts.delete(keyOf(state));
      if (data.mode === state.mode) {
        input.value = '';
        el('context').hidden = true;
      }
    } else if (data.type === 'state') render(data);
  });
  post('ready');
})();
