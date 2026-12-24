import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadProjectConfig } from '@cognidoc/config';
import { config as loadEnv } from 'dotenv';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createProgram } from '../cli';

vi.mock('@cognidoc/config', () => ({ loadProjectConfig: vi.fn() }));
vi.mock('dotenv', () => ({ config: vi.fn() }));

function program() {
  const generate = vi.fn(async () => {});
  const edit = vi.fn(async () => {});
  const command = createProgram({ generate, edit });
  command.exitOverride().configureOutput({ writeErr: () => {} });
  command.commands.forEach((child) => child.exitOverride().configureOutput({ writeErr: () => {} }));
  return { command, generate, edit };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadProjectConfig).mockResolvedValue({ path: undefined, settings: {} });
});

describe('режим подготовки документации', () => {
  it.each([['generate', '--dir', 'galaxy'], ['watch', '--dir', 'galaxy'], ['galaxy']])(
    'сообщает о загрузке конфига до вызова фабрики для %s',
    async (...args) => {
      const loadingConfig = vi.fn();
      const generate = vi.fn();
      const command = createProgram({ loadingConfig, generate, edit: vi.fn() });
      vi.mocked(loadProjectConfig).mockRejectedValueOnce(new Error('Ошибка загрузки'));
      await expect(command.parseAsync(args, { from: 'user' })).rejects.toThrow('Ошибка загрузки');
      expect(loadingConfig).toHaveBeenCalledWith(resolve('galaxy'), undefined);
      expect(loadingConfig).toHaveBeenCalledBefore(vi.mocked(loadProjectConfig));
      expect(generate).not.toHaveBeenCalled();
    },
  );

  it('читает .env из --dir до вычисления конфигурации выбранной галактики', async () => {
    const { command, generate } = program();
    const settings = { core: { llm: { complete: vi.fn() }, models: { fast: 'local' } } };
    vi.mocked(loadProjectConfig).mockResolvedValueOnce({ path: undefined, settings });
    await command.parseAsync(['generate', '--dir', '../other', '--mode', 'fast'], { from: 'user' });
    expect(loadEnv).toHaveBeenCalledWith({ path: resolve('../other', '.env'), quiet: true });
    expect(loadEnv).toHaveBeenCalledBefore(vi.mocked(loadProjectConfig));
    expect(generate).toHaveBeenCalledWith(expect.objectContaining({ settings }));
  });

  it('не запускает объединённую генерацию в каталоге мирового сервиса', async () => {
    const { command, generate } = program();
    vi.mocked(loadProjectConfig).mockResolvedValueOnce({
      path: undefined,
      settings: {
        world: true,
        universe: 'demo',
        galaxies: [{ galaxyName: 'a', url: 'http://localhost:5722' }],
      },
    });
    await expect(command.parseAsync(['generate', '.'], { from: 'user' })).rejects.toThrow(
      /каталог участника/,
    );
    expect(generate).not.toHaveBeenCalled();
  });

  it.each([
    [['generate', '.', '--node-graph']],
    [['--node-graph', 'generate', '.']],
    [['.', '--node-graph']],
  ])('передаёт явный флаг узлового разбора %j', async (args) => {
    const { command, generate } = program();
    await command.parseAsync(args, { from: 'user' });
    expect(generate).toHaveBeenCalledWith({
      targetDir: '.',
      overrides: { nodeGraph: true },
      help: false,
    });
  });

  it('принимает один флаг и использует рабочий каталог', async () => {
    const { command, generate } = program();
    await command.parseAsync(['--node-graph'], { from: 'user' });
    expect(generate).toHaveBeenCalledWith({
      targetDir: process.cwd(),
      overrides: { nodeGraph: true },
      help: false,
    });
  });

  it('в узловом watch учитывает параметры до команды при загрузке проекта', async () => {
    const { command, generate } = program();
    vi.mocked(loadProjectConfig).mockRejectedValueOnce(new Error('до запуска наблюдения'));
    await expect(
      command.parseAsync(
        ['--config', 'graph.mts', '--dir', 'app', '--dry', 'watch', '--node-graph'],
        { from: 'user' },
      ),
    ).rejects.toThrow('до запуска наблюдения');
    expect(loadProjectConfig).toHaveBeenCalledWith({ start: 'app', explicit: 'graph.mts' });
    expect(generate).not.toHaveBeenCalled();
  });

  it('параметры исследования сами не включают граф', async () => {
    const { command, generate } = program();
    vi.mocked(loadProjectConfig).mockResolvedValue({
      path: undefined,
      settings: { core: { nodeGraph: { maxDepth: 3 } } },
    });
    await command.parseAsync(['generate', '.'], { from: 'user' });
    expect(generate).toHaveBeenCalledWith(expect.objectContaining({ overrides: {} }));
  });

  it('обычная команда сохраняет полный режим ядра без переопределения', async () => {
    const { command, generate } = program();
    await command.parseAsync(['generate', '--dir', '.'], { from: 'user' });
    expect(generate).toHaveBeenCalledWith({ targetDir: '.', overrides: {}, help: false });
  });

  it.each(['fast', 'full'] as const)('передаёт явный режим %s в ядро', async (mode) => {
    const { command, generate } = program();
    await command.parseAsync(['generate', '--dir', '.', '--mode', mode], { from: 'user' });
    expect(generate).toHaveBeenCalledWith({ targetDir: '.', overrides: { mode }, help: false });
  });

  it('принимает режим перед подкомандой вместе с прежними опциями', async () => {
    const { command, generate } = program();
    await command.parseAsync(
      ['--mode', 'fast', '--dry', '--no-cache', 'generate', '.', '--concurrency', '3'],
      { from: 'user' },
    );
    expect(generate).toHaveBeenCalledWith({
      targetDir: '.',
      overrides: { mode: 'fast', dryRun: true, useCache: false, concurrency: 3 },
      help: false,
    });
  });

  it('явный режим подкоманды важнее режима корневой команды', async () => {
    const { command, generate } = program();
    await command.parseAsync(['--mode', 'fast', 'generate', '.', '--mode', 'full'], {
      from: 'user',
    });
    expect(generate).toHaveBeenCalledWith(expect.objectContaining({ overrides: { mode: 'full' } }));
  });

  it('сохраняет позиционный запуск без имени generate', async () => {
    const { command, generate } = program();
    await command.parseAsync(['.', '--mode', 'fast'], { from: 'user' });
    expect(generate).toHaveBeenCalledWith({
      targetDir: '.',
      overrides: { mode: 'fast' },
      help: false,
    });
  });

  it('отклоняет неизвестный режим до загрузки конфигурации и генерации', async () => {
    const { command, generate } = program();
    await expect(
      command.parseAsync(['generate', '.', '--mode', 'quick'], { from: 'user' }),
    ).rejects.toThrow('Allowed choices are fast, full');
    expect(loadProjectConfig).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it('не применяет режим генерации к команде edit', async () => {
    const { command, edit } = program();
    await expect(
      command.parseAsync(['--mode', 'fast', 'edit', 'changes.json'], { from: 'user' }),
    ).rejects.toThrow('опции команды edit');
    expect(edit).not.toHaveBeenCalled();
  });

  it.each(['package.json', 'packages/core/package.json'])(
    '%s запускает быстрый generate:jsdoc и сохраняет явный полный вариант',
    async (manifest) => {
      const path = new URL(`../../../../${manifest}`, import.meta.url);
      const { scripts } = JSON.parse(readFileSync(path, 'utf8')) as {
        scripts: Record<string, string>;
      };
      for (const [name, mode] of [
        ['generate:jsdoc', 'fast'],
        ['generate:jsdoc:full', 'full'],
      ]) {
        const { command, generate } = program();
        const [, ...args] = scripts[name].split(' ');
        await command.parseAsync(args, { from: 'user' });
        expect(generate).toHaveBeenCalledWith(expect.objectContaining({ overrides: { mode } }));
      }
    },
  );
});
