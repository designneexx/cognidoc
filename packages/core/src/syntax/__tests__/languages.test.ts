import { describe, expect, it } from 'vitest';
import { parseContent } from '../parse';

/**
 * Извлечение по языкам проверяется на том, что грамматики различаются:
 * вид объявления, владелец, вложенность и форма импорта. Один общий тест
 * на всё это не поймал бы случай, когда в одном языке метод считается
 * полем, а в другом теряется сам класс.
 */

type Case = {
  ext: string;
  content: string;
  expectDecls: string[];
  expectImports: string[];
};

function declsOf(ext: string, content: string): string[] {
  return parseContent({ relPath: `sample${ext}`, ext, content }).decls.map(
    (decl) => `${decl.kind}:${decl.owner ?? '-'}.${decl.name}`,
  );
}

function importsOf(ext: string, content: string): string[] {
  return parseContent({ relPath: `sample${ext}`, ext, content }).imports.map(
    (item) => `${item.form}:${item.specifier}`,
  );
}

const CASES: Case[] = [
  {
    ext: '.ts',
    content: [
      'import { a } from "./a";',
      'const lazy = import("./lazy");',
      'export class Bench {',
      '  start() { this.run(); }',
      '  run(): void {}',
      '}',
      'export interface Shape { x: number }',
    ].join('\n'),
    expectDecls: [
      'константа:-.lazy',
      'класс:-.Bench',
      'метод:Bench.start',
      'метод:Bench.run',
      'интерфейс:-.Shape',
      'свойство:Shape.x',
    ],
    expectImports: ['static:./a', 'dynamic:./lazy'],
  },
  {
    ext: '.py',
    content: [
      'from pkg.mod import thing',
      'class Base:',
      '    @property',
      '    def name(self):',
      '        return 1',
      '    def run(self):',
      '        pass',
    ].join('\n'),
    // Декоратор входит в диапазон: без `@property` смысл метода другой.
    expectDecls: ['класс:-.Base', 'метод:Base.name', 'метод:Base.run'],
    expectImports: ['static:pkg.mod'],
  },
  {
    ext: '.go',
    content: [
      'package main',
      'import "fmt"',
      'type Task struct { ID int }',
      'func (t *Task) Run() {}',
      'func top() {}',
    ].join('\n'),
    expectDecls: ['тип:-.Task', 'метод:Task.Run', 'функция:-.top'],
    expectImports: ['static:fmt'],
  },
  {
    ext: '.java',
    content: [
      'import java.util.List;',
      'public class Svc {',
      '  private int count;',
      '  public void run() {}',
      '}',
    ].join('\n'),
    expectDecls: ['класс:-.Svc', 'поле:Svc.count', 'метод:Svc.run'],
    expectImports: ['static:java.util.List'],
  },
  {
    ext: '.cs',
    content: [
      'using System.Linq;',
      'namespace App {',
      '  public class Svc {',
      '    public void Run() {}',
      '    public int Value { get; set; }',
      '  }',
      '}',
    ].join('\n'),
    expectDecls: [
      'пространство имён:-.App',
      'класс:App.Svc',
      'метод:Svc.Run',
      'свойство:Svc.Value',
    ],
    // `using` приносит пространство имён, а не файл: форма сохранена отдельно.
    expectImports: ['using:System.Linq'],
  },
  {
    ext: '.cpp',
    content: [
      '#include <vector>',
      '#include "core.hpp"',
      'class Svc {',
      ' public:',
      '  void run();',
      '  int count;',
      '};',
      'void Svc::run() {}',
    ].join('\n'),
    expectDecls: ['класс:-.Svc', 'метод:Svc.run', 'поле:Svc.count', 'метод:Svc.run'],
    expectImports: ['include:vector', 'include:core.hpp'],
  },
  {
    ext: '.rs',
    content: [
      'use std::io;',
      'struct Task { id: u32 }',
      'impl Task {',
      '  pub fn run(&self) {}',
      '}',
    ].join('\n'),
    expectDecls: ['структура:-.Task', 'метод:Task.run'],
    expectImports: ['use:std::io'],
  },
  {
    ext: '.php',
    content: [
      '<?php',
      'use Some\\Thing;',
      'require "bootstrap.php";',
      'class Svc {',
      '  public function run() {}',
      '}',
    ].join('\n'),
    expectDecls: ['класс:-.Svc', 'метод:Svc.run'],
    expectImports: ['use:Some\\Thing', 'include:bootstrap.php'],
  },
  {
    ext: '.rb',
    content: ["require_relative './helper'", 'class Svc', '  def run', '  end', 'end'].join('\n'),
    expectDecls: ['класс:-.Svc', 'метод:Svc.run'],
    expectImports: ['static:./helper'],
  },
];

