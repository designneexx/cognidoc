import { checkSection, questions, synthesize, teach, writeSection } from '../../authors/deepNode';
import { AuthorFormatError, consult, consultProse, type AuthorContext } from '../../authors/types';
import type { DeepPath, DeepPaths } from '../nodeGraph/deepPaths';
import { keyPaths, topics, type Packet, type Topic, type Anchor } from './deepEvidence';
import { shorten } from './deepMaterial';

type Claim = { text: string; refs: Anchor[]; raw: string };
export type Section = { topic: Topic; markdown: string; failed: boolean };
export type Advance = (stage: string, note: string, retry?: boolean) => void;

function claims(text: string, packet: Packet, used: Set<string>): Claim[] {
  const found = new Map<string, Claim>();
  for (const raw of text.split('\n')) {
    const tokens = raw.match(/\[N\d+:\d+\]/gi) ?? [];
    if (!tokens.length) continue;
    const refs = [...new Set(tokens.map((t) => t.toUpperCase()))].map((t) => packet.anchors.get(t));
    if (refs.some((r) => !r)) continue;
    const content = raw
      .replace(/\[N\d+:\d+\]/gi, '')
      .replace(/^\s*(?:[-*•]|\d+[.)])?\s*/, '')
      .trim();
    if (!/\p{L}/u.test(content) || /^#|\[N\d|\]\(|\w+\.\w+:\d+/i.test(content)) continue;
    if (!used.has(content)) found.set(content, { text: content, refs: refs as Anchor[], raw });
  }
  return [...found.values()].slice(0, 18);
}

function missing(items: Claim[], packet: Packet, topic: Topic) {
  if (!items.length)
    return 'Нет новых проверяемых тезисов. Не повторяй выводы других глав. Заверши каждую строку маркерами из приведённого кода.';
  const ids = new Set(items.flatMap((item) => item.refs.map((a) => a.id)));
  if (
    topic === 'obligations' &&
    !items.some(
      (item) =>
        item.refs.some((a) => packet.peers.has(a.id)) &&
        item.refs.some((a) => a.id === packet.root),
    )
  )
    return 'Обязательство должно опираться сразу на две стороны. В одном тезисе укажи строку N0 и строку прямого потребителя.';
  if (
    packet.branches.length &&
    !packet.branches.some(({ peer, far }) => ids.has(peer) && far.some((id) => ids.has(id)))
  )
    return 'Приведи строки прямого и дальнего звеньев из одной цепочки.';
  if (packet.peers.size && ![...ids].some((id) => packet.peers.has(id)))
    return 'Покажи действие соседнего узла и сошлись на его строки.';
  if (packet.peers.size && ids.size < 2)
    return 'Свяжи выводы минимум с двумя разными объявлениями и укажи их маркеры.';
  return '';
}

function showClaims(items: Claim[]) {
  return items
    .map(
      (item) =>
        '- ' +
        item.text +
        ' ' +
        item.refs.map((a) => '(' + a.name + ', ' + a.file + ':' + a.line + ')').join(' '),
    )
    .join('\n');
}

function routes(list: DeepPath[], reverse = false) {
  return keyPaths(list, reverse ? 5600 : 4200, reverse)
    .map((p) => '- ' + p.text)
    .join('\n');
}

export async function teachingPlan(
  author: AuthorContext,
  address: string,
  paths: DeepPaths,
  advance: Advance,
): Promise<string> {
  const map = [
    address,
    routes(paths.consumers, true),
    routes(paths.dependencies),
    ...paths.coverage,
  ].join('\n');
  advance('epistemologist', 'Определяю, какие последствия изменения контракта нужно проверить.');
  const points = await consultProse(author, questions, map);
  advance('methodologist', 'Выстраиваю план по ветвям вызова, данным и отказам.');
  const plan = await consultProse(
    author,
    teach,
    [map, shorten(points, 1800), ...Object.values(topics).map((t) => t[0])].join('\n'),
  );
  return [address, shorten(points, 1300), shorten(plan, 1500)].join('\n');
}

export function applicable(paths: DeepPaths): Topic[] {
  return (Object.keys(topics) as Topic[]).filter((t) => {
    if (t === 'dependencies') return paths.dependencies.length > 0;
    if (t === 'consumers' || t === 'obligations') return paths.consumers.length > 0;
    return true;
  });
}

