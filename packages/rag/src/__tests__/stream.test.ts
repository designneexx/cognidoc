import { describe, expect, it } from 'vitest';
import { createStepScanner, readSummary } from '../planner/stream';

/**
 * Сканер шагов из недописанного JSON.
 *
 * Главное, что здесь проверяется, — устойчивость к тому, чего в потоке
 * действительно не бывает в целостном JSON: закрытого массива, закрытой
 * строки, закрытого объекта. Ошибка в счётчике скобок проявляется не
 * исключением, а шагом, собранным из куска соседнего, — поэтому проверки
 * идут по содержимому, а не только по количеству.
 */

const step = (order: number, title: string): string =>
  JSON.stringify({
    order,
    title,
    file: 'src/a.ts',
    entity: 'run',
    place: 'строки 1–5',
    action: 'добавь проверку',
    why: 'иначе падает',
  });

describe('сканер шагов', () => {
  it('молчит, пока массив шагов не начался', () => {
    const scanner = createStepScanner();

    expect(scanner.push('{"version":1,"summary":"план')).toEqual([]);
    expect(scanner.push('{"version":1,"summary":"план","steps":')).toEqual([]);
  });

  it('отдаёт шаг, как только закрылась его скобка', () => {
    const scanner = createStepScanner();
    const head = `{"version":1,"summary":"x","steps":[${step(1, 'первый')},`;

    const first = scanner.push(head);

    expect(first).toHaveLength(1);
    expect(first[0]?.title).toBe('первый');
    expect(first[0]?.order).toBe(1);
  });

  it('не отдаёт один и тот же шаг дважды при дорастании текста', () => {
    const scanner = createStepScanner();

    scanner.push(`{"steps":[${step(1, 'первый')}`);
    const repeat = scanner.push(`{"steps":[${step(1, 'первый')}`);
    expect(repeat).toEqual([]);

    const second = scanner.push(`{"steps":[${step(1, 'первый')},${step(2, 'второй')}`);
    expect(second).toHaveLength(1);
    expect(second[0]?.title).toBe('второй');
  });

  it('не сбивается на скобках и кавычках внутри строки', () => {
    const scanner = createStepScanner();
    const tricky = JSON.stringify({
      order: 1,
      title: 'поправь `if (!raw) { return }` и "{кавычки}"',
      file: 'src/a.ts',
      entity: '',
      place: '',
      action: 'замени строку "x" на "y"',
      why: '',
    });

    const found = scanner.push(`{"steps":[${tricky}`);

    expect(found).toHaveLength(1);
    expect(found[0]?.title).toContain('{ return }');
    expect(found[0]?.action).toContain('"y"');
  });

  it('останавливается на закрытии массива', () => {
    const scanner = createStepScanner();
    const text = `{"steps":[${step(1, 'единственный')}],"operations":[{"op":"delete","path":"x"}]}`;

    expect(scanner.push(text)).toHaveLength(1);
    expect(scanner.push(text)).toHaveLength(0);
  });

  it('пропускает шаг, не прошедший проверку', () => {
    const scanner = createStepScanner();
    const broken = JSON.stringify({ order: 1, file: 'src/a.ts', action: 'без заголовка' });

    expect(scanner.push(`{"steps":[${broken}`)).toEqual([]);
  });

  it('не теряет номер шага, если модель его не прислала', () => {
    const scanner = createStepScanner();
    const noOrder = JSON.stringify({
      title: 'без номера',
      file: 'src/a.ts',
      action: 'сделай',
    });

    const found = scanner.push(`{"steps":[${noOrder}`);

    expect(found[0]?.order).toBe(1);
  });

  it('запоминает всё отданное для склейки с итогом', () => {
    const scanner = createStepScanner();

    scanner.push(`{"steps":[${step(1, 'первый')},${step(2, 'второй')}`);

    expect(scanner.steps().map((item) => item.title)).toEqual(['первый', 'второй']);
  });
});

describe('сводка из потока', () => {
  it('не показывает половину фразы', () => {
    expect(readSummary('{"summary":"Пла')).toBeUndefined();
  });

  it('отдаёт сводку, как только закрылась кавычка', () => {
    expect(readSummary('{"summary":"Меняем запуск","steps":[')).toBe('Меняем запуск');
  });

  it('понимает экранированные кавычки и перевод строки', () => {
    expect(readSummary('{"summary":"строка \\"в кавычках\\"\\nдальше"')).toBe(
      'строка "в кавычках"\nдальше',
    );
  });
});
