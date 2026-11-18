import { dirname, isAbsolute, resolve } from 'node:path';
import type { LoadedConfig, ProjectSettings } from '@cognidoc/contracts';
import { projectSettingsSchema } from './schema';

/**
 * Проверка конфига и приведение путей к виду, с которым работает остальной код.
 *
 * Ошибка zod переводится в понятный текст, а не отдаётся как есть: сообщение
 * вида `core.concurrency: Number must be greater than 0` в терминале выглядит
 * как падение инструмента, а не как опечатка в своём же файле. Пользователю
 * нужно знать путь до поля, что там ожидалось и что стоит сейчас.
 */

function describeIssues(issues: { path: (string | number)[]; message: string }[]): string {
  return issues
    .map((issue) => {
      const at = issue.path.length > 0 ? issue.path.join('.') : 'конфиг';
      return `  ${at}: ${issue.message}`;
    })
    .join('\n');
}

/** Относительный `projectDir` считается от каталога конфига, а не от cwd. */
function normaliseDir(settings: ProjectSettings, configPath: string): ProjectSettings {
  const { projectDir } = settings;
  if (!projectDir) return settings;

  return {
    ...settings,
    projectDir: isAbsolute(projectDir) ? projectDir : resolve(dirname(configPath), projectDir),
  };
}

export function validate(value: unknown, configPath: string): ProjectSettings {
  const parsed = projectSettingsSchema.safeParse(value);

  if (!parsed.success) {
    throw new Error(
      `Конфигурация ${configPath} не прошла проверку:\n${describeIssues(parsed.error.issues)}`,
    );
  }

  return normaliseDir(parsed.data as ProjectSettings, configPath);
}

/** Конфига нет — настроек нет; это штатный режим, а не ошибка. */
export function emptySettings(): LoadedConfig {
  return { path: undefined, settings: {} };
}
