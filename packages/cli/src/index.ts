#!/usr/bin/env node
import { writeSync } from 'node:fs';
import { createProgram } from './cli';
import { runEdit } from './edit';

function diagnostic(message: string) {
  const line = `[cognidoc-gen] ${message}\n`;
  // В консоли Windows TTY преобразует Unicode для WriteConsoleW. Запись
  // байтов напрямую в дескриптор 2 зависит от текущей кодовой страницы.
  if (process.stderr.isTTY) process.stderr.write(line);
  else writeSync(2, line);
}

async function main(): Promise<void> {
  let stage = '';
  function progress(next: string) {
    stage = next;
    diagnostic(stage);
  }
  function interrupted(code: number) {
    if (!stage || code !== 0) return;
    process.exitCode = 1;
    diagnostic(
      `Генерация не завершена. Последний этап — ${stage}. Проверьте незавершённые await и Promise.`,
    );
  }
  const program = createProgram({
    loadingConfig: (start, explicit) => {
      if (process.platform === 'win32' && Number(process.versions.node.split('.')[0]) < 19)
        throw new Error(
          `Cognidoc: для этой сборки на Windows требуется Node.js 19.9 или новее. Запущена ${process.version}.`,
        );
      progress(
        `Загрузка конфигурации · ${explicit ?? start} · Node.js ${process.version} ${process.platform}/${process.arch}`,
      );
    },
    generate: async (args) => {
      if (!args.overrides.dryRun && process.env.COGNIDOC_REQUIRE_PUBLICATION === '1') {
        const { resumeServices } = await import('./setup/managed');
        await resumeServices(args.targetDir, process.env);
      }
      if (args.overrides.verbose) progress(`Точка входа · ${process.argv[1]}`);
      progress('Загрузка ядра, Tree-sitter и RAG');
      const { generate } = await import('./generate');
      await generate(args, progress);
      stage = '';
    },
    edit: runEdit,
  });

  // Ожидающий Promise сам по себе не удерживает цикл событий Node.
  process.once('beforeExit', interrupted);
  try {
    await program.parseAsync(process.argv);
  } finally {
    process.off('beforeExit', interrupted);
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
