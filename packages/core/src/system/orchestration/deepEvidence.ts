import { estimateContextTokens, type DeepNodePlan, type TokenBudget } from '@cognidoc/contracts';
import type { DeepLink } from '@cognidoc/contracts/deep-node';
import { inputTokensForAdaptation } from '../../llm/contextWindow';
import type { DeepPath, DeepPaths } from '../nodeGraph/deepPaths';
import type { DeepSource } from '../nodeGraph/deepSources';
import type { DeepBatch } from './deepMaterial';

export const topics = {
  dependencies: [
    'Транзитивный контекст',
    'Проследи прямые и дальние зависимости. Объясни роль хотя бы одного промежуточного звена, точку обрыва и разницу между вызовом и использованием типа. Покажи, какие ограничения нижнего уровня видны снаружи.',
  ],
  consumers: [
    'Обратный контекст',
    'Рассмотри каждую независимую ветвь от точек входа до центра. Что ожидают на каждом уровне? Как меняется сценарий в разных режимах? Отделяй тесты от рабочего кода.',
  ],
  data: [
    'Потоки данных через границы',
    'Кто создаёт аргументы и как их передаёт? Где заполняются поля результата и какие следующие операции их читают? Покажи путь конкретных значений и мутаций.',
  ],
  obligations: [
    'Контрактные обязательства',
    'Выведи инвариант из фактического использования результата вызывающим кодом. Назови необходимое условие, действие потребителя и последствия нарушения. Отметь явно допустимые пропуски. Проверь идентичность ключей, типы и единицы счётчиков.',
  ],
  failure: [
    'Сценарии отказа в масштабе системы',
    'Проследи, где возникает сбой и какая ветка срабатывает дальше. Сравни восстановление, проброс ошибки, отмену и частичный результат. Кто выше заметит сбой и по какому признаку? Если обработка внешняя, укажи место передачи управления.',
  ],
} as const;
export type Topic = keyof typeof topics;
export type Observation = { batch: DeepBatch; note: string };
export type Anchor = { id: string; name: string; file: string; line: number };
type Row = { anchor: Anchor; key: string; code: string };
export type Packet = {
  text: string;
  anchors: Map<string, Anchor>;
  peers: Set<string>;
  branches: { peer: string; far: string[] }[];
  root: string;
};
const failure =
  /\b(?:catch|finally|throw|reject\w*|failed\w*|warn|signal|failure\w*|ok)\b|abort|cancel|fallback|retry|error|^\s*(?:\{\}|\[\])[,;]?\s*$/i;
const transfer =
  /\b(?:return|yield|await|const|for|if|throw|continue|set|get|push|map|reduce|filter)\b|[.]\w+\s*(?:\+=|=|:)/;
function rows(source: DeepSource, index: number) {
  const lines: Row[] = [];
  for (const text of source.code.split(/\r?\n/)) {
    const match = /^\s*(\d+)\|\s*(.*)$/.exec(text);
    if (!match || !/[\p{L}\d]|\{\}|\[\]/u.test(match[2]!) || /^(?:\/\/|\/\*|\*)/.test(match[2]!))
      continue;
    const line = Number(match[1]);
    lines.push({
      anchor: { id: source.node.id, name: source.node.name, file: source.node.relPath, line },
      key: '[N' + index + ':' + line + ']',
      code: match[2]!.slice(0, 450),
    });
  }
  return lines;
}

/** Сначала разные ветви первого уровня, затем подробности тех же ветвей. */
function diverse(paths: DeepPath[], reverse = false) {
  const seen = new Set<string>(),
    first: DeepPath[] = [],
    rest: DeepPath[] = [];
  for (const path of paths) {
    const branch = path.ids[reverse ? path.ids.length - 2 : 1]!;
    if (seen.has(branch)) rest.push(path);
    else {
      first.push(path);
      seen.add(branch);
    }
  }
  return [...first, ...rest];
}

/** Пути берутся целыми. Системная глава не должна превращать общий фрагмент
 * двух разных цепочек в выдуманный сквозной переход. */
