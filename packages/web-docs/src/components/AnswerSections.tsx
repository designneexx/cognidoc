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

function SectionCard({
  section,
  index,
  streaming,
}: {
  section: AnswerSection;
  index: number;
  streaming?: boolean;
}) {
  const writing = section.writing && streaming;
  return (
    <div className="answer__section">
      <div className="answer__section-head">
        <span className="answer__section-index">{index + 1}</span>
        <span className="answer__section-title">{section.title || 'Раздел'}</span>
        {writing ? <span className="answer__section-badge">пишется</span> : null}
      </div>

      {section.body.trim() ? (
        <div className="answer__section-body">
          <MarkdownView markdown={section.body} />
        </div>
      ) : section.summary ? (
        <div className="answer__section-body">
          <MarkdownView markdown={section.summary} />
        </div>
      ) : writing ? (
        <p className="ask__pending">Готовлю раздел…</p>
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
 *
 * Сводка стоит над разделами. Она приходит последней, потому что суммирует
 * готовое, но её место задано порядком чтения: сначала ответ на вопрос,
 * потом подробности. Пока сводки нет, на её месте — строка о том, что она
 * собирается: иначе блок появился бы сверху уже после того, как читатель
 * начал смотреть разделы, и сдвинул бы всё вниз.
 */
export function AnswerSections({
  sections,
  summary,
  streaming,
  showSummary = true,
}: {
  sections: AnswerSection[];
  summary?: string;
  streaming?: boolean;
  showSummary?: boolean;
}) {
  const ordered = [...sections].sort((left, right) => left.index - right.index);

  if (ordered.length === 0) return null;

  return (
    <div className="answer">
      <div className="answer__head">
        <span className="answer__count">Разделов: {ordered.length}</span>
      </div>

      {showSummary && summary ? (
        <div className="answer__overview">
          <div className="answer__overview-title">Кратко</div>
          <MarkdownView markdown={summary} />
        </div>
      ) : showSummary && streaming ? (
        <div className="answer__overview answer__overview--pending">
          Собираю сводку по всем разделам…
        </div>
      ) : null}

      {ordered.map((section, index) => (
        <SectionCard key={section.index} section={section} index={index} streaming={streaming} />
      ))}
    </div>
  );
}
