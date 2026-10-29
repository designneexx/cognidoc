import { readFileSync } from 'node:fs';
import { describe, it, expect, afterEach } from 'vitest';
import { scanBeing, parseGitignore } from '../system/being/fsScanner';
import { makeProject } from './fixture';

const HARD_LIMIT = 400_000;
let cleanup: (() => void) | null = null;

afterEach(() => {
  cleanup?.();
  cleanup = null;
});

function scan(files: Record<string, string>): ReturnType<typeof scanBeing> {
  const project = makeProject(files);
  cleanup = project.cleanup;
  return scanBeing(project.rootDir, { hardFileCharLimit: HARD_LIMIT });
}

describe('scanBeing', () => {
  it('собирает файлы с путями от корня проекта', () => {
    const being = scan({
      'package.json': '{}',
      'src/main.ts': 'export {}',
      'src/core/scanner.ts': 'export {}',
    });

    expect(being.files.map((file) => file.relPath).sort()).toEqual([
      'package.json',
      'src/core/scanner.ts',
      'src/main.ts',
    ]);
  });

  it('не берёт в разбор собственный вывод', () => {
    // Каждый прогон писал документацию в philosophy-represenation/, а следующий
    // разбирал её как исходный код: 40 файлов проекта превращались в 134
    // компоненты, и утверждения о сгенерированном markdown шли в статистику
    // наравне с утверждениями о коде. Система подтверждала сама себя.
    const being = scan({
      'src/main.ts': 'export {}',
      'philosophy-represenation/main.md': '# документ прошлого прогона',
      'philosophy-represenation/index.md': '# справочник прошлого прогона',
      'philosophy-represenation/details/src/main_ts.md': '# страница файла',
    });

    expect(being.files.map((file) => file.relPath)).toEqual(['src/main.ts']);
  });

  it('помечает офисные документы бинарными, а не роняет разбор на них', () => {
    // .docx — zip-контейнер. Раньше он проходил сканер как текст и падал уже
    // на чтении, из-за чего в отчёте прогона появлялись три «провала разбора»
    // там, где разбирать нечего по определению.
    const being = scan({ 'src/main.ts': 'export {}', 'docs/spec.docx': 'PKдвоичное' });
    const docx = being.files.find((file) => file.relPath === 'docs/spec.docx');

    expect(docx?.isBinary).toBe(true);
  });

  it('не берёт в разбор временные файлы редакторов', () => {
    // Открытый в LibreOffice .docx оставляет рядом .~lock.<имя>#, и он попадал
    // в разбор наравне с исходниками: система выносила утверждения о файле,
    // которого через минуту не будет.
    const being = scan({
      'src/main.ts': 'export {}',
      'docs/.~lock.spec.docx#': 'user,host,date',
      'docs/~$spec.docx': 'мусор Word',
      'src/main.ts~': 'резервная копия',
      'src/.#main.ts': 'ссылка Emacs',
    });

    expect(being.files.map((file) => file.relPath)).toEqual(['src/main.ts']);
    expect(being.skipped.map((item) => item.reason)).toContain('временный файл редактора');
  });

  it('не берёт в разбор артефакты и кэш собственных прогонов', () => {
    const being = scan({
      'src/main.ts': 'export {}',
      '.cognidoc/cache/abc.json': '{"value":1}',
      '.cognidoc/run/00-being.json': '{"files":[]}',
    });

    expect(being.files.map((file) => file.relPath)).toEqual(['src/main.ts']);
  });

  it('даёт абсолютный путь, по которому файл действительно читается', () => {
    const being = scan({ 'src/main.ts': 'export {}' });
    const file = being.files[0]!;

    // Прежняя версия отдавала путь относительно сканируемой папки,
    // а читала его от process.cwd(): при разборе чужого проекта
    // содержимое молча оказывалось пустым.
    expect(file.absPath).toMatch(/[/\\]src[/\\]main\.ts$/);
    expect(readFileSync(file.absPath, 'utf-8')).toBe('export {}');
  });

  it('не заходит в node_modules и .git', () => {
    const being = scan({
      'src/main.ts': 'export {}',
      'node_modules/left-pad/index.js': 'module.exports = 1',
      '.git/config': '[core]',
    });

    expect(being.files.map((file) => file.relPath)).toEqual(['src/main.ts']);
  });

  it('не отдаёт секреты и сообщает об этом', () => {
    const being = scan({
      'src/main.ts': 'export {}',
      '.env': 'OPEN_AI_API_KEY=sk-real-key',
      'server.pem': '-----BEGIN PRIVATE KEY-----',
    });

    expect(being.files.map((file) => file.relPath)).toEqual(['src/main.ts']);
    expect(being.skipped.map((item) => item.relPath).sort()).toEqual(['.env', 'server.pem']);
  });

  it('исключает env-файлы любой формы, а не только .env', () => {
    // .example.env начинается не с «.env», и первая версия проверки его пропускала:
    // в выводе появилась страница с описанием env-файла целевого проекта.
    const being = scan({
      'src/main.ts': 'export {}',
      '.env': 'KEY=1',
      '.env.local': 'KEY=1',
      '.env.production': 'KEY=1',
      '.example.env': 'KEY=your_key_here',
      'env.example': 'KEY=your_key_here',
      'config/environment.ts': 'export const x = 1;',
    });

    expect(being.files.map((file) => file.relPath).sort()).toEqual([
      // environment.ts — не env-файл: слово внутри слова, а не отдельный сегмент.
      'config/environment.ts',
      'src/main.ts',
    ]);
    expect(being.skipped).toHaveLength(5);
  });

  it('исключает приватные ключи и хранилища', () => {
    const being = scan({
      'a.ts': 'export {}',
      'server.pem': 'x',
      'signing.key': 'x',
      'app.keystore': 'x',
      id_ed25519: 'x',
      'secrets.json': 'x',
    });

    expect(being.files.map((file) => file.relPath)).toEqual(['a.ts']);
  });

  it('исключает lock-файлы из разбора', () => {
    const being = scan({ 'package.json': '{}', 'package-lock.json': '{}' });

    expect(being.files.map((file) => file.relPath)).toEqual(['package.json']);
    expect(being.skipped[0]?.reason).toBe('lock-файл');
  });

  it('помечает двоичные файлы, но из Бытия не выбрасывает', () => {
    const being = scan({ 'logo.png': 'fake', 'src/main.ts': 'export {}' });

    const png = being.files.find((file) => file.relPath === 'logo.png');
    expect(png?.isBinary).toBe(true);

    const ts = being.files.find((file) => file.relPath === 'src/main.ts');
    expect(ts?.isBinary).toBe(false);
  });

  it('уважает .gitignore', () => {
    const being = scan({
      '.gitignore': 'generated/\n*.log\n!keep.log\n',
      'src/main.ts': 'export {}',
      'generated/api.ts': 'export {}',
      'debug.log': 'x',
      'keep.log': 'x',
    });

    const paths = being.files.map((file) => file.relPath).sort();
    expect(paths).toContain('src/main.ts');
    expect(paths).toContain('keep.log');
    expect(paths).not.toContain('generated/api.ts');
    expect(paths).not.toContain('debug.log');
  });

  it('строит текстовое дерево с каталогами', () => {
    const being = scan({ 'src/core/a.ts': 'x', 'src/b.ts': 'x', 'README.md': 'x' });

    expect(being.tree).toContain('src/');
    expect(being.tree).toContain('core/');
    expect(being.tree).toContain('README.md');
  });

  it('не читает содержимое при сканировании', () => {
    // Размер берётся из stat, а не из прочитанного текста: иначе каждый файл
    // проекта читался бы ещё до того, как кто-то решил, нужен ли он.
    const being = scan({ 'big.ts': 'x'.repeat(1000) });
    expect(being.files[0]!.sizeBytes).toBe(1000);
  });
});

describe('parseGitignore', () => {
  it('разбирает якорь, каталог и отрицание', () => {
    const rules = parseGitignore(
      ['# комментарий', '', '/root-only.txt', 'build/', '!build/keep'].join('\n'),
    );
    expect(rules).toHaveLength(3);
    expect(rules[1]!.dirOnly).toBe(true);
    expect(rules[2]!.negated).toBe(true);
  });
});
