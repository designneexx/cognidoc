import { describe, expect, it, vi } from 'vitest';
import { PlanClient } from '../planClient';
import { ServerClient } from '../serverClient';

vi.mock('@cognidoc/apply', () => import('../../../apply/src/index'));

describe('привязка планов Explorer', () => {
  it('переносит цель из списка в проверку JSON и отказывает при подмене или потере цели', async () => {
    const target = {
      universe: 'shop',
      galaxyName: 'billing',
      projectId: 'bill-db',
      rootId: 'a'.repeat(64),
    };
    const link = { id: 'id', url: 'http://localhost/build/id', summary: 'Цена', target };
    const server = new ServerClient(async () =>
      Response.json({ plans: [link, { ...link, target: {} }] }),
    );
    const instructions = { version: 1 as const, summary: link.summary, steps: [], operations: [] };
    const load = vi
      .fn()
      .mockResolvedValueOnce({ instructions: { ...instructions, target } })
      .mockResolvedValueOnce({
        instructions: { ...instructions, target: { ...target, projectId: 'other' } },
      })
      .mockResolvedValueOnce({ instructions });
    const client = new PlanClient(server, load);
    const plans = await client.listPlans('http://localhost');
    expect(plans).toEqual([link]);
    await expect(client.loadPlan(plans[0]!)).resolves.toMatchObject({ instructions: { target } });
    await expect(client.loadPlan(plans[0]!)).rejects.toThrow('изменил');
    await expect(client.loadPlan(plans[0]!)).rejects.toThrow('изменил');
  });
});
it('скрывает пустые планы, чужие папки, неразрешённые ссылки и неизвестные локальные корни', async () => {
  const rootId = '1'.repeat(64),
    origin = 'http://localhost:5721';
  const target = { universe: 'shop', galaxyName: 'b', rootId, projectId: 'db' };
  const valid = {
    target,
    id: 'ok',
    summary: 'Правка',
    operations: 1,
    url:
      'http://localhost:5724/build/ok?' +
      new URLSearchParams({ rootId, galaxyName: 'b', projectId: 'db' }),
  };
  const client = new ServerClient(async (input) => {
    expect(new URL(String(input)).searchParams.get('rootId')).toBe(rootId);
    return Response.json({
      world: true,
      target,
      plans: [
        valid,
        { ...valid, operations: 0 },
        { ...valid, target: undefined },
        { ...valid, target: { ...target, rootId: '2'.repeat(64) } },
        { ...valid, url: valid.url.replace('localhost', 'third-party.example') },
        { ...valid, url: valid.url.replace('galaxyName=b', 'galaxyName=c') },
      ],
    });
  });
  const result = await client.listPlans(origin, rootId);
  expect(result).toHaveLength(1);
  expect(result[0]?.target).toEqual(target);
  const local = (root?: string) =>
    new ServerClient(async () =>
      Response.json({
        rootId: root,
        plans: [{ id: 'one', summary: 'Правка', url: origin + '/build/one', operations: 1 }],
      }),
    );
  expect(await local().listPlans(origin, rootId)).toHaveLength(0);
  expect(await local('2'.repeat(64)).listPlans(origin, rootId)).toHaveLength(0);
  expect(await local(rootId).listPlans(origin, rootId)).toHaveLength(1);
});
