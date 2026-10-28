import { describe, it, expect } from 'vitest';
import {
  collectDirectories,
  detailPageForDirectory,
  detailPageForFile,
  linkBetween,
  pageNameForFile,
} from '../system/emit/paths';

describe('pageNameForFile', () => {
  it('точки становятся подчёркиваниями', () => {
    expect(pageNameForFile('package.json')).toBe('package_json');
    expect(pageNameForFile('Button.tsx')).toBe('Button_tsx');
    expect(pageNameForFile('eslint.config.mjs')).toBe('eslint_config_mjs');
  });

  it('файл без расширения остаётся как есть', () => {
    expect(pageNameForFile('LICENSE')).toBe('LICENSE');
  });

  it('ведущая точка тоже становится подчёркиванием', () => {
    expect(pageNameForFile('.gitignore')).toBe('_gitignore');
  });
});

describe('detailPageForFile', () => {
  it('повторяет структуру проекта настоящими каталогами', () => {
    expect(detailPageForFile('package.json')).toBe('details/package_json.md');
    expect(detailPageForFile('src/index.tsx')).toBe('details/src/index_tsx.md');
    expect(detailPageForFile('src/components/Button.tsx')).toBe(
      'details/src/components/Button_tsx.md',
    );
  });

  it('выдерживает глубокую вложенность монорепозитория', () => {
    expect(detailPageForFile('packages/core/src/utils/helpers/sleep.ts')).toBe(
      'details/packages/core/src/utils/helpers/sleep_ts.md',
    );
  });
});

describe('detailPageForDirectory', () => {
  it('страница каталога лежит рядом с каталогом', () => {
    expect(detailPageForDirectory('src')).toBe('details/src.md');
    expect(detailPageForDirectory('src/components')).toBe('details/src/components.md');
    expect(detailPageForDirectory('packages/core/src')).toBe('details/packages/core/src.md');
  });
});

describe('страница файла и страница каталога не сталкиваются', () => {
  it('каталог src и файл src.md дают разные страницы', () => {
    // Иначе описание каталога затёрло бы описание файла или наоборот.
    expect(detailPageForDirectory('src')).toBe('details/src.md');
    expect(detailPageForFile('src.md')).toBe('details/src_md.md');
  });

  it('каталог core и файл core.ts рядом дают разные страницы', () => {
    expect(detailPageForDirectory('packages/core')).toBe('details/packages/core.md');
    expect(detailPageForFile('packages/core.ts')).toBe('details/packages/core_ts.md');
  });
});

describe('linkBetween', () => {
  it('от главного документа вниз в details', () => {
    expect(linkBetween('main.md', 'details/package_json.md')).toBe('./details/package_json.md');
  });

  it('от страницы файла наверх к главному документу', () => {
    expect(linkBetween('details/src/components/Button_tsx.md', 'main.md')).toBe('../../../main.md');
  });

  it('между соседними страницами в одном каталоге', () => {
    expect(linkBetween('details/src/a_ts.md', 'details/src/b_ts.md')).toBe('./b_ts.md');
  });

  it('от вложенной страницы к странице выше', () => {
    expect(linkBetween('details/src/core/repo_ts.md', 'details/src/types_ts.md')).toBe(
      '../types_ts.md',
    );
  });

  it('страница каталога ссылается на файл внутри него', () => {
    // Страница каталога лежит рядом с каталогом, а не внутри — путь должен
    // спускаться на уровень, а не оставаться на месте.
    expect(linkBetween('details/src.md', 'details/src/index_ts.md')).toBe('./src/index_ts.md');
  });

  it('страница каталога ссылается на подкаталог', () => {
    expect(linkBetween('details/src.md', 'details/src/components.md')).toBe('./src/components.md');
  });

  it('между разными ветвями монорепозитория', () => {
    expect(
      linkBetween('details/packages/cli/src/cli_ts.md', 'details/packages/core/src/index_ts.md'),
    ).toBe('../../core/src/index_ts.md');
  });
});

describe('collectDirectories', () => {
  it('собирает все промежуточные каталоги', () => {
    expect(collectDirectories(['packages/core/src/index.ts', 'package.json'])).toEqual([
      'packages',
      'packages/core',
      'packages/core/src',
    ]);
  });

  it('не дублирует общие каталоги', () => {
    expect(collectDirectories(['src/a.ts', 'src/b.ts', 'src/c/d.ts'])).toEqual(['src', 'src/c']);
  });

  it('файлы в корне каталогов не создают', () => {
    expect(collectDirectories(['README.md', 'LICENSE'])).toEqual([]);
  });
});
