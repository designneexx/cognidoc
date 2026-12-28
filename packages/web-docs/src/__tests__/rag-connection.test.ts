import { afterEach, expect, it, vi } from 'vitest';
import { connectToRag } from '../world/api';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('после недоступного /health открывает вселенную с её историей, без промежуточного одиночного режима', async () => {
  vi.useFakeTimers();
  const world = { world: true, universe: 'Shop', galaxies: [], chatScope: 'shop' };
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValueOnce(Response.json({ error: 'ещё запускается' }, { status: 503 }))
    .mockResolvedValueOnce(Response.json(world));
  vi.stubGlobal('fetch', fetch);
  const ready = vi.fn();
  const failed = vi.fn();
  const controller = new AbortController();
  connectToRag(controller.signal, ready, failed);
  await vi.advanceTimersByTimeAsync(5999);
  expect(failed).toHaveBeenCalledTimes(2);
  expect(ready).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(ready).toHaveBeenCalledWith(world, 'shop');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(ready).toHaveBeenCalledOnce();
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(Array(3).fill('/api/health'));
});

it('после таймаута отмена подключения снимает повторный запрос', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn(
    (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
      }),
  );
  vi.stubGlobal('fetch', fetch);
  const ready = vi.fn();
  const failed = vi.fn();
  const controller = new AbortController();
  connectToRag(controller.signal, ready, failed);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(failed).toHaveBeenCalledWith(expect.stringContaining('10 секунд'));
  controller.abort();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fetch).toHaveBeenCalledOnce();
  expect(ready).not.toHaveBeenCalled();
});

it('отменённое подключение не может переключить режим после нового запроса', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ world: true, universe: 'Old', galaxies: [], chatScope: 'old' }),
    )
    .mockResolvedValueOnce(Response.json({ status: 'ok', chatScope: 'new' }));
  vi.stubGlobal('fetch', fetch);
  const ready = vi.fn();
  const failed = vi.fn();
  const controller = new AbortController();
  connectToRag(controller.signal, ready, failed);
  controller.abort();
  connectToRag(new AbortController().signal, ready, failed);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(failed).not.toHaveBeenCalled();
  expect(ready).toHaveBeenCalledOnce();
  expect(ready).toHaveBeenCalledWith(null, 'new');
});
