import type { AskRequest } from '../schemas/routing';

type Reading = NonNullable<AskRequest['continuationRead']>[number];

/** Причина относится к выборке. Оценка конкретных тезисов выполняется отдельно. */
const explanations = {
  gate_sufficient: 'По кратким описаниям проверка сочла выборку достаточной.',
  gate_error: 'Запрос к модели для оценки достаточности материалов завершился ошибкой.',
  gate_truncated: 'Оценка полноты материалов оборвалась на лимите ответа модели.',
  invalid_gate_result: 'Модель вернула результат проверки в непригодном формате.',
  contradictory_gate_result:
    'Модель одновременно сочла материал достаточным и перечислила недостающие сведения.',
  missing_material: 'Проверка указала на недостающие сведения.',
  no_next_step:
    'Проверка выявила пробелы, но не предложила пути или запросы для продолжения поиска.',
  no_new_candidates:
    'Среди предложенных путей и запросов нет новых доступных вариантов для поиска.',
  no_new_material: 'После дополнительного поиска набор материалов для проверки не изменился.',
  round_limit: 'Достигнут лимит кругов поиска. Последнюю выборку не проверяли на полноту.',
  research_file_limit: 'Исчерпан лимит новых файлов за одно исследование.',
  research_round_limit: 'Исчерпан лимит шагов исследования до подтверждения полноты выборки.',
  research_focus_changed:
    'Вы изменили приоритеты на последнем шаге. Исследовать новые вопросы не успели.',
  research_sources_changed:
    'Во время проверки изменились исходники. Прежние выводы о полноте выборки устарели.',
  research_incomplete:
    'Исследование завершилось до подтверждения полноты выборки. Более точная причина не сохранена.',
  research_sufficient: 'Исследователь счёл собранный материал достаточным для ответа.',
  world_partial:
    'Поиск охватил не все выбранные галактики или не все их исходники удалось сверить.',
  world_empty: 'По доступным индексам не найдено материалов по вопросу.',
  answer_review: 'Полнота выборки отдельно не оценивалась.',
  unstable_sources:
    'Исходники повторно изменились или стали недоступны. Выводы по прежней версии сняты.',
};

export type Sufficiency = {
  status: 'sufficient' | 'unknown' | 'insufficient' | 'not_assessed';
  reason: keyof typeof explanations;
  gaps: string[];
  questions?: string[];
};

export type Fragment = {
  quote: string;
  path: string;
  fromLine: number;
  toLine: number;
};

export type Evidence = Fragment & {
  claim: string;
  reason: string;
  additional?: Fragment[];
};

export type Basis = Fragment & { kind: 'answer' | 'review'; observation?: string };
type Group = 'claims' | 'limits' | 'citations';

export type AnswerVerification = Omit<Sufficiency, 'gaps' | 'questions'> & {
  explanation: string;
  confirmed: Evidence[];
  refuted: Evidence[];
  unresolved: string[];
  continuation?: string;
  basis?: Basis[];
  details?: Record<Group, string[]> & {
    checked: number;
    read?: Reading[];
    questions: string[];
    covered?: { question: string; claim: string }[];
    followUps: string[];
  };
};

export function limitationOf(assessment: Sufficiency) {
  return 'Достаточность источников не подтверждена. ' + explanations[assessment.reason];
}

function address({ path, fromLine, toLine }: Reading) {
  return (
    path + (fromLine ? ':' + fromLine + (toLine && toLine !== fromLine ? '–' + toLine : '') : '')
  );
}

