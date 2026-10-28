import { AuthorRole } from '../config';
import { S } from '../system/io/json';
import type { SynthesisNode } from '../types';
import type { AuthorSpec } from './types';

/**
 * Методолог обучения, второе применение — и то, ради которого роль стоило вводить.
 *
 * До этого он только выручал Инженера на непонятных файлах. Здесь он делает
 * то, что заявлено его определением: определяет логику входа в материал.
 * Главный документ должен читаться как научная работа, где каждый следующий
 * раздел опирается на понятое в предыдущем, — а такой порядок нельзя вывести
 * ни из структуры каталогов, ни из графа импортов. Слои зависимостей говорят,
 * что от чего зависит; они не говорят, с чего человеку начинать.
 */

export type CurriculumInput = {
  projectName: string;
  purpose: string;
  roots: SynthesisNode[];
  /** Первичное по мнению Эпистемолога: кандидаты на первые разделы. */
  foundations: { relPaths: string[]; kind: string; primacy: number; purpose: string }[];
  layerCount: number;
  cycles: string[][];
  unknowns: string[];
};

export type Curriculum = {
  thesis: string;
  entryPoint: string;
  sections: {
    title: string;
    why: string;
    covers: string[];
    questionAnswered: string;
  }[];
};

export const curriculumSpec: AuthorSpec<CurriculumInput, Curriculum> = {
  role: AuthorRole.Methodologist,
  promptVersion: 'curriculum.v1',
  system: [
    'Ты методолог обучения. Тебе нужно построить порядок изучения проекта.',
    '',
    'Результат пойдёт в оглавление главного документа, и читать его будут',
    'сверху вниз, один раз, не перепрыгивая. Значит каждый раздел обязан',
    'опираться только на то, что уже объяснено выше.',
    '',
    'Как строится такой порядок:',
    '- начинай с того, без чего остальное непонятно: с задачи, которую проект',
    '  решает, и с понятий, в которых он о ней говорит;',
    '- дальше основания: то, что задаёт условия для всего прочего;',
    '- затем механизмы, каждый на месте, где для него уже есть все понятия;',
    '- сборку и точки входа — после механизмов, а не до: точка входа',
    '  ничего не объясняет тому, кто не знает, что она соединяет;',
    '- в конце то, что можно узнать последним, ничего не потеряв.',
    '',
    'questionAnswered — вопрос, на который раздел отвечает. Он важнее заголовка:',
    'раздел, не отвечающий ни на один вопрос читателя, в документе не нужен.',
    '',
    'why — почему раздел стоит именно здесь, а не раньше и не позже.',
    'Ответ «так логичнее» не годится. Нужно сказать, какое понятие из',
    'предыдущих разделов здесь требуется.',
    '',
    'covers — имена групп или пути, разбираемые в разделе. Только из тех,',
    'что тебе даны.',
    '',
    'thesis — одно предложение о том, что за проект. С него документ начнётся.',
    'Разделов делай столько, сколько требует предмет: не дроби ради дробления',
    'и не сваливай несвязное в один.',
  ].join('\n'),
  shape: S.object({
    thesis: S.string('что это за проект, одно предложение'),
    entryPoint: S.string('путь к файлу, с которого читателю стоит начать чтение кода'),
    sections: S.array(
      S.object({
        title: S.string('заголовок раздела'),
        questionAnswered: S.string('вопрос читателя, на который отвечает раздел'),
        why: S.string('почему раздел стоит именно на этом месте'),
        covers: S.array(S.string('имя группы или путь, разбираемый в разделе')),
      }),
    ),
  }),
  buildPrompt(input) {
    const parts: string[] = [
      `Проект: ${input.projectName}`,
      `Назначение: ${input.purpose}`,
      `Слоёв зависимостей: ${input.layerCount}.`,
      '',
    ];

    parts.push('ГРУППЫ, РАЗОБРАННЫЕ КОМАНДОЙ:');
    for (const root of input.roots) {
      parts.push('', `### ${root.groupName}`);
      parts.push(root.summary);
      parts.push(`Охват: ${root.coveredPaths.slice(0, 20).join(', ')}`);
    }

    if (input.foundations.length > 0) {
      parts.push('', 'ПЕРВИЧНОЕ (по разбору зависимостей — то, что определяет остальное):');
      for (const foundation of input.foundations) {
        parts.push(
          `- ${foundation.relPaths.join(', ')} [${foundation.kind}, ` +
            `первичность ${foundation.primacy.toFixed(2)}] — ${foundation.purpose}`,
        );
      }
    }

    if (input.cycles.length > 0) {
      parts.push(
        '',
        'ВЗАИМОЗАВИСИМЫЕ ГРУППЫ ФАЙЛОВ (объяснимы только вместе, разносить по разделам нельзя):',
      );
      for (const cycle of input.cycles) parts.push(`- ${cycle.join(' ⇄ ')}`);
    }

    if (input.unknowns.length > 0) {
      parts.push('', 'ОСТАЛОСЬ НЕИЗВЕСТНЫМ (последний раздел документа):');
      for (const unknown of input.unknowns.slice(0, 15)) parts.push(`- ${unknown}`);
    }

    return parts.join('\n');
  },
};
