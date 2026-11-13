/**
 * Порт ответов на вопросы, оставшиеся после разбора.
 *
 * Инженер разбирает проект снизу вверх и оставляет вопросы, на которые из
 * одного файла не ответить. Ядро собирает под них материал из кода и
 * передаёт сюда. Отвечать может человек, другая модель или база знаний —
 * ядро ждёт ответа столько, сколько нужно.
 *
 * Отказаться можно: `undefined` означает «не берусь», и тогда ядро отвечает
 * своим автором-Разрешителем. Ответ проходит ту же проверку, что и ответ
 * Разрешителя: ссылка на несуществующие строки понижает его до границы
 * разбора, а не пропускает в документацию как факт.
 */

export type CodeReference = {
  relPath: string;
  /** 1-based, включительно. */
  fromLine: number;
  toLine: number;
};

/** Участок кода, который ядро сочло относящимся к вопросам, с номерами строк. */
export type CodeExcerpt = CodeReference & {
  /** Почему показан: «объявление estimateTokens», «найдено поиском». */
  why: string;
  text: string;
};

export type QuestionMaterial = {
  /** Пути файлов разбираемой части. */
  componentFiles: string[];
  /** Назначение части по разбору Инженера. */
  purpose: string;
  questions: {
    question: string;
    /** Где, по мнению Инженера, лежит ответ. Только существующие пути и имена. */
    candidates: string[];
  }[];
  /** Код самой части с номерами строк. */
  source: string;
  /** Объявления и участки, собранные по индексу и графу. */
  excerpts: CodeExcerpt[];
  /** Места использования имён из вопросов. */
  usages: { name: string; relPath: string; line: number; text: string }[];
  /** От чего часть зависит — по графу импортов. */
  dependencies: { relPath: string; purpose: string; entities: string[] }[];
  /** Кто зависит от части. */
  dependents: { relPath: string; purpose: string }[];
  /** Внешние пакеты: их кода в проекте нет. */
  externals: string[];
  /** Имена из вопросов, которых в проекте нет вовсе. */
  unknownNames: string[];
  /** Найденное поиском вне кода проекта — контекст, не доказательство. */
  context: { source: string; text: string }[];
};

export type QuestionAnswer = {
  /** Текст вопроса дословно: по нему ответ сопоставляется с вопросом. */
  question: string;
  answered: boolean;
  /**
   * При `answered` — объяснение. Иначе — граница разбора: что определяет
   * поведение и почему из кода проекта это не выводится.
   */
  answer: string;
  /** `project` — ответ в коде проекта, `outside` — за его пределами. */
  scope: 'project' | 'outside';
  /** Обязательны для `answered`: без ссылки на код ответ станет границей. */
  evidence: CodeReference[];
};

export interface QuestionResolver {
  /**
   * Ответы на вопросы одной части. `undefined` — отказ, ядро ответит само.
   * Вопрос без ответа в списке закрывается ядром как граница разбора.
   */
  resolve(material: QuestionMaterial): Promise<QuestionAnswer[] | undefined>;
}
