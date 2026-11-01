#!/usr/bin/env node
import { run } from '@cognidoc/core';
import { parseArgs } from './cli';
import { parseEditArgs, runEdit } from './edit';

/**
 * Точка входа. Команда edit обрабатывается отдельно от generate: у неё другой
 * набор флагов и другая цена ошибки, и смешивать их разбор значило бы
 * позволить случайному --yes дойти до генерации, а --dry до правки файлов.
 */
async function main(): Promise<void> {
  const argv = process.argv.slice(2);

  if (argv[0] === 'edit') {
    await runEdit(parseEditArgs(argv.slice(1), process.cwd()));
    return;
  }

  await run(parseArgs(argv));
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
