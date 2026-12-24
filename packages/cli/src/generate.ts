import { resolve } from 'node:path';
import { run } from '@cognidoc/core';
import type { GenerateArgs } from './cli';
import { createRagPorts } from './ports';

declare const __COGNIDOC_STANDALONE__: boolean;

/** Загружается после начальной диагностики CLI, включая проверку версии Node. */
export async function generate(
  args: GenerateArgs,
  progress: (stage: string) => void,
): Promise<void> {
  progress('Подготовка индекса PostgreSQL');
  const ragPorts = await createRagPorts(args.targetDir, args.settings?.rag ?? {});
  try {
    progress('Запуск генерации');
    await run({
      targetDir: args.targetDir,
      overrides: args.overrides,
      help: args.help,
      ports: ragPorts?.ports,
      ...(args.settings?.core ? { settings: args.settings.core } : {}),
    });
  } finally {
    if (ragPorts) {
      if (args.overrides.verbose) progress('Закрываю пул PostgreSQL текущего прогона');
      await ragPorts.index.close();
      progress('Соединения генератора с PostgreSQL закрыты');
    }
  }

  if (
    typeof __COGNIDOC_STANDALONE__ !== 'undefined' &&
    __COGNIDOC_STANDALONE__ === true &&
    ragPorts &&
    !ragPorts.publicationFailed &&
    !args.overrides.dryRun &&
    !process.exitCode &&
    process.env.COGNIDOC_RAG_PORT?.trim()
  ) {
    progress(
      `Для запуска сервисов в фоне из каталога ${resolve(args.targetDir)} выполните npx --no-install cognidoc-serve`,
    );
  }
}
