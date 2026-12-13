import { extractJson } from '../json';
import { researchDecisionSchema, type ResearchDecision } from '../schemas/research';

type ParsedDecision = { data: ResearchDecision; error?: never } | { error: string; data?: never };

/** Диагностика содержит только названия полей и тип ошибки, без содержимого исходников. */
export function parseDecision(raw: string): ParsedDecision {
  let value: unknown;
  try {
    value = extractJson(raw);
  } catch {
    return { error: 'JSON: ответ должен содержать один корректный объект JSON' };
  }
  const parsed = researchDecisionSchema.safeParse(value);
  if (parsed.success) {
    if (!Object.keys(parsed.data).some((key) => Object.hasOwn(value as object, key)))
      return { error: 'JSON: отсутствуют поля шага исследования (questions/read/analyse/enough)' };
    return { data: parsed.data };
  }
  const errors = parsed.error.issues.slice(0, 6).map((issue) => {
    // Ключи contexts/reanalyse задаёт модель; не выводим их как доверенный текст.
    const field = String(issue.path[0] ?? 'JSON');
    const location = typeof issue.path[1] === 'number' ? `${field}[${issue.path[1]}]` : field;
    return `${location}: ${issue.message}`;
  });
  return { error: errors.join('; ').slice(0, 900) };
}
