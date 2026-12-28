import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadProjectEnv, readProjectEnv } from '../index';
import { projectWith } from './subprocess';

afterEach(() => vi.unstubAllEnvs());

describe('окружения репозиториев', () => {
  it('сначала применяет значения процесса, затем .env.cognidoc, затем .env', () => {
    const project = projectWith({
      '.env': 'ENV_TEST_SHELL=app\nENV_TEST_NEW=app\nENV_TEST_OLD=app\nENV_TEST_EMPTY=old\n',
      '.env.cognidoc': 'ENV_TEST_SHELL=docs\nENV_TEST_NEW="docs#one"\nENV_TEST_EMPTY=\n',
    });
    try {
      vi.stubEnv('ENV_TEST_SHELL', 'process');
      for (const key of ['ENV_TEST_OLD', 'ENV_TEST_NEW', 'ENV_TEST_EMPTY'])
        vi.stubEnv(key, undefined);
      loadProjectEnv(project.dir);
      expect(process.env).toMatchObject({
        ENV_TEST_SHELL: 'process',
        ENV_TEST_NEW: 'docs#one',
        ENV_TEST_OLD: 'app',
        ENV_TEST_EMPTY: '',
      });
    } finally {
      project.cleanup();
    }
  });

  it('для диагностики нескольких корней не меняет process.env, не ищет родительский .env и не исполняет конфиги', () => {
    const project = projectWith({
      '.env.cognidoc': 'ENV_TEST_LOCAL=center',
      'one/.env.cognidoc': 'ENV_TEST_LOCAL=one',
      'one/cognidoc.config.mts': 'throw new Error("не исполнять")',
      'two/.env': 'ENV_TEST_OLD=two',
    });
    try {
      vi.stubEnv('ENV_TEST_LOCAL', 'shell');
      const one = join(project.dir, 'one');
      expect(readProjectEnv(one).ENV_TEST_LOCAL).toBe('shell');
      expect(readProjectEnv(one, {})).toEqual({ ENV_TEST_LOCAL: 'one' });
      expect(readProjectEnv(join(project.dir, 'two'), {})).toEqual({ ENV_TEST_OLD: 'two' });
      expect(process.env.ENV_TEST_LOCAL).toBe('shell');
    } finally {
      project.cleanup();
    }
  });

  it('не игнорирует ошибки чтения существующего файла окружения', () => {
    const project = projectWith({ '.env.cognidoc/wrong': '', '.env': 'ENV_TEST_LOCAL=old' });
    try {
      expect(() => readProjectEnv(project.dir, {})).toThrow();
    } finally {
      project.cleanup();
    }
  });
});
