import { generateDiffFile } from '@git-diff-view/file';
import { DiffModeEnum, DiffView as GitDiffView } from '@git-diff-view/react';
import { useMemo } from 'react';
import type { FileDiff } from '../ask/api';
import '@git-diff-view/react/styles/diff-view-pure.css';

/**
 * Изменения файла: только правленые участки, как в обзоре merge request.
 *
 * Diff считает библиотека, а не мы и не сервер. Прежде сравнение жило на
 * бэкенде и отдавалось готовыми hunk'ами; это работало, но сервер держал
 * разбор diff-формата, подсветку и нумерацию строк — всё, что нужно только
 * показу. Теперь сервер отдаёт два полных текста, а `@git-diff-view` делает
 * из них сравнение: сворачивает неизменённые участки, подсвечивает код
 * и рисует номера строк с обеих сторон.
 *
 * Подсветка — встроенная (lowlight/highlight.js), поэтому свой парсер здесь
 * не нужен: язык приходит с сервера по расширению файла.
 */

/**
 * Одна пара «было / стало».
 *
 * `generateDiffFile` считает diff по двум строкам через свой алгоритм.
 * Компонент `DiffView` сам этого не делает: если дать ему `data` с пустым
 * списком hunks, он честно покажет пустоту. Поэтому diff строится здесь,
 * один раз на файл — в `useMemo`, иначе пересчёт шёл бы на каждый рендер.
 */
function FileBlock({ diff }: { diff: FileDiff }) {
  const language = diff.language ?? 'plaintext';

  const file = useMemo(
    () => {
      const instance = generateDiffFile(
        diff.added ? '' : diff.path,
        diff.before,
        diff.path,
        diff.after,
        language,
        language,
      );

      instance.init();
      instance.buildSplitDiffLines();
      instance.buildUnifiedDiffLines();

      return instance;
    },
    // Тексты меняются только приходом нового плана: строка сравнения
    // дешевле, чем сравнение объектов.
    [diff.path, diff.before, diff.after, language, diff.added],
  );

  const added = file.additionLength;
  const removed = file.deletionLength;

  return (
    <div className="diff__file">
      <p className="diff__path">
        <code>{diff.path}</code>
        <span className="diff__stat">
          {added > 0 ? <span className="diff__plus">+{added}</span> : null}
          {removed > 0 ? <span className="diff__minus">−{removed}</span> : null}
          {diff.added ? <span className="diff__new">новый файл</span> : null}
        </span>
      </p>

      <GitDiffView
        diffFile={file}
        diffViewMode={DiffModeEnum.Unified}
        diffViewTheme={
          document.documentElement.dataset.theme?.endsWith('-light') ? 'light' : 'dark'
        }
        diffViewHighlight
        diffViewWrap={false}
        diffViewFontSize={12}
      />
    </div>
  );
}

export default function DiffFiles({ diffs }: { diffs: FileDiff[] }) {
  // Файлы без изменений не показываются: план мог предложить переписать файл
  // ровно тем же содержимым, и пустой блок только сбивает с толку.
  const changed = diffs.filter((diff) => diff.added || diff.before !== diff.after);

  if (changed.length === 0) return null;

  return (
    <div className="diff">
      {changed.map((diff) => (
        <FileBlock key={diff.path} diff={diff} />
      ))}
    </div>
  );
}
