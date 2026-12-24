#!/usr/bin/env node
/**
 * Импорт `documentation.json` в PostgreSQL.
 *
 * Нужен, чтобы не гонять всю генерацию ради того, чтобы залить уже готовый
 * документ: разбор проекта стоит денег и времени, а публикация — только
 * эмбеддинги. Штатный путь (`npm run docs:index`) читает артефакт из
 * `philosophy-represenation/`, здесь же путь к файлу задаётся явно — так можно
 * залить сборку, снятую с другой машины или из архива.
 *
 * Схема базы не меняется: документация ложится в ту же таблицу `content`,
 * что и при обычной публикации, а поколение определяется по `generatedAt`
 * внутри файла. Файл без `generatedAt` отвергается: без него у поколения
 * нет имени и нельзя решить, нужна ли переиндексация.
 */

import { readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)));

/** `.env` читается вручную: у скрипта нет сборки, а `dotenv` не обязателен. */
function loadEnv(dir) {
  let text = '';

  try {
    text = readFileSync(join(dir, '.env'), 'utf8');
  } catch {
    return;
  }

  for (const row of text.split('\n')) {
    const at = row.indexOf('=');
    if (at <= 0 || row.trimStart().startsWith('#')) continue;

    const key = row.slice(0, at).trim();
    // Уже заданное в окружении не перетирается: переменная процесса главнее файла.
    if (process.env[key] === undefined) process.env[key] = row.slice(at + 1).trim();
  }
}

function parseArgs(argv) {
  const args = { file: undefined, dir: ROOT, force: false };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === '--force') args.force = true;
    else if (arg === '-d' || arg === '--dir') args.dir = argv[++index];
    else if (arg === '-h' || arg === '--help') args.file = '--help';
    else if (!arg.startsWith('-')) args.file = arg;
  }

  return args;
}

const USAGE = `
Импорт documentation.json в PostgreSQL.

  node scripts/db-import.mjs [файл] [-d каталог-проекта] [--force]

  файл            путь к documentation.json (по умолчанию из philosophy-represenation/)
  -d, --dir       корень проекта: по нему считается идентификатор проекта
  --force         переиндексировать, даже если это поколение уже опубликовано

Задайте COGNIDOC_DATABASE_URL либо rag.database.url. Для lexical эмбеддинги не нужны.
`;

/** Импорты берутся из собранного пакета: скрипт не умеет исполнять TS. */
async function loadRag() {
  const entry = join(ROOT, 'packages', 'rag', 'dist', 'index.cjs');

  try {
    readFileSync(entry);
  } catch {
    throw new Error('Пакет rag не собран. Выполните: npm run build --workspace @cognidoc/rag');
  }

  return (await import(pathToFileURL(entry).href)).default;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.file === '--help') {
    console.log(USAGE);
    return;
  }

  loadEnv(args.dir);

  const rag = await loadRag();
  const { loadProjectConfig } = await import('@cognidoc/config');
  const { settings } = await loadProjectConfig({ start: args.dir });
  if (settings.world) throw new Error('Импорт запускается в папке галактики.');
  const config = rag.loadIndexStoreConfig(args.dir, process.env, settings.rag);

  if (!config) {
    throw new Error(
      'COGNIDOC_DATABASE_URL не задан. Поднимите базу: npm run db:up, ' +
        'или добавьте адрес в .env вручную.',
    );
  }

  const file = args.file
    ? resolve(isAbsolute(args.file) ? args.file : join(process.cwd(), args.file))
    : join(args.dir, 'philosophy-represenation', 'documentation.json');

  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new Error(`файла нет: ${file}`);
  }

  console.log(`· файл: ${file}`);

  const index = rag.createDocIndex(config);

  try {
    await index.prepare();

    const input = rag.syncInputOf(text, args.dir);
    console.log(`· поколение по generatedAt: ${input.generatedAt}`);
    console.log(
      `· страниц корпуса: ${input.pages.length}, размер: ${(text.length / 1024).toFixed(0)} КБ`,
    );

    const result = args.force ? await forceSync(index, input) : await index.sync(input);

    if (!result) {
      console.log(
        'это поколение уже опубликовано и не изменилось — публиковать нечего. ' +
          'Переиндексировать принудительно: --force',
      );
      return;
    }

    console.log(
      `✓ опубликовано поколение ${result.generation}: документов ${result.documents}, ` +
        `фрагментов ${result.chunks}`,
    );
  } finally {
    await index.close();
  }
}

/**
 * Принудительная публикация.
 *
 * `sync` считает поколение актуальным по `generatedAt` и модели и в этом случае
 * ничего не делает. Когда файл тот же, а базу нужно перезалить (после чистки,
 * смены кода разбора), единственный штатный путь — пометить старое поколение
 * неактивным. Здесь это делается прямым запросом к указателю: `sync` увидит
 * отсутствие активного поколения и соберёт новое.
 */
async function forceSync(index, input) {
  const { projectId } = index.config;

  await index.pool.query('DELETE FROM cognidoc_index_state WHERE project_id = $1', [projectId]);
  console.log('· указатель поколения сброшен (--force)');

  return index.sync(input);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
