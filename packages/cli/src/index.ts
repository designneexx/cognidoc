#!/usr/bin/env node
import { run } from '@cognidoc/core';
import { createProgram } from './cli';
import { runEdit } from './edit';
import { createRagPorts } from './ports';

async function main(): Promise<void> {
  const program = createProgram({
    generate: async (args) => {
      // Создаём RAG-порты, если база настроена
      const ragPorts = await createRagPorts(args.targetDir);

      await run({
        ...args,
        ports: ragPorts?.ports,
      });

      // После генерации закрываем соединение с базой
      if (ragPorts) {
        await ragPorts.index.close();
      }
    },
    edit: runEdit,
  });

  await program.parseAsync(process.argv);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
