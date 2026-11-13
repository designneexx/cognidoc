import { createHash } from 'node:crypto';
import type { OutputSink, ResponseCache } from '@cognidoc/contracts';

/**
 * SystemModel. Кэш ответов авторов и след прогона.
 *
 * Старые классы `Cache` и `RunArtifacts` переписаны на порты. Кэш предварительно
 * прогревается (`warmup`) в начале фазы, после чего `get` работает синхронно
 * из памяти. Это сохраняет прежний интерфейс `consult` без переписывания всех
 * вызовов через `await`.
 */

export class Cache {
  private readonly memory = new Map<string, unknown>();

  constructor(private readonly port: ResponseCache) {}

  static key(role: string, promptVersion: string, input: unknown): string {
    return createHash('sha256')
      .update(role)
      .update(' ')
      .update(promptVersion)
      .update(' ')
      .update(JSON.stringify(input))
      .digest('hex')
      .slice(0, 32);
  }

  /**
   * Предварительная загрузка кэша для заданных ключей.
   *
   * Вызывается в начале фазы: после неё все `get` работают синхронно из памяти.
   * Если ключи не известны заранее (фаза 3 — по каждой компоненте), прогрев
   * не делается, и `get` вернёт `undefined`.
   */
  async warmup(keys: string[]): Promise<void> {
    await Promise.all(
      keys.map(async (key) => {
        const value = await this.port.get(key);
        if (value !== undefined) this.memory.set(key, value);
      }),
    );
  }

  get<T>(key: string): T | undefined {
    return this.memory.get(key) as T | undefined;
  }

  set<T>(key: string, role: string, value: T): void {
    this.memory.set(key, value);
    this.port.set({ key, role, createdAt: new Date().toISOString(), value });
  }
}

/** Артефакты фаз: человекочитаемый след прогона, отдельно от кэша. */
export class RunArtifacts {
  constructor(private readonly port: OutputSink) {}

  write(phase: string, payload: unknown): void {
    this.port.writeTrace?.({ phase, payload });
  }

  /**
   * Ответ модели целиком, как пришёл. Нужен там, где ответ не разобрался:
   * сообщение в консоли объясняет, что случилось, а разбираться с тем,
   * что именно ответила модель, можно только по полному тексту.
   *
   * Возвращает путь для сообщения или пустую строку, если записать не удалось.
   */
  async writeText(name: string, text: string): Promise<string> {
    const location = await this.port.writeFailure?.({ name, text });
    return location ?? '';
  }

  get path(): string {
    return this.port.traceLocation ?? '';
  }
}
