#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * `docs:serve` с явным корнем проекта.
 *
 * Сервис по умолчанию ищет корень вверх от своего пакета и находит репозиторий
 * cognidoc. Документация же в базе принадлежит тому проекту, откуда её
 * сгенерировали, и пути вроде `src/index.ts` разрешаются только в нём. Здесь
 * корень задаётся дочерним процессам через `COGNIDOC_PROJECT_DIR`.
 *
 * Отдельный скрипт, а не `VAR=... npm run`: на Windows npm-скрипты выполняет
 * cmd.exe, и такая запись там не работает вовсе.
 */

function printUsage(message) {
  process.stderr.write(
    `${message}\n` +
      'использование: npm run docs:serve:project -- <каталог проекта>\n' +
      'или задать COGNIDOC_PROJECT_DIR и запустить docs:serve\n',
  );
}

/** Каталог: аргумент, иначе окружение. Пусто — запускать не из чего. */
function projectDir() {
  const given = process.argv[2]?.trim() || process.env.COGNIDOC_PROJECT_DIR?.trim();

  return given ? resolve(given) : undefined;
}

function valid(dir) {
  try {
    return existsSync(dir) && statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

const dir = projectDir();

if (!dir) {
  printUsage('не указан каталог проекта');
  process.exit(1);
}

if (!valid(dir)) {
  printUsage(`каталог не найден: ${dir}`);
  process.exit(1);
}

process.stderr.write(`[docs] корень проекта: ${dir}\n`);

// Пробный запуск: видно, с каким корнем пойдёт сервис, и не поднимается ничего.
if (process.argv.includes('--print') || process.argv.includes('--dry')) {
  process.stdout.write(`${dir}\n`);
  process.exit(0);
}

const child = spawn('npm', ['run', 'docs:serve'], {
  stdio: 'inherit',
  // cmd.exe на Windows: без shell npm не запускается как исполняемый файл.
  shell: true,
  env: { ...process.env, COGNIDOC_PROJECT_DIR: dir },
});

child.on('error', (error) => {
  process.stderr.write(`[docs] не удалось запустить docs:serve: ${error.message}\n`);
  process.exit(1);
});

/** Код выхода пробрасывается: остановка сервиса человеком не должна выглядеть успехом. */
child.on('exit', (code, signal) => {
  process.exit(code ?? (signal ? 1 : 0));
});