export function keyPaths(paths: DeepPath[], maxChars: number, reverse = false): DeepPath[] {
  const ordered = diverse(paths, reverse);
  const longest = paths.find((p) => p.verified && p.ids.length > 2);
  const result: DeepPath[] = [];
  for (const p of [...new Set([...(longest ? [longest] : []), ...ordered])]) {
    if (p.text.length + 1 > maxChars) continue;
    result.push(p);
    maxChars -= p.text.length + 1;
    if (maxChars <= 0) break;
  }
  return result;
}
function compact(lines: string[], limit: number) {
  const result: string[] = [];
  for (const line of lines) {
    if (line.length + 1 <= limit) {
      result.push(line);
      limit -= line.length + 1;
    }
  }
  return result.join('\n');
}
function sourceNotes(records: Observation[], ids: Set<string>, topic: Topic, limit: number) {
  const relevant = {
    dependencies: /→|вызов|вызыва|завис|провайдер|делегир/i,
    consumers: /потребител|ожида|использу|сценари|тест/i,
    data: /получа|созда|переда|запис|чита|возвращ|данны/i,
    obligations: /услови|требу|гарант|необходим|долж|обяз|отсутств|ключ/i,
    failure: /отказ|ошиб|отмен|прер|исключен|пропуск|повтор|резерв|запасн/i,
  }[topic];
  const weight = (line: string) =>
    Number(relevant.test(line) || (topic === 'failure' && failure.test(line))) * 2 +
    Number(/\[N\d+:\d+\]/.test(line));
  const ranked = records
    .map(({ batch, note }) => {
      const lines = note
        .split('\n')
        .filter((s) => s.trim())
        .sort((a, b) => weight(b) - weight(a));
      const score = batch.ids.filter((id) => ids.has(id)).length + weight(lines[0] ?? '');
      return { lines, score };
    })
    .sort((a, b) => b.score - a.score);
  // Берём адресные наблюдения всех групп, сохраняя целые тезисы.
  const groups = ranked.map((r) => r.lines);
  return compact(
    Array.from({ length: 25 }, (_, i) =>
      groups.map((g) => g[i]).filter((s): s is string => !!s),
    ).flat(),
    limit,
  );
}

/** Сохраняем направление, вид и происхождение связей и для ветвей, которые
 * не попали в развёрнутые примеры. При нехватке места приоритет у исходников. */
function adjacency(sources: DeepSource[], links: DeepLink[], indices: Map<string, number>) {
  const edges = new Map<string, string[]>();
  for (const link of links) {
    const list = edges.get(link.from) ?? [];
    list.push(link.kind + ' N' + indices.get(link.to) + (link.line ? '@' + link.line : '?'));
    edges.set(link.from, list);
  }
  return sources.map(({ node }, i) => {
    const outgoing = edges.get(node.id);
    return (
      'N' +
      i +
      ' ' +
      node.name +
      (node.test ? ' (тест)' : '') +
      (outgoing ? ' → ' + outgoing.join(', ') : '')
    );
  });
}

