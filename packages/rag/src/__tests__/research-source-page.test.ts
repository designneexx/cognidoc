import { describe, expect, it } from 'vitest';
import { sourcePage } from '../research/files';

describe('прямые сведения из README', () => {
  it('сохраняет полный первый абзац с переносами строк, без обрезания на 400 знаках', () => {
    const paragraph = [
      'Генератор представления проекта и сервис «Спроси Вики». Ядро разбирает исходники,',
      'строит документацию и публикует её в PostgreSQL с семантическим индексом.',
      'Веб-интерфейс содержит отдельные сохраняемые чаты для каждого режима;',
      'JSON документации и API остаются доступны сервису и интеграциям.',
      'Пользователь может продолжать исследование выбранных исходников, задавать уточнения',
      'и сохранять результаты без повторного анализа неизменившихся файлов.',
    ];
    const page = sourcePage({
      path: 'README.md',
      fingerprint: 'snapshot',
      text: `# Cognidoc\n\n${paragraph.join('\n')}\n\nСледующий абзац.`,
    });
    expect(page.purpose).toBe(paragraph.join(' '));
    expect(page.purpose!.length).toBeGreaterThan(400);
  });

  it('пропускает frontmatter, заголовки, бейджи, комментарии и блоки кода', () => {
    const page = sourcePage({
      path: 'README.md',
      fingerprint: 'snapshot',
      text: [
        '---',
        'title: Project',
        '---',
        'Project',
        '=======',
        '',
        '[![Build](badge.svg)](https://example.com/build)',
        '',
        '<!-- Generated heading -->',
        '```sh',
        'npm install',
        '```',
        '',
        'Полезное описание проекта,',
        'продолжающееся на следующей строке.',
        '',
        '## Установка',
      ].join('\r\n'),
    });
    expect(page.purpose).toBe('Полезное описание проекта, продолжающееся на следующей строке.');
  });
});