describe('извлечение объявлений по языкам', () => {
  for (const item of CASES) {
    it(`разбирает ${item.ext}`, () => {
      expect(declsOf(item.ext, item.content)).toEqual(item.expectDecls);
      expect(importsOf(item.ext, item.content)).toEqual(item.expectImports);
    });
  }

  it('не считает вызов и строку объявлением', () => {
    const source = [
      'const doc = "import x from \'./fake\'";',
      'function real() {',
      '  return other();',
      '}',
    ].join('\n');

    // Строка с текстом импорта остаётся константой: импортом она не становится.
    expect(declsOf('.ts', source)).toEqual(['константа:-.doc', 'функция:-.real']);
    expect(importsOf('.ts', source)).toEqual([]);
  });

  it('сохраняет вложенные объявления и владельца', () => {
    const source = ['class Outer {', '  inner() {', '    class Deep {}', '  }', '}'].join('\n');
    const parsed = parseContent({ relPath: 'a.ts', ext: '.ts', content: source });

    expect(parsed.decls.map((decl) => `${decl.owner ?? '-'}.${decl.name}`)).toEqual([
      '-.Outer',
      'Outer.inner',
      'Outer.Deep',
    ]);
    // Вложенность отмечена: фильтр сущностей потом отбросит Deep,
    // но потерять его при извлечении нельзя — это уже другой вопрос.
    expect(parsed.decls.at(-1)?.nested).toBe(true);
  });

  it('различает одноимённые методы разных классов', () => {
    const source = ['class A { run() {} }', 'class B { run() {} }'].join('\n');
    const parsed = parseContent({ relPath: 'a.ts', ext: '.ts', content: source });

    expect(parsed.decls.filter((decl) => decl.name === 'run').map((decl) => decl.owner)).toEqual([
      'A',
      'B',
    ]);
  });

  it('даёт точные диапазоны и сниппет из оригинала', () => {
    const source = ['const x = 1;', 'function run(a: number) {', '  return a + 1;', '}'].join('\n');
    const parsed = parseContent({ relPath: 'a.ts', ext: '.ts', content: source });
    const run = parsed.decls.find((decl) => decl.name === 'run');

    expect(run).toMatchObject({ fromLine: 2, toLine: 4 });
    expect(run?.snippet).toBe('function run(a: number) {\n  return a + 1;\n}');
    expect(run?.declaration).toBe('function run(a: number)');
  });

  it('не путает экспортную пересылку с объявлением', () => {
    const parsed = parseContent({
      relPath: 'index.ts',
      ext: '.ts',
      content: 'export { Missing } from "./events";\n',
    });

    expect(parsed.decls).toEqual([]);
    expect(parsed.imports).toEqual([{ specifier: './events', form: 'reexport' }]);
  });

  it('отличает локальный заголовок C++ от системного', () => {
    const parsed = parseContent({
      relPath: 'main.cpp',
      ext: '.cpp',
      content: ['#include "core.hpp"', '#include <vector>'].join('\n'),
    });

    // Кавычки — заголовок проекта, угловые скобки — системный: от этого
    // зависит, станет ли include ребром графа.
    expect(parsed.imports).toEqual([
      { specifier: 'core.hpp', form: 'include', local: true },
      { specifier: 'vector', form: 'include', local: false },
    ]);
  });
});
