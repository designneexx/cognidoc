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
   * Прочитанное или `undefined`.
   *
   * Раньше метод был синхронным и смотрел только в память, которую наполнял
   * `warmup`. Его не вызывал никто, поэтому память всегда была пуста, а кэш
   * на диске — мёртвым грузом: прогон после падения заново платил за все
   * ответы, хотя они лежали рядом. Теперь промах памяти идёт в порт, и это
   * единственное место, где чтение вообще происходит.
   *
   * Ключи не известны заранее (они считаются из готового промпта), поэтому
   * предварительная загрузка невозможна: читаем по требованию.
   */
  async get<T>(key: string): Promise<T | undefined> {
    const cached = this.memory.get(key);
    if (cached !== undefined) return cached as T;

    const stored = await this.port.get(key);
    if (stored === undefined) return undefined;

    this.memory.set(key, stored);
    return stored as T;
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
