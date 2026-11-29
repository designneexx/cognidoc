import { existsSync } from 'node:fs';
import { join } from 'pathe';
import type { RawDocumentation } from './types';

/**
 * Откуда читать исходники.
 *
 * Документация живёт в базе и не помнит каталог, от которого считались пути:
 * `relPath` — `src/index.ts`, а таких файлов в мире много. Сервис между тем
 * запускается из своего репозитория, и `findProjectRoot()` честно находит
 * корень — только не того проекта. Пути из корпуса там не существуют, чтение
 * молча даёт ENOENT, и ответчик сообщает «файл недоступен» о файле, который
 * лежит на диске.
 *
 * Поэтому корень проверяется по самим путям корпуса: тот, где они разрешаются
 * заметно лучше, и становится рабочим. Явный корень сильнее записанного в
 * документации, а генерация теперь публикует его рядом с путями.
 */

export type SourceRoot = {
  root: string;
  /** Чем выбран: явным каталогом, документацией или ничем. */
  origin: 'explicit' | 'documentation' | 'none';
};

/** Сколько путей проверять: десятка достаточно, а диск трогать на каждый не хочется. */
const PROBE_COUNT = 12;

/** Корень принято считать рабочим, если в нём разрешается хотя бы половина проб. */
const MIN_SCORE = 0.5;

/**
 * Пробы: сначала глубокие пути.
 *
 * Корневые имена (`package.json`, `README.md`) есть почти в каждом проекте,
 * и проверка по ним принимала бы чужой каталог за свой. Глубина — признак,
 * который различает проекты лучше.
 */
function probesOf(doc: RawDocumentation | undefined): string[] {
  const paths = Object.keys(doc?.pages ?? {});

  return [...paths]
    .filter((relPath) => !relPath.startsWith('возможность: '))
    .sort((left, right) => right.split('/').length - left.split('/').length)
    .slice(0, PROBE_COUNT);
}

function scoreOf(root: string, probes: string[]): number {
  if (probes.length === 0) return 0;

  const hits = probes.filter((relPath) => existsSync(join(root, relPath))).length;

  return hits / probes.length;
}

/**
 * Корень исходников для корпуса.
 *
 * `explicit` — каталог, названный человеком; он главнее, пока в нём есть
 * хоть половина путей. Иначе берётся `rootDir` из документации: он записан
 * при генерации и по определению тот самый. Если не подошёл никто, остаётся
 * явный каталог: пусть лучше каждая страница честно скажет «недоступен»,
 * чем сервис подменит его случайным.
 */
export function resolveSourceRoot(
  projectDir: string,
  doc: RawDocumentation | undefined,
): SourceRoot {
  const probes = probesOf(doc);
  if (probes.length === 0) return { root: projectDir, origin: 'explicit' };

  if (scoreOf(projectDir, probes) >= MIN_SCORE) return { root: projectDir, origin: 'explicit' };

  const recorded = doc?.rootDir;
  if (recorded && scoreOf(recorded, probes) >= MIN_SCORE) {
    return { root: recorded, origin: 'documentation' };
  }

  return { root: projectDir, origin: 'none' };
}

/**
 * Строка в stderr о том, откуда читаются исходники.
 *
 * Молчание здесь стоило дорого: ответ «тел в материалах нет» звучал как
 * свойство проекта, а был сбоем чтения из чужого каталога.
 */
export function describeSourceRoot(chosen: SourceRoot, projectDir: string, recorded?: string): string {
  if (chosen.origin === 'documentation') {
    return `[вики] исходники читаются из ${chosen.root} — так записано при генерации; запуск из ${projectDir} их не находит\n`;
  }

  if (chosen.origin === 'none') {
    const hint = recorded ? `ни по ${projectDir}, ни по ${recorded}` : `по ${projectDir}`;

    return (
      `[вики] исходники не найдены ${hint}: ответы будут без кода. ` +
      'Укажи каталог проекта явно: --dir или COGNIDOC_PROJECT_DIR, либо перегенерируй документацию\n'
    );
  }

  return '';
}
