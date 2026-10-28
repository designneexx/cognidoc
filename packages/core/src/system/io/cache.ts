import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * SystemModel. Кэш ответов авторов.
 *
 * Ключ — хеш от (роль, версия промпта, весь вход). Значит: не изменился файл
 * и не изменился промпт — ответ берётся с диска бесплатно. Это то, что делает
 * отладку многофазного пайплайна возможной: правишь девятую фазу, а первые
 * восемь не стоят ничего.
 */

export type CacheEntry<T> = {
  key: string;
  role: string;
  createdAt: string;
  value: T;
};

export class Cache {
  private readonly dir: string;
  private readonly memory = new Map<string, unknown>();

  constructor(
    rootDir: string,
    private readonly enabled: boolean,
  ) {
    this.dir = join(rootDir, '.cognidoc', 'cache');
    if (this.enabled) mkdirSync(this.dir, { recursive: true });
  }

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

  get<T>(key: string): T | undefined {
    if (!this.enabled) return undefined;

    const cached = this.memory.get(key);
    if (cached !== undefined) return cached as T;

    const file = join(this.dir, `${key}.json`);
    if (!existsSync(file)) return undefined;

    try {
      const entry = JSON.parse(readFileSync(file, 'utf-8')) as CacheEntry<T>;
      this.memory.set(key, entry.value);
      return entry.value;
    } catch {
      return undefined;
    }
  }

  set<T>(key: string, role: string, value: T): void {
    if (!this.enabled) return;
    this.memory.set(key, value);
    const entry: CacheEntry<T> = {
      key,
      role,
      createdAt: new Date().toISOString(),
      value,
    };
    try {
      writeFileSync(join(this.dir, `${key}.json`), JSON.stringify(entry, null, 2), 'utf-8');
    } catch {
      // кэш не критичен: не записался — просто заплатим за вызов
    }
  }
}

/** Артефакты фаз: человекочитаемый след прогона, отдельно от кэша. */
export class RunArtifacts {
  private readonly dir: string;

  constructor(rootDir: string) {
    this.dir = join(rootDir, '.cognidoc', 'run');
    mkdirSync(this.dir, { recursive: true });
  }

  write(phase: string, payload: unknown): void {
    try {
      writeFileSync(join(this.dir, `${phase}.json`), JSON.stringify(payload, null, 2), 'utf-8');
    } catch {
      // след прогона не критичен
    }
  }

  /**
   * Ответ модели целиком, как пришёл. Нужен там, где ответ не разобрался:
   * сообщение в консоли объясняет, что случилось, а разбираться с тем,
   * что именно ответила модель, можно только по полному тексту.
   *
   * Возвращает путь для сообщения или пустую строку, если записать не удалось.
   */
  writeText(name: string, text: string): string {
    const safe = name.replace(/[^\w.-]+/g, '-');
    const file = join(this.dir, 'failures', `${safe}.txt`);
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text, 'utf-8');
      return file;
    } catch {
      return '';
    }
  }

  get path(): string {
    return this.dir;
  }
}