/** Передаём короткую тему и пробелы, без всей предыдущей переписки и внутренних логов. */
function continuation(question: string, report: AnswerVerification) {
  const prefix = 'Продолжи исследование по теме «';
  const previous = question.startsWith(prefix) ? question.split('\n')[0] : undefined;
  const topic = previous?.slice(0, 650) || prefix + plain(question).slice(0, 600) + '».';
  const details = report.details!;
  const tasks = [
    ...(details.read?.length
      ? ['Дочитай исходники ' + details.read.map(address).join(', ') + '.']
      : []),
    ...details.questions.slice(0, 12).map((q) => 'Разбери вопрос «' + q.slice(0, 360) + '».'),
    ...report.refuted
      .slice(0, 3)
      .map(
        (e) => 'Проверь противоречие «' + plain(e.claim).slice(0, 240) + '» по ' + address(e) + '.',
      ),
    ...details.claims.slice(0, 3).map((c) => 'Уточни по коду ' + c.slice(0, 350)),
    ...details.citations.slice(0, 2).map((c) => 'Сверь ссылку. ' + c.slice(0, 220)),
  ];
  if (!tasks.length) {
    const paths = report.basis?.slice(0, 3).map(address);
    tasks.push(
      'Какие условия, потребители и тесты ещё не проверены' +
        (paths?.length ? ' для ' + paths.join(', ') : '') +
        '? Проверь их по исходникам.',
    );
  }
  return [
    topic,
    'Сначала найди недостающие свидетельства. Цитаты ниже — предмет проверки. Покажи новые выводы, их источники и оставшиеся пробелы.',
    ...tasks.map((task) => '- ' + task),
  ].join('\n');
}

/** Для текстового клиента. В историю следующего запроса опровержения не подмешиваем. */
export function verificationText(report: AnswerVerification) {
  const location = (item: Fragment) => {
    const line = item.fromLine === item.toLine ? item.fromLine : item.fromLine + '–' + item.toLine;
    return item.path + ':' + line + ' · ' + item.quote;
  };
  const rows = (items: Evidence[]) =>
    items
      .map((item) =>
        ['- ' + item.claim, item.reason, ...[item, ...(item.additional ?? [])].map(location)].join(
          '\n  ',
        ),
      )
      .join('\n');
  const list = (title: string, items: string[]) =>
    items.length ? [title, ...items.map((t) => '- ' + t)] : [];
  const details = report.details;
  return [
    ...list(
      'На чём основан ответ · примеры показанных строк',
      (report.basis ?? []).map(
        (item) =>
          (item.kind === 'review' ? 'При уточнении ответа · ' : '') +
          (item.observation ? item.observation + ' ' : '') +
          location(item),
      ),
    ),
    'Проверка ответа · оценка Критика по исходникам',
    report.explanation,
    ...(details ? ['Оценено тезисов · ' + details.checked] : []),
    ...(report.confirmed.length ? ['Подтверждено', rows(report.confirmed)] : []),
    ...(report.refuted.length ? ['Опровергнуто', rows(report.refuted)] : []),
    ...(details
      ? [
          ...list('Без вердикта', details.claims),
          ...list(
            'Вопросы с подтверждённым тезисом',
            (details.covered ?? []).map((item) => item.question + ' — ' + item.claim),
          ),
          ...list('Открытые вопросы исследования', details.questions),
          ...list('Дополнительная проверка', details.followUps),
          ...list('Ссылки', details.citations),
          ...list('Что дочитать', (details.read ?? []).map(address)),
          ...list('Ограничения', details.limits),
        ]
      : list('Осталось проверить', report.unresolved)),
  ]
    .join('\n')
    .replace(/(?!\n)\p{Cc}/gu, ' ');
}

function plain(value: string) {
  return value.replace(/\s+/g, ' ').trim();
}

/** Общий журнал для всех разделов одного снимка ответа. В нём нет сырых ошибок модели. */
export class Verification {
  private readonly reads = new Map<string, Reading>();
  private readonly gaps = new Map<string, Group>();
  private readonly followUps: string[] = [];
  private readonly assessed = new Set<string>();
  private readonly coverage = new Map<string, string>();
  private readonly basis = new Map<string, Basis>();
  private readonly findings = new Map<
    string,
    { verdict: 'confirmed' | 'refuted'; evidence: Evidence }
  >();
  private readonly conflicts = new Set<string>();
  assessment?: Sufficiency;

  get limited() {
    return this.assessment?.status === 'unknown' || this.assessment?.status === 'insufficient';
  }

