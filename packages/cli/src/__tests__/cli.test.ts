import { readFileSync } from 'node:fs';
import { loadProjectConfig } from '@cognidoc/config';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createProgram } from '../cli';

vi.mock('@cognidoc/config', () => ({ loadProjectConfig: vi.fn() }));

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
