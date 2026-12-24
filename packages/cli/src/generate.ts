import { run } from '@cognidoc/core';
import type { GenerateArgs } from './cli';
import { createRagPorts } from './ports';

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
      progress('Закрытие соединений PostgreSQL');
      await ragPorts.index.close();
    }
  }
}