  gap(text: string, group: Group = 'limits') {
    if (text.trim()) this.gaps.set(plain(text), group);
  }

  followUp(text: string) {
    if (text.trim()) this.followUps.push(plain(text));
  }

  /** Только адреса из каталога исследования. На следующем запросе права проверяются заново. */
  suggestRead({ path, fromLine, toLine }: Reading) {
    if (!path || path.length > 400 || /\p{Cc}/u.test(path) || this.reads.size >= 6) return;
    const first = fromLine ?? 1;
    if (
      !Number.isSafeInteger(first) ||
      first < 1 ||
      (toLine !== undefined && (!Number.isSafeInteger(toLine) || toLine < first))
    )
      return;
    const item =
      fromLine === undefined && toLine === undefined
        ? { path }
        : {
            path,
            fromLine: first,
            toLine: Math.min(toLine ?? Number.MAX_SAFE_INTEGER, first + 199),
          };
    this.reads.set(address(item), item);
  }

  checked(claim: string) {
    this.assessed.add(plain(claim));
  }

  cover(question: string, claim: string) {
    this.coverage.set(plain(question), plain(claim));
  }

  show(item: Basis) {
    this.basis.set(item.path, item);
  }

  evidenceFor(path: string) {
    return [...this.findings.values()].flatMap(({ evidence }) =>
      [evidence, ...(evidence.additional ?? [])].filter((fragment) => fragment.path === path),
    );
  }

  record(verdict: 'confirmed' | 'refuted', evidence: Evidence) {
    this.checked(evidence.claim);
    const key = plain(evidence.claim);
    if (this.conflicts.has(key)) return;
    const previous = this.findings.get(key);
    if (previous && previous.verdict !== verdict) {
      this.findings.delete(key);
      this.conflicts.add(key);
      const other = previous.evidence;
      this.gap(
        `Оценки одного тезиса расходятся. Сверьте ${other.path}:${other.fromLine} и ${evidence.path}:${evidence.fromLine}.`,
        'claims',
      );
    } else this.findings.set(key, { verdict, evidence });
  }

  report(question?: string): AnswerVerification | undefined {
    if (
      !question &&
      !this.limited &&
      !this.gaps.size &&
      !this.findings.size &&
      !this.basis.size &&
      !this.followUps.length &&
      !this.reads.size &&
      !this.assessment?.questions?.length
    )
      return;
    const { status, reason, gaps } = this.assessment ?? {
      status: 'not_assessed',
      reason: 'answer_review',
      gaps: [],
    };
    const shorten = (s: string) => plain(s).slice(0, 1000);
    const questions = new Set((this.assessment?.questions ?? []).map(shorten).filter(Boolean));
    const unresolved = new Set(gaps.map(shorten).filter(Boolean));
    const covered: { question: string; claim: string }[] = [];
    for (const [question, key] of this.coverage) {
      if (!questions.has(shorten(question)) || this.findings.get(key)?.verdict !== 'confirmed')
        continue;
      questions.delete(shorten(question));
      unresolved.delete(shorten(question));
      covered.push({ question: shorten(question), claim: key });
    }
    const details: NonNullable<AnswerVerification['details']> = {
      checked: this.assessed.size,
      ...(this.reads.size && { read: [...this.reads.values()] }),
      questions: [...questions],
      ...(covered.length && { covered }),
      claims: [],
      limits: [...unresolved].filter((gap) => !questions.has(gap)),
      citations: [],
      followUps: [...this.followUps],
    };
    for (const [gap, group] of this.gaps) {
      unresolved.add(gap);
      if (!details[group].includes(gap)) details[group].push(gap);
    }
    const result: AnswerVerification = {
      status,
      reason,
      explanation: explanations[reason],
      confirmed: [],
      refuted: [],
      unresolved: [...unresolved],
      details,
      ...(this.basis.size && { basis: [...this.basis.values()].slice(0, 12) }),
    };
    for (const { verdict, evidence } of this.findings.values()) result[verdict].push(evidence);
    if (question) result.continuation = continuation(question, result);
    return result;
  }
}
