#!/usr/bin/env node
import { run } from '@cognidoc/core';
import { createProgram } from './cli';
import { runEdit } from './edit';

async function main(): Promise<void> {
  const program = createProgram({
    generate: async (args) => {
      await run(args);
    },
    edit: runEdit,
  });

  await program.parseAsync(process.argv);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
