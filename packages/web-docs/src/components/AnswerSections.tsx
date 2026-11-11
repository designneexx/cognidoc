import { useState } from 'react';
import type { AnswerSection } from '../ask/turn';
import { MarkdownView } from './MarkdownView';

/**
 * Раздел ответа: видна суть, тело — по требованию.
 *
 * Читатель уже знает часть системы, и пересказ ему не нужен. Прежде ответ
 * приходил стеной текста, где нужное лежало в конце: чтобы найти ответ,
 * приходилось прочитать всё. Теперь по умолчанию виден один-два предложения,
 * ближайшие к вопросу, а подробности раскрываются кликом — когда они
 * действительно нужны.
 *
 * Раздел раскрывается по клику, а не по наведению: наведение не работает
 * на планшете и срабатывает случайно при прокрутке.
 */

function SectionCard({ section, index }: { section: AnswerSection; index: number }) {
  const [open, setOpen] = useState(false);
  const hasBody = section.body.trim().length > 0 && section.body.trim() !== section.summary.trim();

  return (
    <div className={open ? 'answer__section answer__section--open' : 'answer__section'}>
      <button
        type="button"
        className="answer__section-head"
        onClick={() => setOpen((current) => !current)}
        aria-expanded={open}
        disabled={!hasBody}
      >
        <span className="answer__section-index">{index + 1}</span>
        <span className="answer__section-title">{section.title || 'Раздел'}</span>
        {section.writing ? <span className="answer__section-badge">пишется</span> : null}
        {hasBody ? <span className="answer__section-toggle">{open ? '▾' : '▸'}</span> : null}
      </button>

      <div className="answer__section-summary">
        <MarkdownView markdown={section.summary} />
      </div>

      {open && hasBody ? (
        <div className="answer__section-body">
          <MarkdownView markdown={section.body} />
        </div>
      ) : null}
    </div>
  );
}

/**
 * Разделы ответа.
 *
 * «Развернуть всё» есть, потому что иногда нужен весь разбор, а не ответ:
 * при первом знакомстве с системой читают подряд. Одна кнопка дешевле, чем
 * девять кликов, и не мешает: по умолчанию всё свёрнуто.
 */
export function AnswerSections({ sections }: { sections: AnswerSection[] }) {
  const [allOpen, setAllOpen] = useState(false);
  const ordered = [...sections].sort((left, right) => left.index - right.index);
  const expandable = ordered.filter(
    (section) => section.body.trim().length > 0 && section.body.trim() !== section.summary.trim(),
  );

  if (ordered.length === 0) return null;

  return (
    <div className="answer">
      <div className="answer__head">
        <span className="answer__count">Разделов: {ordered.length}</span>
        {expandable.length > 0 ? (
          <button
            type="button"
            className="answer__expand"
            onClick={() => setAllOpen((current) => !current)}
          >
            {allOpen ? 'Свернуть всё' : 'Развернуть всё'}
          </button>
        ) : null}
      </div>

      {ordered.map((section, index) => (
        // При «развернуть всё» карточка стартует открытой; собственный клик
        // остаётся за ней, поэтому состояние задаётся ключом, а не приходит
        // внутрь пропом: иначе одна кнопка перебивала бы другую.
        <SectionCard key={`${allOpen}-${section.index}`} section={section} index={index} />
      ))}
    </div>
  );
}
