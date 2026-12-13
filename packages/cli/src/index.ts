#!/usr/bin/env node
import { run } from '@cognidoc/core';
import { createProgram } from './cli';
import { runEdit } from './edit';
import { createRagPorts } from './ports';

async function main(): Promise<void> {
  const program = createProgram({
    generate: async (args) => {
      // Создаём RAG-порты, если база настроена — в окружении или в конфиге.
      const ragPorts = await createRagPorts(args.targetDir, args.settings?.rag ?? {});

      try {
        await run({
          targetDir: args.targetDir,
          overrides: args.overrides,
          help: args.help,
          ports: ragPorts?.ports,
          ...(args.settings?.core ? { settings: args.settings.core } : {}),
        });
      } finally {
        // Ошибка генерации тоже должна освобождать пул соединений.
        await ragPorts?.index.close();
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
