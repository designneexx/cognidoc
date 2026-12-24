import { existsSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import type { SyntaxLanguage } from './types';

/**
 * SyntaxModel. Загрузка грамматик Tree-sitter.
 *
 * Грамматики — нативные модули с прекомпилированными сборками под платформу.
 * Поэтому здесь три вещи, которых нет в обычном импорте: поиск каталога
 * `prebuilds`, выбор пары `платформа-архитектура` и загрузка `.node` напрямую.
 *
 * Прямая загрузка нужна не для красоты: часть пакетов грамматик публикуется
 * как ESM с top-level await, и `require('tree-sitter-c-sharp')` из CommonJS
 * падает с ERR_REQUIRE_ASYNC_MODULE. Сам `.node` — двоичный модуль, он
 * грузится одинаково из любой системы модулей.
 *
 * Отсутствие грамматики — не ошибка: язык просто остаётся без разбора,
 * и вызывающий видит `unsupported`, а не пустой список объявлений.
 */

/** Как экспортируется язык из нативной сборки: у части пакетов — по имени. */
type GrammarSource = { pkg: string; export?: string };

const SOURCES: Record<SyntaxLanguage, GrammarSource> = {
  typescript: { pkg: 'tree-sitter-typescript', export: 'typescript' },
  tsx: { pkg: 'tree-sitter-typescript', export: 'tsx' },
  javascript: { pkg: 'tree-sitter-javascript' },
  python: { pkg: 'tree-sitter-python' },
  go: { pkg: 'tree-sitter-go' },
  java: { pkg: 'tree-sitter-java' },
  csharp: { pkg: 'tree-sitter-c-sharp' },
  cpp: { pkg: 'tree-sitter-cpp' },
  rust: { pkg: 'tree-sitter-rust' },
  php: { pkg: 'tree-sitter-php', export: 'php' },
  ruby: { pkg: 'tree-sitter-ruby' },
};

/**
 * Откуда разрешать пакеты.
 *
 * Собранный пакет живёт в `dist`, тесты — в корне репозитория, CLI может быть
 * запущен из чужого каталога. Одна точка отсчёта не годится ни для всех трёх,
 * поэтому кандидаты перебираются, а не выбирается один.
 */
function anchors(): string[] {
  const list: string[] = [];

  try {
    list.push(join(__dirname, 'index.js'));
  } catch {
    // В ESM `__dirname` нет — это нормальный случай, а не сбой.
  }

  list.push(join(process.cwd(), 'index.js'));
  list.push(join(process.cwd(), 'packages', 'core', 'index.js'));

  return list;
}

function resolvePackage(pkg: string): string | undefined {
  // Единый npm-архив поставляет готовые грамматики рядом с CLI.
  // Не подменяем их версиями из проекта пользователя.
  if (typeof __dirname === 'string') {
    const bundled = join(__dirname, 'native', pkg.split('/')[0]!, 'package.json');
    if (existsSync(bundled)) return bundled;
  }
  for (const anchor of anchors()) {
    try {
      return createRequire(anchor).resolve(pkg);
    } catch {
      continue;
    }
  }

  return undefined;
}

/** Неизвестная версия означает, что структурный снимок нельзя переиспользовать. */
export async function grammarVersion(language: SyntaxLanguage): Promise<string | undefined> {
  try {
    const versions = await Promise.all(
      ['tree-sitter', SOURCES[language].pkg].map(async (pkg) => {
        const manifest = resolvePackage(pkg + '/package.json');
        if (!manifest) return;
        const { version } = JSON.parse(await readFile(manifest, 'utf8'));
        return typeof version === 'string' && version ? pkg + '@' + version : undefined;
      }),
    );
    return versions.every(Boolean) ? versions.join('/') : undefined;
  } catch {
    return undefined;
  }
}

/** Каталог `prebuilds` ищется вверх от файла входа: раскладка у пакетов разная. */
function prebuildsDir(mainPath: string): string | undefined {
  let dir = dirname(mainPath);

  for (let level = 0; level < 5; level++) {
    const candidate = join(dir, 'prebuilds');
    if (existsSync(candidate)) return candidate;

    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return undefined;
}

type NativeLanguage = unknown;

const cache = new Map<SyntaxLanguage, NativeLanguage | null>();

/**
 * Ничего не собирается, если грамматики нет: `null` кэшируется так же, как
 * успешная загрузка, иначе каждая попытка заново перебирала бы каталоги.
 */
function load(language: SyntaxLanguage): NativeLanguage | null {
  const source = SOURCES[language];
  const main = resolvePackage(source.pkg);
  if (!main) return null;

  const dir = prebuildsDir(main);
  if (!dir) return null;

  const platform = join(dir, `${process.platform}-${process.arch}`);
  if (!existsSync(platform)) return null;

  const file = readdirSync(platform).find((name) => name.endsWith('.node'));
  if (!file) return null;

  try {
    const require = createRequire(join(dir, 'anchor.js'));
    const module = require(join(platform, file)) as Record<string, NativeLanguage>;

    /**
     * Передаётся модуль, а не его поле `language`.
     *
     * Обвязка Tree-sitter держит классы узлов на самом объекте языка
     * (`language.nodeSubclasses`), а объект из нативной сборки нерасширяем:
     * присваивание молча не срабатывает, и разбор падает на первом же
     * обращении к детям узла. Модуль — обычный объект, ему присвоить можно.
     * Поэтому у языков с двумя грамматиками берётся именованный экспорт
     * (он тоже объект), а у остальных — сам модуль.
     */
    return source.export
      ? (module[source.export] ?? null)
      : module.language
        ? module
        : (module as NativeLanguage);
  } catch {
    return null;
  }
}

export function grammarFor(language: SyntaxLanguage): NativeLanguage | null {
  const known = cache.get(language);
  if (known !== undefined) return known;

  const loaded = load(language);
  cache.set(language, loaded);

  return loaded;
}
