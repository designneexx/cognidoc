import type { PublicationProgress } from '@cognidoc/contracts';

type Event = Parameters<PublicationProgress>[0];

const labels: Record<Event['stage'], string> = {
  render: 'сборка',
  file: 'файл',
  prepare: 'подготовка индекса',
  lock: 'блокировка проекта',
  check: 'проверка индекса',
  split: 'разбиение',
  vectors: 'векторы',
  commit: 'публикация в базе',
  cleanup: 'очистка',
  done: 'фаза завершена · 100%',
  failed: 'ошибка публикации',
};

function duration(ms: number): string {
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 60) return `${seconds} с`;
  return [`${Math.floor(seconds / 60)} мин`, seconds % 60 ? `${seconds % 60} с` : '']
    .filter(Boolean)
    .join(' ');
}

function mib(bytes: number): string {
  const value = bytes / (1024 * 1024);
  if (value > 0 && value < 0.1) return '<0,1';
  return Number(value.toFixed(1)).toString().replace('.', ',');
}

function line(event: Event, elapsed: number, waiting = 0): string {
  const { stage, done, total, message } = event;
  const fields = ['14', labels[stage]];
  if (total > 0 && (stage === 'file' || stage === 'split' || stage === 'vectors')) {
    const file = stage === 'file';
    const units = stage === 'split' ? 'документов' : 'фрагментов';
    fields.push(
      done > 0 && done * 100 < total ? '<1%' : `${Math.floor((100 * done) / total)}%`,
      file ? `${mib(done)}/${mib(total)} МиБ` : `${units} ${done}/${total}`,
    );
    const left = total - done;
    if (left > 0) {
      fields.push(`осталось ${file ? mib(left) + ' МиБ' : left}`);
      // Первые обзоры крупнее карточек, первый запрос к модели включает прогрев.
      const enoughSamples = stage === 'file' || done >= total * 0.05;
      if (!waiting && done > 0 && enoughSamples && elapsed >= 1000) {
        fields.push(`≈ ${duration((elapsed * left) / done)}`);
      }
    }
  }
  if (waiting) fields.push(`ожидание ${duration(waiting)}`);
  return `[${fields.join(' · ')}] ${message}`;
}

/** Доли и скорость считаются по текущей операции. Итог всей фазы подтверждает порт. */
export async function withPublicationProgress<T>(
  write: (line: string) => void,
  task: (progress: PublicationProgress) => Promise<T>,
): Promise<T> {
  let latest: Event | undefined;
  let startedAt = 0;
  let advancedAt = 0;
  let printedAt = 0;
  let printedDone = 0;

  const timer = setInterval(() => {
    if (!latest || latest.stage === 'done' || latest.stage === 'failed') return;
    write(line(latest, 0, Date.now() - advancedAt));
  }, 10_000);
  timer.unref();

  try {
    return await task((event) => {
      const now = Date.now();
      const start = latest?.stage !== event.stage || latest.total !== event.total;
      const advanced = start || latest?.done !== event.done;
      const notice = !event.total && latest?.message !== event.message;
      // Сообщение может смениться до подтверждения записи очередной порции.
      latest = event;
      if (!advanced && !notice) return;
      if (start) startedAt = now;
      advancedAt = now;
      timer.refresh();

      // Даже быстрые операции показывают четверти, долгие обновляются каждые 5 с.
      if (
        !start &&
        event.done < event.total &&
        event.done - printedDone < event.total / 4 &&
        now - printedAt < 5000
      )
        return;
      printedAt = now;
      printedDone = event.done;
      write(line(event, now - startedAt));
    });
  } finally {
    clearInterval(timer);
  }
}