export function evidenceFor(
  sources: DeepSource[],
  links: DeepLink[],
  plan: DeepNodePlan,
  paths: DeepPaths,
  notes: Observation[],
  window: number,
  budget?: TokenBudget,
  model?: string,
): (topic: Topic) => Packet {
  const root = sources[0]!.node.id;
  const items = new Map([plan.root, ...plan.nodes].map((n) => [n.id, n]));
  const all = sources.map(rows);
  const indices = new Map(sources.map((s, i) => [s.node.id, i]));
  const graph = adjacency(sources, links, indices);
  const peers = (list: DeepPath[], reverse: boolean) =>
    new Set(list.map((p) => p.ids[reverse ? p.ids.length - 2 : 1]!));
  const consumers = peers(paths.consumers, true),
    dependencies = peers(paths.dependencies, false);
  const context = sources
    .filter((s) => items.get(s.node.id)?.role === 'context')
    .map((s) => s.node.id);
  const inputTokens = inputTokensForAdaptation({ contextTokens: window, budget }, { model });
  const block = Math.min(29500, Math.max(3000, Math.floor((inputTokens - 5100) * 1.65)));
  return (topic) => {
    const reverse = topic === 'obligations' || topic === 'consumers';
    const direct = reverse
      ? consumers
      : topic === 'dependencies'
        ? dependencies
        : new Set([...consumers, ...dependencies]);
    const dep = keyPaths(paths.dependencies, reverse ? 1300 : 3600);
    const up = keyPaths(paths.consumers, topic === 'dependencies' ? 1350 : 4200, true);
    const show = topic === 'dependencies' ? dep : topic === 'consumers' ? up : [...up, ...dep];
    // Прямое и дальнее звено должны относиться к одной ветви. При наличии
    // подтверждённой цепочки путь только по снимку её не заменяет.
    const long = (topic === 'consumers' || topic === 'dependencies' ? paths[topic] : []).filter(
      (p) => p.ids.length > 2,
    );
    const verified = long.filter((p) => p.verified);
    const branches = (verified.length ? verified : long).map((p) => ({
      peer: p.ids[reverse ? p.ids.length - 2 : 1]!,
      far: reverse ? p.ids.slice(0, -2).reverse() : p.ids.slice(2),
    }));
    const distant = new Set(branches.flatMap((b) => b.far));
    const focus = new Set([root, ...direct, ...context, ...show.flatMap((p) => p.ids)]);
    const distantExample = [...distant].find((id) => all[indices.get(id)!]?.length);
    if (distantExample) focus.add(distantExample);
    const routes = compact(
      show.map((p) => p.text),
      Math.floor(block * 0.28),
    );
    const observations = sourceNotes(notes, focus, topic, Math.floor(block * 0.15));
    const boundary = compact(paths.boundaries, 1300);
    const frames = [
      'Пути по выбранным объявлениям',
      routes,
      boundary,
      compact(paths.coverage, 1000),
      'Наблюдения по группам для перепроверки',
      observations,
    ].join('\n');
    let left = block - frames.length;
    const anchors = new Map<string, Anchor>();
    const selected = new Map<number, Row[]>();
    function take(row: Row) {
      if (anchors.has(row.key)) return;
      const idx = indices.get(row.anchor.id)!;
      const pack = selected.get(idx) ?? [];
      const size =
        (pack.length ? 0 : sources[idx]!.title.length + 15) + row.key.length + row.code.length + 3;
      if (size > left) return;
      left -= size;
      pack.push(row);
      selected.set(idx, pack);
      anchors.set(row.key, row.anchor);
    }
    // Приоритет у места передачи результата и ветвей сбоя. Первая и последняя
    // группы файла получают такой же доступ к свидетельствам, как первая порция.
    const priorities = new Map<Row, number>();
    const cited = new Set(observations.match(/\[N\d+:\d+\]/g) ?? []);
    const withFailures = topic === 'failure';
    const candidates: Row[] = [];
    for (const [i, lines] of all.entries()) {
      const node = sources[i]!.node;
      const id = node.id;
      const center = id === root;
      const caller = consumers.has(id);
      const near = direct.has(id);
      const adjacent = context.includes(id);
      const relation = focus.has(id);
      const base = center ? 21 : caller ? 17 : adjacent ? 18 : near ? 14 : relation ? 10 : 0;
      const main = sources[0]!.node.name;
      const points = lines
        .map((row, k) => (row.code.includes(main) && !center ? k : -1))
        .filter((k) => k >= 0);
      const matches = lines.map((line) => failure.test(line.code));
      const hops = lines.map((row) => routes.includes(node.relPath + ':' + row.anchor.line + ')'));
      for (const [k, row] of lines.entries()) {
        const site = points.some((pos) => Math.abs(pos - k) < (caller ? 24 : 3));
        const fault = matches[k] || matches[k + 1] || matches[k - 1];
        const besideHop = distant.has(id) && (hops[k - 1] || hops[k + 1]);
        const importance =
          base +
          (site ? 18 : 0) +
          (hops[k] ? 16 : besideHop ? 12 : 0) +
          (cited.has(row.key) ? 19 : 0) +
          (fault ? (withFailures ? 18 : 3) : 0) +
          (transfer.test(row.code) ? 5 : 0) +
          (k === lines.length - 1 && /\b(?:return|yield|throw)\b/.test(row.code) ? 5 : 0) +
          (center && (topic === 'data' || topic === 'obligations') && /[+-]=|\?\?/.test(row.code)
            ? 9
            : 0) +
          (withFailures && center && /\?\?/.test(row.code) ? 15 : 0) +
          (k === 0 ? 4 : 0) +
          (adjacent && reverse ? 5 : 0) +
          (distant.has(id) ? 3 : 0) -
          (node.test ? 5 : 0);
        priorities.set(row, importance);
        candidates.push(row);
      }
    }
    candidates.sort((a, b) => priorities.get(b)! - priorities.get(a)!);
    const groups = new Set<string>();
    if (distantExample && (topic === 'dependencies' || topic === 'consumers')) {
      const row = candidates.find((r) => r.anchor.id === distantExample);
      if (row) take(row);
    }
    for (const row of candidates) {
      if (groups.has(row.anchor.id) || !focus.has(row.anchor.id)) continue;
      groups.add(row.anchor.id);
      take(row);
      if (groups.size >= 20) break;
    }
    for (const row of candidates) {
      if (left < 14) break;
      take(row);
    }
    const excerpts = [...selected]
      .sort(([a], [b]) => a - b)
      .map(([i, chosen]) => {
        return (
          'N' +
          i +
          ' · ' +
          sources[i]!.title +
          '\n' +
          chosen
            .sort((a, b) => a.anchor.line - b.anchor.line)
            .map((r) => r.key + ' ' + r.code)
            .join('\n')
        );
      });
    const evidence =
      frames +
      '\n\nПроверяемые строки исходников (между ними возможны пропуски)\n' +
      excerpts.join('\n');
    const available = inputTokens - 6000 - estimateContextTokens(evidence);
    const ordered = sources
      .map((s, i) => ({ index: i, focus: focus.has(s.node.id) }))
      .sort((a, b) => Number(b.focus) - Number(a.focus))
      .map((s) => graph[s.index]!);
    let size = Math.min(14000, available * 3);
    let map = compact(ordered, size);
    while (map && estimateContextTokens(map) > available) {
      size = Math.floor(size * 0.8);
      map = compact(ordered, size);
    }
    return {
      text: map
        ? [
            'Карта связей (возможны пропуски). @ — строка обращения, ? — только по снимку.',
            map,
            evidence,
          ].join('\n')
        : evidence,
      anchors,
      peers: direct,
      branches,
      root,
    };
  };
}
