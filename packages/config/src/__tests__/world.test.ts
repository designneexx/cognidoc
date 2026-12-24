import { describe, expect, it } from 'vitest';
import { loadProjectConfig, projectSettingsSchema } from '../index';
import { validate } from '../validate';
import { projectWith } from './subprocess';

const world = { world: true, universe: 'Железная дорога' };
const member = { galaxyName: 'Backend-1', url: 'http://localhost:4455' };

async function load(settings: unknown) {
  const { dir, cleanup } = projectWith({
    'cognidoc.config.mts': 'export default ' + JSON.stringify(settings),
  });
  try {
    return (await loadProjectConfig({ start: dir })).settings;
  } finally {
    cleanup();
  }
}

describe('конфигурация мировой вселенной', () => {
  it('принимает старые поля, но не два противоречивых имени', async () => {
    const old = { projectName: member.galaxyName, url: member.url };
    await expect(load({ ...world, members: [old] })).resolves.toEqual({
      ...world,
      galaxies: [member],
    });
    expect(
      projectSettingsSchema.safeParse({ ...world, galaxies: [{ ...old, galaxyName: 'x' }] })
        .success,
    ).toBe(false);
    expect(
      projectSettingsSchema.safeParse({ ...world, galaxies: [member], members: [old] }).success,
    ).toBe(false);
  });
  it('сохраняет идентичность индекса и графа при смене имён параметров', () => {
    expect(
      projectSettingsSchema.parse({
        galaxyDir: '.',
        rag: { database: { galaxyId: 'original' } },
        core: {
          nodeGraph: {
            enabled: true,
            galaxyId: 'g',
            galaxies: [{ galaxyId: 'other', graph: 'graph.json' }],
          },
        },
      }),
    ).toEqual({
      projectDir: '.',
      rag: { database: { projectId: 'original' } },
      core: {
        nodeGraph: {
          enabled: true,
          projectId: 'g',
          projects: [{ projectId: 'other', graph: 'graph.json' }],
        },
      },
    });
  });
  it('загружает участников из .mts и приводит адреса к origin', async () => {
    const galaxies = [
      { galaxyName: ' Backend-1 ', url: ' HTTP://LOCALHOST:4455/ ', tags: [' api '] },
      { galaxyName: 'Билеты', url: 'https://[::1]:443/' },
      { galaxyName: 'Расписание', url: 'http://127.0.0.1:4456' },
    ];
    await expect(load({ ...world, galaxies })).resolves.toEqual({
      ...world,
      galaxies: [
        { ...member, tags: ['api'] },
        { galaxyName: 'Билеты', url: 'https://[::1]' },
        galaxies[2],
      ],
    });
  });

  it('участник сохраняет свои настройки и работает без списка соседей', async () => {
    const settings = {
      world: false,
      universe: world.universe,
      galaxyName: member.galaxyName,
      tags: ['api'],
      rag: { database: { projectId: 'rail_1' } },
    };
    await expect(load(settings)).resolves.toEqual(settings);
  });

  it.each([
    [{ world: true, galaxies: [member] }, 'universe'],
    [world, 'galaxies'],
    [{ ...world, galaxies: [] }, 'galaxies'],
    [{ ...world, galaxies: member }, 'galaxies'],
    [{ world: false, galaxies: [member] }, 'galaxies'],
    [{ universe: world.universe }, 'galaxyName'],
    [{ ...world, galaxies: [{ ...member, galaxyName: '../api' }] }, 'galaxies.0.galaxyName'],
    [{ ...world, galaxies: [{ ...member, tags: ['  '] }] }, 'galaxies.0.tags.0'],
    [{ ...world, galaxies: [{ ...member, projectDir: './api' }] }, 'galaxies.0'],
    [{ ...world, galaxies: [{ galaxyName: 'api' }] }, 'galaxies.0.url'],
  ] as const)('указывает на ошибочное поле в %j', (settings, path) => {
    expect(() => validate(settings, 'cognidoc.config.mts')).toThrow(path + ':');
  });

  it('при загрузке называет индекс и поле повторяющегося участника', async () => {
    const duplicate = { galaxyName: ' backend-1 ', url: 'HTTP://LOCALHOST:4455/' };
    await expect(load({ ...world, galaxies: [member, duplicate] })).rejects.toThrow(
      /cognidoc\.config\.mts.*galaxies\.1\.galaxyName: Повторяется имя.*galaxies\.1\.url: Повторяется адрес/s,
    );
  });

  it.each([
    'ftp://localhost',
    'http://example.org',
    'http://user:secret@localhost',
    'http://127.0.0.1:0',
    'http://[::1]:65536',
    'http://localhost/api',
    'http://localhost?project=api',
    'http://localhost#api',
  ])('отклоняет адрес %s', (url) => {
    const settings = { ...world, galaxies: [{ ...member, url }] };
    expect(() => validate(settings, 'cognidoc.config.mts')).toThrow(
      'galaxies.0.url: Нужен корневой',
    );
  });

  it('не считает два разных ошибочных адреса дубликатами', () => {
    const result = projectSettingsSchema.safeParse({
      ...world,
      galaxies: [
        { galaxyName: 'one', url: 'http://localhost:0' },
        { galaxyName: 'two', url: 'http://localhost/api' },
      ],
    });
    expect(result.error?.issues.map((issue) => issue.path.join('.'))).toEqual([
      'galaxies.0.url',
      'galaxies.1.url',
    ]);
  });
});
