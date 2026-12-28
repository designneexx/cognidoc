import { dirname } from 'node:path';
import type { LoadedConfig, ProjectSettings } from '@cognidoc/contracts';
import { assertConfigFile, findConfigFile } from './find';
import { loadModule } from './load';
import { emptySettings, validate } from './validate';

/**
 * Загрузить конфигурацию проекта.
 *
 * `explicit` — путь из `--config`; он важнее поиска и не ищется повторно.
 * `start` — откуда начинать поиск: каталог проекта (`--dir`) или cwd.
 *
 * Отсутствие конфига допустимо для операций без модели. Сетевой транспорт
 * и имена моделей выбираются явно при настройке ядра и Вики.
 */

export type LoadOptions = {
  /** Явно указанный файл конфигурации. */
  explicit?: string;
  /** Каталог, от которого идёт поиск вверх по дереву. */
  start?: string;
};

function projectRootOf(configPath: string, start: string): string {
  return start || dirname(configPath);
}

export async function loadProjectConfig(options: LoadOptions = {}): Promise<LoadedConfig> {
  const path = options.explicit
    ? assertConfigFile(options.explicit)
    : findConfigFile(options.start ?? process.cwd());

  if (!path) return emptySettings();

  const settings: ProjectSettings = validate(
    await loadModule(path, projectRootOf(path, options.start ?? process.cwd())),
    path,
  );

  return { path, settings };
}

/**
 * Фабрика для типобезопасного описания конфига в самом проекте.
 *
 * Ничего не делает с данными: её задача — дать автодополнение и проверку
 * типов там, где конфиг пишут. Валидация всё равно происходит при загрузке,
 * потому что `.js`-конфиг типов не проходит вовсе.
 */
/** Имена в файле конфигурации. Загрузчик переводит их в стабильные ключи
 * индекса и графов, в том числе у уже опубликованных поколений. */
type FileSettings = ProjectSettings & {
  galaxyDir?: string;
  rag?: { database?: { galaxyId?: string } };
  core?: {
    nodeGraph?: {
      galaxyId?: string;
      galaxies?: { galaxyId: string; graph?: string; contracts?: string[] }[];
    };
  };
};
export function defineConfig(settings: FileSettings): FileSettings {
  return settings;
}

export { projectSettingsSchema } from './schema';
export { loadProjectEnv, readProjectEnv } from './env';

export {
  assertConfigFile,
  CONFIG_BASENAMES,
  configIn,
  findConfigFile,
  NATIVE_EXTENSIONS,
} from './find';