export async function writeChapter(
  author: AuthorContext,
  topic: Topic,
  packet: Packet,
  plan: string,
  used: Set<string>,
  advance: Advance,
): Promise<Section> {
  const [title, question] = topics[topic];
  const tags = new Map<string, string>();
  for (const [key, target] of packet.anchors) tags.set(target.id, key.split(':')[0]!.slice(1));
  const examples = new Set<string>();
  for (const { peer, far } of packet.branches) {
    const a = tags.get(peer),
      b = far.map((id) => tags.get(id)).find(Boolean);
    if (a && b) examples.add(a + ' и ' + b);
    if (examples.size >= 4) break;
  }
  const request = [
    plan,
    packet.text,
    'Глава «' + title + '». ' + question,
    'Для ссылок копируй только метки прямо перед строками исходника. Центр N0.',
    packet.peers.size
      ? 'Обязательно сошлись на одну из соседних деклараций — ' +
        [...packet.peers]
          .map((id) => tags.get(id))
          .filter(Boolean)
          .join(', ') +
        '. Всего нужны адреса как минимум двух разных узлов.'
      : '',
    examples.size
      ? 'Объясни роль прямого и дальнего звеньев одной ветви. Приведи адреса обоих. Примеры пар — ' +
        [...examples].join(', ') +
        '.'
      : '',
    topic === 'obligations'
      ? 'Хотя бы в одном тезисе обязательны две ссылки вместе — на N0 и на прямого потребителя.'
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  advance('synthesist', 'Восстанавливаю связи для главы «' + title + '».');
  const analysis = await consultProse(author, synthesize, request);
  let problem = '';
  let best: Claim[] = [];
  let checked = false;
  function finish(items: Claim[], failed: boolean) {
    for (const item of items) used.add(item.text);
    return { topic, markdown: showClaims(items), failed };
  }
  const max = Math.max(1, author.config.maxRetries);
  for (let attempt = 1; attempt <= max; attempt++) {
    const revision = attempt > 1 ? ' Исправление ' + attempt + ' из ' + max + '.' : '';
    advance('writer', 'Пишу главу «' + title + '».' + revision, attempt > 1);
    const draft = await consultProse(
      author,
      writeSection,
      [
        request,
        'Предварительный разбор',
        shorten(analysis, 2700),
        revision ? revision + ' ' + problem : '',
      ].join('\n'),
    );
    const candidates = claims(draft, packet, used);
    problem = missing(candidates, packet, topic);
    if (problem && attempt < max) continue;
    advance('critic', 'Проверяю выводы и адреса главы «' + title + '».' + revision, checked);
    checked = true;
    if (!candidates.length) break;
    const verdict = await consult(
      author,
      checkSection,
      [
        request,
        'Тезисы для проверки',
        ...candidates.map((item, i) => i + 1 + '. ' + item.raw),
      ].join('\n'),
    ).catch((error: unknown) => {
      if (error instanceof AuthorFormatError) return undefined;
      throw error;
    });
    if (!verdict) break;
    const accepted = candidates.filter((_, i) => verdict.approved.includes(i + 1));
    problem = missing(accepted, packet, topic);
    if (!problem) return finish(accepted, false);
    if (accepted.length > best.length) best = accepted;
    problem += ' ' + shorten(verdict.feedback, 400);
  }
  return finish(best, true);
}

export function assembleSystemArticle(
  address: string,
  paths: DeepPaths,
  limits: string[],
  sections: Section[],
  stopped = false,
): string {
  const paragraphs = [address];
  for (const topic of Object.keys(topics) as Topic[]) {
    const section = sections.find((s) => s.topic === topic);
    if (!section && stopped) continue;
    paragraphs.push('## ' + topics[topic][0]);
    if (section?.markdown) paragraphs.push(section.markdown);
    if (section?.failed)
      paragraphs.push('> Недостаточно проверенных межузловых выводов для этой главы.');
    else if (!section)
      paragraphs.push(
        topic === 'dependencies'
          ? 'В выборе нет пути к зависимости.'
          : 'В выборе нет пути от потребителя. Его ожидания установить нельзя.',
      );
    if (topic === 'dependencies' || topic === 'consumers') {
      const listing = routes(paths[topic], topic === 'consumers');
      if (listing) paragraphs.push('### Основные пути\n\n' + listing);
    }
  }
  const facts = [...paths.coverage, ...new Set(limits)];
  for (const [title, list] of [
    ['Цепочки зависимостей', paths.dependencies],
    ['Обратные пути', paths.consumers],
  ] as const) {
    const depth = list.reduce((max, p) => Math.max(max, p.ids.length - 1), 0);
    const reverse = list === paths.consumers;
    const visible =
      !stopped || sections.some((s) => s.topic === (reverse ? 'consumers' : 'dependencies'));
    const displayed = visible ? keyPaths(list, reverse ? 5600 : 4200, reverse) : [];
    facts.push(
      title +
        ' · отобрано ' +
        list.length +
        ', в примерах — ' +
        displayed.length +
        ', максимальная длина в переходах — ' +
        depth +
        '.' +
        (depth < 2 ? ' Путь длиннее одного перехода в выборе не подтверждён.' : ''),
    );
  }
  if (sections.some((s) => s.failed))
    facts.push('Часть глав не прошла проверку глубины. Документ не сохранён как завершённый.');
  paragraphs.push(
    '## Карта покрытия и уверенности',
    'Адреса в тезисах ведут к строкам исходников. Последствия изменения контракта выведены из кода, без запуска изменённой версии. В цепочках отдельно отмечены переходы, известные только по снимку.',
    facts.map((f) => '- ' + f).join('\n'),
  );
  if (paths.boundaries.length)
    paragraphs.push('### Границы цепочек', paths.boundaries.map((b) => '- ' + b).join('\n'));
  return paragraphs.filter(Boolean).join('\n\n');
}
