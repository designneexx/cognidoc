import { Highlight, themes } from 'prism-react-renderer';
import type { DiffHunk, FileDiff } from '../ask/api';

/**
 * Изменения файла: только правленые участки, как в обзоре merge request.
 *
 * Файл целиком здесь не нужен. Читатель просил поправить одну функцию, и
 * показать ему ради этого шестьсот строк — значит спрятать правку в шуме.
 * Видно: заголовок файла, номера строк с обеих сторон и ровно те места,
 * которые меняются, с двумя строками контекста вокруг.
 *
 * Подсветка настоящая — по языку файла, через prism. Своими руками её
 * делать не нужно: библиотека знает синтаксис, а мы знаем только расширение.
 */

const THEME = themes.vsDark;

/** Цвет полосы слева: строка добавлена, удалена или просто контекст. */
function lineClass(kind: DiffHunk['lines'][number]['kind']): string {
  if (kind === 'added') return 'diff__line diff__line--added';
  if (kind === 'removed') return 'diff__line diff__line--removed';

  return 'diff__line';
}

function markerOf(kind: DiffHunk['lines'][number]['kind']): string {
  if (kind === 'added') return '+';
  if (kind === 'removed') return '−';

  return ' ';
}

/**
 * Один фрагмент с подсветкой.
 *
 * Подсвечивается текст фрагмента целиком, а не построчно: prism разбирает
 * синтаксис в пределах блока, и построчная подсветка ломает многострочные
 * конструкции — шаблонные строки, JSX, комментарии.
 */
function Hunk({ hunk, language }: { hunk: DiffHunk; language: string }) {
  return (
    <div className="diff__hunk">
      <p className="diff__header">{hunk.header}</p>
      <Highlight
        theme={THEME}
        code={hunk.lines.map((line) => line.text).join('\n')}
        language={language}
      >
        {({ tokens, getTokenProps }) => (
          <pre className="diff__pre">
            {tokens.map((line, index) => {
              const source = hunk.lines[index] ?? { kind: 'context' as const, text: '' };

              return (
                <div key={index} className={lineClass(source.kind)}>
                  <span className="diff__num">{source.oldLine ?? ''}</span>
                  <span className="diff__num">{source.newLine ?? ''}</span>
                  <span className="diff__mark">{markerOf(source.kind)}</span>
                  <span className="diff__code">
                    {line.map((token, tokenIndex) => (
                      <span key={tokenIndex} {...getTokenProps({ token })} />
                    ))}
                  </span>
                </div>
              );
            })}
          </pre>
        )}
      </Highlight>
    </div>
  );
}

/** Новый файл показывается целиком: сравнивать его не с чем. */
function NewFile({ diff }: { diff: FileDiff }) {
  const lines = (diff.content ?? '').split('\n');

  return (
    <Highlight theme={THEME} code={lines.join('\n')} language={diff.language ?? 'tsx'}>
      {({ tokens, getTokenProps }) => (
        <pre className="diff__pre">
          {tokens.map((line, index) => (
            <div key={index} className="diff__line diff__line--added">
              <span className="diff__num">{''}</span>
              <span className="diff__num">{index + 1}</span>
              <span className="diff__mark">+</span>
              <span className="diff__code">
                {line.map((token, tokenIndex) => (
                  <span key={tokenIndex} {...getTokenProps({ token })} />
                ))}
              </span>
            </div>
          ))}
        </pre>
      )}
    </Highlight>
  );
}

export function DiffView({ diffs }: { diffs: FileDiff[] }) {
  const changed = diffs.filter((diff) => diff.added || diff.hunks.length > 0);

  if (changed.length === 0) return null;

  return (
    <div className="diff">
      {changed.map((diff) => (
        <div className="diff__file" key={diff.path}>
          <p className="diff__path">
            <code>{diff.path}</code>
            <span className="diff__stat">
              {diff.addedLines > 0 ? <span className="diff__plus">+{diff.addedLines}</span> : null}
              {diff.removedLines > 0 ? (
                <span className="diff__minus">−{diff.removedLines}</span>
              ) : null}
              {diff.added ? <span className="diff__new">новый файл</span> : null}
            </span>
          </p>

          {diff.added ? (
            <NewFile diff={diff} />
          ) : (
            diff.hunks.map((hunk, index) => (
              <Hunk key={index} hunk={hunk} language={diff.language ?? 'tsx'} />
            ))
          )}
        </div>
      ))}
    </div>
  );
}
