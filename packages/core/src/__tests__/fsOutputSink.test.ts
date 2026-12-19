import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createFsOutputSink } from '../system/io/fsOutputSink';
import { makeProject } from './fixture';

const relative = 'philosophy-represenation/documentation.json';
const previous = '{"version":1}\n';
const chunk = 1024 * 1024;
// У первой границы в 1 МиБ остаётся один байт перед четырёхбайтовым символом.
const content = '{"text":"' + 'я'.repeat((chunk - 10) / 2) + '🧭' + 'м'.repeat(chunk) + '"}\n';
const document = { content, projectName: 'Пример', pages: 1, groups: 1 };

describe('потоковая запись документации на диск', () => {
  it('сообщает записанные байты UTF-8, публикует целый файл только в конце', async ({
    onTestFinished,
  }) => {
    const project = makeProject({ [relative]: previous });
    onTestFinished(project.cleanup);
    const path = join(project.rootDir, relative);
    const dir = dirname(path);
    const counts: number[] = [];
    const result = await createFsOutputSink(project.rootDir).writeDocumentation(
      document,
      ({ stage, done, total, message }) => {
        expect(stage).toBe('file');
        expect(message).toBeTruthy();
        expect(total).toBe(Buffer.byteLength(content));
        counts.push(done);
        if (done === total) {
          expect(readFileSync(path, 'utf8')).toBe(content);
          expect(readdirSync(dir)).toEqual(['documentation.json']);
        } else {
          expect(readFileSync(path, 'utf8')).toBe(previous);
          if (done) {
            const temporary = readdirSync(dir).find((file) => file.endsWith('.tmp'));
            expect(statSync(join(dir, temporary!)).size).toBe(done);
          }
        }
      },
    );
    expect(result).toEqual({ location: path, updated: true });
    expect(counts).toEqual([
      0,
      chunk - 1,
      2 * chunk - 1,
      3 * chunk - 1,
      Buffer.byteLength(content),
    ]);
  });

  it('при прерывании записи удаляет временный файл и сохраняет прежнее содержимое', async ({
    onTestFinished,
  }) => {
    const project = makeProject({ [relative]: previous });
    onTestFinished(project.cleanup);
    const path = join(project.rootDir, relative);
    await expect(
      createFsOutputSink(project.rootDir).writeDocumentation(document, ({ done, total }) => {
        if (done > 0 && done < total) throw new Error('Прервано');
      }),
    ).rejects.toThrow('Прервано');
    expect(readFileSync(path, 'utf8')).toBe(previous);
    expect(readdirSync(dirname(path))).toEqual(['documentation.json']);
  });

  it('не объявляет 100% при отказе замены целевого файла', async ({ onTestFinished }) => {
    const project = makeProject({ [relative + '/inside']: previous });
    onTestFinished(project.cleanup);
    const path = join(project.rootDir, relative);
    let completed = false;
    await expect(
      createFsOutputSink(project.rootDir).writeDocumentation(document, ({ done, total }) => {
        if (done === total) completed = true;
      }),
    ).rejects.toThrow();
    expect(completed).toBe(false);
    expect(readdirSync(dirname(path))).toEqual(['documentation.json']);
    expect(readFileSync(join(path, 'inside'), 'utf8')).toBe(previous);
  });
});
