import type { CorpusPage } from '../corpus/types';
import type { PipelineEdge, PipelineNode } from './events';

/**
 * Граф пайплайна: части системы в порядке работы.
 *
 * Вопрос «что происходит, когда я нажимаю кнопку» — про порядок, и ответить
 * на него текстом значит заставить читателя держать последовательность
 * в голове. Граф показывает её сразу: снизу — то, что ни от чего не зависит,
 * выше — то, что на него опирается, наверху — точка входа.
 *
 * Строится кодом, а не моделью. Порядок вызовов — факт из документации, и
 * спрашивать о нём модель значит получать правдоподобный, но произвольный
 * список: ровно так в прежних прогонах появлялись несуществующие файлы.
 *
 * На граф попадают только исполняемые сущности. Типы, константы и интерфейсы
 * описывают форму данных, а не шаг работы: «сначала объявлен тип, потом
 * вызвана функция» — не пайплайн, а оглавление файла.
 */

/** Что считается шагом работы. Остальное на граф не идёт. */
const EXECUTABLE_KINDS = new Set(['функция', 'метод', 'класс', 'компонент']);

/** Сколько узлов показывать: больше — уже не пайплайн, а карта проекта. */
const MAX_NODES = 40;

export type PipelineInput = {
  /** Отобранные для ответа страницы: их сущности и есть кандидаты в шаги. */
  pages: CorpusPage[];
  /** Все страницы корпуса: по ним ищутся связи между отобранными частями. */
  allPages: CorpusPage[];
};

export type Pipeline = { nodes: PipelineNode[]; edges: PipelineEdge[] };

/** Ключ сущности: имя без пути неоднозначно. */
function keyOf(relPath: string, name: string): string {
  return `${relPath}::${name}`;
}

function nodeId(relPath: string, name: string): string {
  return `step:${keyOf(relPath, name)}`;
}

/**
 * Слои: 0 — самые самодостаточные, дальше по возрастанию.
 *
 * Считается как «самый длинный путь от листа»: узел без зависимостей внутри
 * набора получает 0, узел, опирающийся на слой 0, — 1, и так далее. Итеративно,
 * с ограничением: в графе бывают циклы, и рекурсия по ним не сходится.
 */
function assignLayers(ids: string[], deps: Map<string, Set<string>>): Map<string, number> {
  const layers = new Map<string, number>(ids.map((id) => [id, 0]));
  const limit = ids.length + 1;

  for (let round = 0; round < limit; round++) {
    let changed = false;

    for (const id of ids) {
      for (const dependency of deps.get(id) ?? []) {
        if (!layers.has(dependency)) continue;

        const candidate = (layers.get(dependency) ?? 0) + 1;
        if (candidate > (layers.get(id) ?? 0)) {
          layers.set(id, candidate);
          changed = true;
        }
      }
    }

    if (!changed) break;
  }

  return layers;
}

/**
 * Граф пайплайна из отобранного материала.
 *
 * Связи берутся только между своими: сущность, которая не попала в набор,
 * на графе не появится, иначе он расползётся на весь проект.
 */
