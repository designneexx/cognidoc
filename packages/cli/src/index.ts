#!/usr/bin/env node
import { parseArgs } from './cli';
import { run } from '@cognidoc/core';

/**
 * Основная функция, запускающая парсер командной строки
 */
async function main() {
    const params = parseArgs(process.argv.slice(2));
    await run(params);
}

if (require.main === module) {
    main();
}
