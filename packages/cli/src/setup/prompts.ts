import * as p from '@clack/prompts';

export class Cancelled extends Error {}
function unwrap<T>(value: T | symbol): T {
  if (typeof value === 'symbol') throw new Cancelled();
  return value;
}
export async function choose<V extends string>(
  message: string,
  items: readonly (readonly [V, string, string?])[],
  initial?: V,
): Promise<V> {
  const options = items.map(([value, label, hint]) => ({ value, label, hint }));
  return unwrap(
    await p.select<string>({ message, options, initialValue: initial, maxItems: 10 }),
  ) as V;
}
export async function yes(message: string, defaultYes = false): Promise<boolean> {
  return unwrap(
    await p.confirm({ message, initialValue: defaultYes, active: 'Да', inactive: 'Нет' }),
  );
}
export async function many(
  message: string,
  options: { value: string; label: string; hint?: string }[],
  initialValues: string[],
): Promise<string[]> {
  return unwrap(
    await p.multiselect({
      message: message + ' · пробел — выбрать, A — все, Enter — продолжить',
      options,
      initialValues,
      maxItems: 12,
      required: true,
    }),
  );
}
export async function ask(
  message: string,
  initialValue = '',
  check?: (s: string) => boolean,
  problem = 'Проверьте значение',
): Promise<string> {
  return unwrap(
    await p.text({
      message,
      initialValue,
      validate: (v) =>
        v?.trim() && !/\p{Cc}/u.test(v) && (!check || check(v.trim())) ? undefined : problem,
    }),
  ).trim();
}
export async function secret(message: string, required = false): Promise<string> {
  return unwrap(
    await p.password({
      message,
      mask: '•',
      validate: (v) => (required && !v ? 'Введите значение' : undefined),
    }),
  );
}
export async function number(
  message: string,
  value: number,
  min = 1,
  max = 2147483647,
): Promise<number> {
  return Number(
    await ask(
      message,
      String(value),
      (v) => /^\d+$/.test(v) && Number(v) >= min && Number(v) <= max,
      'Нужно целое число от ' + min + ' до ' + max,
    ),
  );
}
export async function identifier(message: string, value: string): Promise<string> {
  return ask(
    message,
    value,
    (v) => /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,99}$/u.test(v),
    'До 100 символов, без разделителей пути',
  );
}
export const log: typeof p.log = p.log;
