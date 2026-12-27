import { createHash, randomUUID } from 'node:crypto';
import type { CorePorts, OutputSink, ResponseCache } from '@cognidoc/contracts';
import type { Config } from '../../config';
import { createFsCache } from './fsCache';

/** Учитываем только реально выбранный порт. Чужой ключ не подходит даже при той же модели. */
export function providerCacheKey(ports: Pick<CorePorts, 'llm' | 'customLlm'>): string | undefined {
  const key = (ports.llm ?? ports.customLlm)?.nodeResearchKey;
  if (typeof key !== 'string' || !key.trim()) return undefined;
  return createHash('sha256')
    .update(JSON.stringify([ports.llm ? 'llm' : 'customLlm', key]))
    .digest('hex');
}

const instances = new WeakMap<object, string>();

/** Настройка кэша ответов независима от детерминированного кэша синтаксиса. */
export function createAuthorCache(rootDir: string, config: Config, ports: CorePorts): Cache {
  if (!config.useCache) return new Cache();
  if (!config.dryRun && config.provider) {
    // У программного Provider нет стабильной версии. С явным портом кэша
    // допускаем повтор только для того же объекта в пределах одного процесса.
    if (!ports.cache) return new Cache();
    const id = instances.get(config.provider) ?? randomUUID();
    instances.set(config.provider, id);
    return new Cache(ports.cache, id);
  }
  const id = config.dryRun ? 'dry' : providerCacheKey(ports);
  if (!id) return new Cache();
  return new Cache(ports.cache ?? createFsCache(rootDir, true), id);
}

export class Cache {
  private readonly memory = new Map<string, unknown>();

  constructor(
    private readonly port: ResponseCache | undefined = undefined,
    private readonly provider: string = '',
  ) {}

  key(role: string, promptVersion: string, input: unknown): string {
    return createHash('sha256')
      .update(JSON.stringify([this.provider, role, promptVersion, input]))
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
    if (!this.port) return undefined;
    const cached = this.memory.get(key);
    if (cached !== undefined) return cached as T;

    const stored = await this.port.get(key);
    if (stored === undefined) return undefined;

    this.memory.set(key, stored);
    return stored as T;
  }

  /**
   * Записать ответ. Ожидание важно: порт может быть асинхронным (база,
   * внешний кэш), и без `await` запись терялась при первом же обрыве —
   * ровно тогда, когда кэш и нужен. Сбой записи прогон не роняет: это
   * один лишний вызов модели, а не потеря результата.
   */
  async set<T>(key: string, role: string, value: T): Promise<void> {
    if (!this.port) return;
    this.memory.set(key, value);

    try {
      await this.port.set({ key, role, createdAt: new Date().toISOString(), value });
    } catch {
      // Кэш не критичен: не записался — просто заплатим за вызов.
    }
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