export function buildPipeline(input: PipelineInput): Pipeline {
  const byPath = new Map(input.allPages.map((page) => [page.path, page]));

  /** Шаги: исполняемые сущности отобранных страниц. */
  const steps = new Map<string, PipelineNode>();

  for (const page of input.pages) {
    for (const node of nodeOf(page)) {
      if (!EXECUTABLE_KINDS.has(node.kind)) continue;
      if (steps.size >= MAX_NODES) break;

      steps.set(nodeId(page.path, node.name), {
        id: nodeId(page.path, node.name),
        /**
         * Подпись — имя в коде, а не смысловое описание.
         *
         * `label` из документации — это фраза вида «сообщает, что сервис
         * временно недоступен»: по ней шаг в файле не найти, и на графе она
         * занимает всю ширину узла. Имя внизу, смысл — второй строкой.
         */
        label: node.name,
        title: node.label ?? node.name,
        kind: node.kind,
        relPath: page.path,
        fromLine: node.fromLine,
        toLine: node.toLine,
        description: node.description,
        layer: 0,
      });
    }
  }

  if (steps.size < 2) return { nodes: [], edges: [] };

  /**
   * Зависимости между шагами.
   *
   * Читаются со страницы файла: в списке сущностей категории связей нет,
   * они лежат в разобранном коде. Путь сущности ищется по всем страницам,
   * потому что зависеть шаг может от части, не попавшей в отбор.
   */
  const deps = new Map<string, Set<string>>();
  const edges: PipelineEdge[] = [];
  const seen = new Set<string>();

  for (const [id, step] of steps) {
    const page = byPath.get(step.relPath);
    const node = page ? findNode(page, step.label) : undefined;

    for (const relation of node?.dependencies ?? []) {
      const target = nodeId(relation.relPath, relation.name);
      if (!steps.has(target) || target === id) continue;

      const edgeKey = `${id}->${target}`;
      if (seen.has(edgeKey)) continue;
      seen.add(edgeKey);

      edges.push({ id: edgeKey, source: id, target });
      deps.set(id, new Set([...(deps.get(id) ?? []), target]));
    }
  }

  const layers = assignLayers([...steps.keys()], deps);

  /**
   * Слой считается по зависимостям, и на экране он тоже ведёт снизу вверх:
   * самодостаточные внизу. Раскладка разворачивает это сама — здесь только
   * число, без привязки к направлению.
   */
  return {
    nodes: [...steps.values()].map((node) => ({ ...node, layer: layers.get(node.id) ?? 0 })),
    edges,
  };
}

/** Сущности страницы: у возможности их нет, она отвечает за назначение. */
function nodeOf(page: CorpusPage): {
  name: string;
  kind: string;
  label?: string;
  description: string;
  fromLine: number;
  toLine: number;
}[] {
  return page.nodes.map((node) => ({
    name: node.name,
    kind: node.kind,
    label: node.label,
    description: node.description,
    fromLine: node.fromLine,
    toLine: node.toLine,
  }));
}

/** Сущность по имени в коде: связи ссылаются на имя, а не на подпись. */
function findNode(page: CorpusPage, name: string) {
  return page.nodes.find((node) => node.name === name);
}

/**
 * Нужен ли граф на этот вопрос.
 *
 * Решается по формулировке, а не моделью: «пайплайн», «что происходит»,
 * «как это работает» — вопросы про порядок. Для «где хранится ключ»
 * граф был бы шумом. Проверка дешёвая и предсказуемая.
 */
const PIPELINE_MARKERS = [
  'пайплайн',
  'pipeline',
  'что происходит',
  'что будет когда',
  'цепочк',
  'последовательност',
  'шаг за шагом',
  'как проходит',
  'путь запроса',
  'поток',
  // Вопросы про исполнение: «что будет при нажатии», «что выполняется».
  'что будет при',
  'что выполн',
  'что вызывается',
  'по порядку',
  'нажати',
  'клик',
];

export function wantsPipeline(question: string, expects: string | undefined): boolean {
  const lower = question.toLowerCase();
  if (PIPELINE_MARKERS.some((marker) => lower.includes(marker))) return true;

  return expects === 'howto';
}

/**
 * Нужно ли дерево вызовов.
 *
 * Отдельно от `wantsPipeline`, потому что это другой вопрос. Граф пайплайна
 * отвечает «из чего состоит система» и строится по документации; дерево —
 * «что выполняется по порядку» и строится по исходникам. Совпадение списков
 * маркеров случайно: «что будет при нажатии на кнопку» даёт дерево, но не
 * даёт граф зависимостей, а «из каких частей состоит разбор» — наоборот.
 *
 * Спрашивают про исполнение словами «при нажатии», «что выполняется»,
 * «что вызывается», «по порядку». Проверка дешёвая и предсказуемая:
 * вопрос «где хранится ключ» дерева не получит.
 */
const CALL_FLOW_MARKERS = [
  'при нажат',
  'нажати',
  'нажима',
  'клик',
  'onclick',
  'onsubmit',
  'при отправ',
  'отправк',
  'что выполн',
  'что вызыва',
  'что происходит после',
  'по порядку',
  'порядок вызов',
  'какой код',
  'цепочк вызов',
  'трасс',
  'путь запрос',
  'от кнопки',
  'попадает в',
];

export function wantsCallFlow(question: string, expects: string | undefined): boolean {
  const lower = question.toLowerCase();
  if (CALL_FLOW_MARKERS.some((marker) => lower.includes(marker))) return true;

  return expects === 'howto';
}
