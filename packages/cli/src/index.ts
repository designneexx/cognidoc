#!/usr/bin/env node
import { writeSync } from 'node:fs';
import { createProgram } from './cli';
import { runEdit } from './edit';

async function main(): Promise<void> {
  let stage = '';
  function progress(next: string) {
    stage = next;
    // Асинхронная запись в pipe может пропасть при сбое нативного модуля.
    writeSync(2, `[cognidoc-gen] ${stage}\n`);
  }
  function interrupted(code: number) {
    if (!stage || code !== 0) return;
    process.exitCode = 1;
    writeSync(
      2,
      `[cognidoc-gen] Генерация не завершена. Последний этап — ${stage}. Проверьте незавершённые await и Promise.\n`,
    );
  }
  const program = createProgram({
    loadingConfig: (start, explicit) => {
      if (process.platform === 'win32' && Number(process.versions.node.split('.')[0]) < 19)
        throw new Error(
          `Cognidoc: Tree-sitter несовместим с Node.js ${process.version} на Windows. Используйте Node.js 24.`,
        );
      progress(
        `Загрузка конфигурации · ${explicit ?? start} · Node.js ${process.version} ${process.platform}/${process.arch}`,
      );
    },
    generate: async (args) => {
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
