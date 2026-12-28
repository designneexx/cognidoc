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
  const requirePublication =
    process.env.COGNIDOC_REQUIRE_PUBLICATION === '1' && !args.overrides.dryRun;
  if (
    requirePublication &&
    process.env.COGNIDOC_UNIVERSE &&
    (args.settings?.universe !== process.env.COGNIDOC_UNIVERSE ||
      args.settings.galaxyName !== process.env.COGNIDOC_GALAXY)
  )
    throw new Error('В конфигурации и окружении указаны разные галактики или вселенные.');
  progress('Подготовка индекса PostgreSQL');
  const ragPorts = await createRagPorts(args.targetDir, args.settings?.rag ?? {});
  if (requirePublication && !ragPorts)
    throw new Error('Обязательная публикация в PostgreSQL недоступна. Генерация не запускалась.');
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

  if (requirePublication && !process.exitCode) {
    if (!ragPorts?.publicationConfirmed)
      throw new Error('Не удалось подтвердить публикацию документации в PostgreSQL.');
    // Команда workspace проверяет и код выхода, и подтверждение от генератора.
    if (process.env.COGNIDOC_PUBLICATION_IPC === '1' && process.send) {
      process.send({ type: 'cognidoc:published' });
      return;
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
