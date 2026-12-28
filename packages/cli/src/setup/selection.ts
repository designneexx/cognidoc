import { existsSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { readProjectEnv } from '@cognidoc/config';
import { isPortFree } from './infra';
import { ask, choose, identifier, log, many, number } from './prompts';
import { asDirectory, discover, portablePath, repository, type Repository } from './repositories';
import { readWorkspace, type Workspace } from './workspace';

export type Selection = {
  root: string;
  center?: string;
  previous?: Workspace;
  repositories: Repository[];
};

export function existingCenter(root: string): string | undefined {
  return [root, join(root, 'cognidoc-world')].find((dir) =>
    existsSync(join(dir, 'cognidoc.workspace.json')),
  );
}

export async function selection(
  start: string,
  direct?: 'members' | 'settings',
): Promise<Selection> {
  const found = existingCenter(start);
  const previous = found ? readWorkspace(found) : undefined;
  const root = found === start ? dirname(start) : start;
  const local = repository(root);
  let candidates = discover(root);
  const current =
    local.kind !== 'каталог' &&
    (local.monorepo || existsSync(join(root, '.git')) || !candidates.length);
  log.info(
    root +
      ' · ' +
      (local.monorepo ? 'монорепозиторий · ' : '') +
      'вложенных репозиториев ' +
      candidates.length,
  );
  if (direct === 'settings') {
    const dirs =
      previous && found ? previous.galaxies.map((g) => asDirectory(g.dir, found)) : [root];
    return { root, center: found, previous, repositories: dirs.map(repository) };
  }
  const mode =
    direct === 'members'
      ? 'world'
      : await choose(
          'Как объединить документацию?',
          [
            ['world', 'Мировая вселенная', 'общий поиск, граф и планировщик'],
            ['single', 'Одиночный режим', 'независимая документация и веб для каждой папки'],
          ],
          previous || (!current && candidates.length > 1) ? 'world' : 'single',
        );
  const center = mode === 'world' ? (found ?? join(root, 'cognidoc-world')) : undefined;
  if (center && !found && existsSync(center))
    throw Error(
      'Папка ' +
        center +
        ' уже существует без манифеста. Выберите другой корень или перенесите её.',
    );
  const old = previous && center ? previous.galaxies.map((g) => resolve(center, g.dir)) : [];
  let selected: string[] = [];
  let next = 'first';
  do {
    const where =
      direct === 'members' && next === 'first'
        ? 'list'
        : await choose(
            'Где искать исходники?',
            [
              ['root', 'Текущий репозиторий', root],
              ['list', local.monorepo ? 'Выбрать пакеты монорепозитория' : 'Выбрать из списка'],
              ['other', 'Найти проекты в другой папке'],
              ['manual', 'Указать путь к репозиторию'],
            ],
            next === 'more'
              ? 'manual'
              : old.length || (!current && candidates.length)
                ? 'list'
                : 'root',
          );
    let base = root;
    if (where === 'manual' || where === 'other')
      base = asDirectory(await ask('Путь к папке', root), root);
    if (where === 'other') candidates = discover(base);
    if (where === 'root' || where === 'manual') selected.push(base);
    else {
      const known = new Set(old);
      const dirs = [...new Set([...old, ...candidates.map((r) => r.dir)])].filter(
        (dir) => dir !== center && !selected.includes(dir),
      );
      const available = dirs.filter((dir) => existsSync(dir));
      for (const path of dirs)
        if (!existsSync(path))
          log.warn(
            'Каталог отсутствует, укажите новый путь или исключите галактику при подтверждении · ' +
              path,
          );
      if (!available.length) {
        log.warn('Вложенные репозитории не обнаружены. Выберите конкретный каталог.');
        next = 'more';
        continue;
      }
      const defaults = old.length ? available.filter((dir) => known.has(dir)) : available;
      selected.push(
        ...(await many(
          'Репозитории',
          available.map((dir) => ({
            value: dir,
            label: relative(base, dir) || basename(dir),
            hint: repository(dir).kind + (known.has(dir) ? ' · подключён' : ''),
          })),
          defaults,
        )),
      );
    }
    next = await choose('Выбрано папок · ' + new Set(selected).size, [
      ['done', 'Продолжить'],
      ['more', 'Добавить другие каталоги'],
    ]);
  } while (next === 'more');
  selected = [...new Set(selected.map((dir) => asDirectory(dir)))];
  if (
    center &&
    (selected.includes(center) ||
      selected.length > 64 ||
      selected.some((dir) => isAbsolute(relative(center, dir))))
  )
    throw Error('Для центра выберите от 1 до 64 отдельных папок на одном диске с центром.');
  if (center) {
    const removed =
      previous?.galaxies.filter((g) => !selected.includes(resolve(center, g.dir))) ?? [];
    if (removed.length)
      log.warn(
        'Будут отключены от центра · ' +
          removed.map((g) => g.galaxyName).join(', ') +
          '. Данные и конфиги останутся в папках.',
      );
  }
  return {
    root,
    center,
    previous: center ? previous : undefined,
    repositories: selected.map(repository),
  };
}

export type Target = {
  dir: string;
  galaxyName: string;
  port: number;
  web?: number;
  workspace?: Workspace;
};
export async function freePort(start: number, reserved: Set<number>): Promise<number> {
  for (let port = start; port <= 65535; port++) {
    if (!reserved.has(port) && (await isPortFree(port))) return port;
  }
  throw Error('Нет свободных портов начиная с ' + start);
}

export async function addresses(s: Selection, services: number[]): Promise<Target[]> {
  const { center, previous } = s;
  const org = center
    ? await identifier(
        'Название вселенной',
        previous?.universe ||
          readProjectEnv(s.repositories[0]!.dir, {}).COGNIDOC_UNIVERSE ||
          'my-universe',
      )
    : '';
  if (previous && previous.universe !== org)
    log.warn(
      'После смены имени вселенной будет использоваться другая история и потребуются новые публикации.',
    );
  const dirs = [...(center ? [center] : []), ...s.repositories.map((r) => r.dir)];
  const saved = dirs.map((dir) => {
    const env = readProjectEnv(dir, {});
    const old = center ? previous?.galaxies.find((g) => resolve(center, g.dir) === dir) : undefined;
    return {
      dir,
      galaxyName: old?.galaxyName || env.COGNIDOC_GALAXY || repository(dir).name,
      port: old?.port || Number(env.COGNIDOC_RAG_PORT),
      web: !center || dir === center ? Number(env.COGNIDOC_WEB_PORT) : undefined,
    };
  });
  const held = new Set(services);
  for (const item of saved) for (const p of [item.web, item.port]) if (p) held.add(p);
  const assigned = new Set(services);
  const allocate = async (base: number, p?: number) => {
    const port =
      p && p > 0 && p <= 65535 && Number.isInteger(p) && !assigned.has(p)
        ? p
        : await freePort(base, held);
    if (port === p && !(await isPortFree(port)))
      log.warn(
        'Сохранённый порт ' +
          port +
          ' уже занят. Если это другой сервис, выберите «Изменить имя или порты».',
      );
    assigned.add(port);
    held.add(port);
    return port;
  };
  const names = new Set<string>();
  const targets: Target[] = [];
  for (const entry of saved) {
    const web = entry.web !== undefined ? await allocate(5830, entry.web) : undefined;
    const port = await allocate(5831, entry.port);
    let name = entry.galaxyName;
    if (center && entry.dir !== center) {
      while (
        !/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,99}$/u.test(name) ||
        names.has(name.normalize().toLowerCase())
      )
        name = await identifier('Укажите уникальное имя для ' + entry.dir, name + '-2');
      names.add(name.normalize().toLowerCase());
    }
    targets.push({ dir: entry.dir, galaxyName: name, port, web });
  }
  for (;;) {
    for (const t of targets)
      log.message(
        (t.dir === center ? 'Центр' : t.galaxyName) +
          ' · RAG ' +
          t.port +
          (t.web ? ' · веб ' + t.web : '') +
          ' · ' +
          t.dir,
      );
    const change = await choose('Адреса сервисов', [
      ['ok', 'Подтвердить'],
      ['edit', 'Изменить имя или порты'],
    ]);
    if (change === 'ok') break;
    const item =
      targets[
        Number(
          await choose(
            'Выберите сервис',
            targets.map((t, i) => [String(i), t.dir] as const),
          ),
        )
      ]!;
    if (center && item.dir !== center) {
      const name = await identifier('Название галактики', item.galaxyName);
      if (
        targets.some(
          (t) =>
            t !== item &&
            t.dir !== center &&
            t.galaxyName.normalize().toLowerCase() === name.normalize().toLowerCase(),
        )
      ) {
        log.warn('Это имя уже занято');
        continue;
      }
      if (name !== item.galaxyName)
        log.warn(
          'Смена имени галактики создаёт другой ключ индекса. Потребуется новая публикация.',
        );
      item.galaxyName = name;
    }
    for (const key of ['port', 'web'] as const) {
      const before = item[key];
      if (!before) continue;
      const p = await number(key === 'port' ? 'Порт RAG' : 'Веб-порт', before, 1, 65535);
      if (p === before) continue;
      if (assigned.has(p) || !(await isPortFree(p))) {
        log.warn('Порт занят. Сохранено предыдущее значение.');
        continue;
      }
      assigned.delete(before);
      assigned.add(p);
      item[key] = p;
    }
  }
  if (center)
    targets[0]!.workspace = {
      version: 1,
      universe: org,
      galaxies: targets
        .slice(1)
        .map(({ dir, galaxyName, port }) => ({ dir: portablePath(center, dir), galaxyName, port })),
    };
  return targets;
}
