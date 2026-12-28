import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { workspaceRootId } from '@cognidoc/apply';
import { configIn, projectSettingsSchema, readProjectEnv } from '@cognidoc/config';
import { loadIndexStoreConfig } from '@cognidoc/rag/index-store';
import pg from 'pg';
import { installed, managedConfig } from './files';
import { gatewayOrigin, probeDatabase, probeGateway } from './infra';
import { existingCenter } from './selection';
import { dbAddress, gatewayFrom, gatewayReport } from './services';
import { readWorkspace, type Workspace } from './workspace';

declare const __COGNIDOC_STANDALONE__: boolean;
type Target = { dir: string; world?: Workspace; member?: Workspace['galaxies'][number] };
type Check = (ok: boolean, description: string) => void;
type DocumentInfo = { generatedAt: string; sourceFingerprint: string };

// Ошибка загрузки несовместимого нативного модуля на старых Node для Windows
// может завершить процесс без исключения. Проверяем в отдельном процессе.
function treeSitter() {
  try {
    const binding =
      typeof __COGNIDOC_STANDALONE__ !== 'undefined' && __COGNIDOC_STANDALONE__
        ? fileURLToPath(new URL('./native/tree-sitter/index.js', import.meta.url))
        : createRequire(createRequire(import.meta.url).resolve('@cognidoc/core')).resolve(
            'tree-sitter',
          );
    execFileSync(process.execPath, ['-e', 'new (require(process.argv[1]))()', binding], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 8000,
      env: { SystemRoot: process.env.SystemRoot },
    });
    return true;
  } catch {
    return false;
  }
}

function configuration(target: Target, env: NodeJS.ProcessEnv, check: Check) {
  const { dir, world, member } = target;
  const file = configIn(dir);
  if (!file) {
    check(false, 'Нет cognidoc.config.*. Запустите cognidoc-gen init.');
    return false;
  }
  if (!managedConfig(readFileSync(file, 'utf8'), !!world && !member)) {
    check(
      false,
      basename(file) +
        ' отличается от шаблона init. Код конфига не выполнялся. Адреса и публикация не проверены.',
    );
    return false;
  }
  const found = installed(dir);
  check(
    found,
    found ? 'Пакет cognidoc установлен.' : 'Установите автономный пакет cognidoc из .tgz.',
  );
  const gateway = gatewayFrom(env);
  const context = Number(env.COGNIDOC_CONTEXT_TOKENS || 72000);
  const request = Number(env.COGNIDOC_MAX_TOKENS || Math.min(64000, context));
  const output = Number(
    env.COGNIDOC_MAX_OUTPUT_TOKENS || Math.min(16000, Math.max(1, Math.floor(request / 4))),
  );
  const values = [
    context,
    request,
    output,
    Number(env.COGNIDOC_CONCURRENCY || 2),
    Number(env.RAG_CONTEXT_TOKENS || context),
  ];
  if (
    !values.every((v) => Number.isInteger(v) && v > 0 && v <= 2147483647) ||
    request > context ||
    output >= request
  ) {
    check(false, 'Проверьте бюджет, контекстное окно и параллельность в .env.cognidoc.');
    return false;
  }
  if (
    !env.COGNIDOC_GATEWAY_URL ||
    !gateway.model.trim() ||
    !/^(?:0|1|false|true)$/i.test(env.COGNIDOC_EMBEDDINGS || 'false') ||
    (gateway.embedding &&
      (!gateway.embedding.model.trim() ||
        !Number.isInteger(gateway.embedding.dimensions) ||
        gateway.embedding.dimensions < 1))
  ) {
    check(false, 'Проверьте COGNIDOC_GATEWAY_URL, COGNIDOC_MODEL и параметры эмбеддингов.');
    return false;
  }
  const universe = env.COGNIDOC_UNIVERSE?.trim() || undefined;
  if (
    (world && universe !== world.universe) ||
    (member &&
      (member.galaxyName !== env.COGNIDOC_GALAXY ||
        member.port !== Number(env.COGNIDOC_RAG_PORT))) ||
    (universe &&
      (!world || member) &&
      !projectSettingsSchema.safeParse({ universe, galaxyName: env.COGNIDOC_GALAXY }).success)
  ) {
    check(
      false,
      'Галактика, порт или вселенная не совпадают с настройками. Проверьте .env.cognidoc и cognidoc.workspace.json.',
    );
    return false;
  }
  check(true, 'Конфигурация init и параметры модели.');
  return true;
}

function sameRoot(dir: string, value: unknown) {
  if (typeof value !== 'string' || !value) return false;
  return process.platform === 'win32'
    ? resolve(dir).toLowerCase() === resolve(value).toLowerCase()
    : resolve(dir) === resolve(value);
}

async function document(
  dir: string,
  env: NodeJS.ProcessEnv,
  tree: boolean,
  check: Check,
): Promise<DocumentInfo | undefined> {
  const name = 'philosophy-represenation/documentation.json';
  const hint = 'Запустите npm run cognidoc:generate-jsdoc.';
  let doc;
  try {
    doc = JSON.parse(readFileSync(join(dir, name), 'utf8'));
  } catch {
    check(false, 'Не удалось прочитать ' + name + '. ' + hint);
    return;
  }
  const generatedAt = doc?.generatedAt;
  const fingerprint = doc?.generation?.sourceFingerprint;
  if (
    typeof generatedAt !== 'string' ||
    !Number.isFinite(Date.parse(generatedAt)) ||
    typeof fingerprint !== 'string' ||
    !sameRoot(dir, doc.rootDir) ||
    doc.generation.dryRun ||
    !doc.generation.complete
  ) {
    check(false, 'Документ неполный, устаревшего формата или из другой папки. ' + hint);
    return;
  }
  if (tree) {
    try {
      const { inspectGeneration } = await import('@cognidoc/core');
      const identity = await inspectGeneration(dir, {
        nodeGraph: { enabled: true },
        responseFormat: 'json',
        hardFileCharLimit: Number(env.COGNIDOC_HARD_FILE_LIMIT) || 400000,
      });
      const fresh =
        fingerprint === identity.sourceFingerprint &&
        identity.rulesVersion === doc.generation.rulesVersion;
      check(
        fresh,
        fresh
          ? 'Исходники соответствуют документации.'
          : 'Изменились исходники или правила генерации. ' + hint,
      );
    } catch {
      check(false, 'Не удалось пересчитать отпечаток исходников. Проверьте доступ к файлам.');
    }
  }
  return { generatedAt, sourceFingerprint: fingerprint };
}

async function publication(
  dir: string,
  env: NodeJS.ProcessEnv,
  id: string | undefined,
  doc: DocumentInfo | undefined,
  check: Check,
) {
  const config = loadIndexStoreConfig(dir, env, { database: { projectId: id } });
  if (!config) return;
  const db = new pg.Client({
    connectionString: config.databaseURL,
    connectionTimeoutMillis: 3500,
    query_timeout: 6000,
  });
  try {
    await db.connect();
    const {
      rows: [row],
    } = await db.query(
      `
      SELECT s.active_generation, s.artifact_generated_at, s.embed_model, s.dimensions,
        d.content->>'rootDir' AS root, d.content->'generation'->>'sourceFingerprint' AS fingerprint
      FROM cognidoc_index_state s JOIN cognidoc_documentation d
        ON d.project_id = s.project_id AND d.generation = s.active_generation
      WHERE s.project_id = $1`,
      [config.projectId],
    );
    const expected = gatewayFrom(env).embedding ?? config.embedding;
    const current =
      !!row?.active_generation &&
      sameRoot(dir, row.root) &&
      row.embed_model === expected.model &&
      row.dimensions === expected.dimensions &&
      !!doc &&
      doc.sourceFingerprint === row.fingerprint &&
      Date.parse(doc.generatedAt) === row.artifact_generated_at?.getTime();
    check(
      current,
      current
        ? 'Активное поколение индекса соответствует документу.'
        : 'Нет совпадающей публикации в PostgreSQL. Проверьте корень, модель поиска и выполните npm run cognidoc:generate-jsdoc.',
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === '42P01') {
      check(
        false,
        'В выбранной схеме PostgreSQL пока нет таблиц публикации Cognidoc. Для первой публикации выполните npm run cognidoc:generate-jsdoc.',
      );
      return;
    }
    check(
      false,
      'Не удалось прочитать активную публикацию. Проверьте права и выполните npm run cognidoc:generate-jsdoc.',
    );
  } finally {
    await db.end().catch(() => {});
  }
}

async function service(
  url: string,
  target: Target,
  env: NodeJS.ProcessEnv,
  projectId: string | undefined,
  web: boolean,
) {
  const get = async (path: string) => {
    const result = await fetch(url + path, {
      signal: AbortSignal.timeout(3000),
      redirect: 'error',
    });
    if (!result.ok) {
      await result.body?.cancel();
      throw Error();
    }
    return result;
  };
  try {
    if (web && !(await (await get('/')).text()).includes('id="root"')) return false;
    const health = await (await get('/api/health')).json();
    if (health?.status !== 'ok') return false;
    if (target.world && !target.member) {
      return (
        health.world === true &&
        health.universe === target.world.universe &&
        Array.isArray(health.galaxies) &&
        health.galaxies.length === target.world.galaxies.length &&
        target.world.galaxies.every((g) =>
          health.galaxies.some((h: { galaxyName?: string }) => h?.galaxyName === g.galaxyName),
        )
      );
    }
    if (health.world || health.rootId !== (await workspaceRootId(target.dir))) return false;
    if (!projectId) return !health.target;
    return (
      health.target?.universe === env.COGNIDOC_UNIVERSE &&
      health.target.galaxyName === env.COGNIDOC_GALAXY &&
      health.target.projectId === projectId &&
      health.target.rootId === health.rootId
    );
  } catch {
    return false;
  }
}

/** Никаких миграций, запуска сервисов или выполнения чужих конфигов. */
export async function doctor(dir: string, live: boolean): Promise<boolean> {
  let ok = true;
  const check: Check = (success, text) => {
    if (!success) ok = false;
    console.log((success ? '✓ ' : '✗ ') + text);
  };
  const tree = treeSitter();
  check(
    tree,
    'Node.js ' +
      process.versions.node +
      ' · Tree-sitter ' +
      (tree ? 'загружен.' : 'недоступен. Проверьте версию Node.js и платформу сборки.'),
  );
  const gateways = new Map<string, Awaited<ReturnType<typeof probeGateway>>>();
  const databases = new Map<string, Awaited<ReturnType<typeof probeDatabase>>>();
  const root = existingCenter(resolve(dir)) ?? resolve(dir);
  let world;
  try {
    world = readWorkspace(root);
  } catch {
    check(false, 'Не удалось прочитать состав вселенной. Проверьте cognidoc.workspace.json.');
    return false;
  }
  const targets: Target[] = [
    { dir: root, world },
    ...(world?.galaxies.map((member) => ({ dir: resolve(root, member.dir), world, member })) ?? []),
  ];
  for (const target of targets) {
    console.log('\n' + target.dir);
    const center = !!world && !target.member;
    try {
      const env = readProjectEnv(target.dir, world ? {} : process.env);
      if (!configuration(target, env, check)) continue;
      const gateway = gatewayFrom(env);
      const origin = gatewayOrigin(gateway.url).origin;
      const gatewayKey = JSON.stringify([origin, gateway.model, gateway.embedding]);
      if (!gateways.has(gatewayKey)) {
        const status = await probeGateway(gateway, live);
        gateways.set(gatewayKey, status);
        const match =
          (!status.model || gateway.model === status.model) &&
          (!gateway.embedding ||
            (status.embeddingsConfigured !== false && !status.embeddingModel) ||
            (status.embeddingModel === gateway.embedding.model &&
              status.dimensions === gateway.embedding.dimensions));
        check(
          status.ok && match,
          origin +
            ' · ' +
            gatewayReport(status) +
            (match ? '' : ' Проверьте названия моделей и размерность эмбеддингов.'),
        );
      }
      const url = env.COGNIDOC_DATABASE_URL ?? '';
      const dbKey = JSON.stringify([url, !!gateway.embedding]);
      if (!databases.has(dbKey)) {
        const status = await probeDatabase(url, !!gateway.embedding);
        databases.set(dbKey, status);
        check(status.ok, dbAddress(url) + ' · ' + status.message);
      }
      const id =
        !center && env.COGNIDOC_UNIVERSE
          ? JSON.stringify([env.COGNIDOC_UNIVERSE, env.COGNIDOC_GALAXY])
          : undefined;
      if (!center) {
        const doc = await document(target.dir, env, tree, check);
        if (databases.get(dbKey)?.ok) await publication(target.dir, env, id, doc, check);
      }
      for (const web of [false, true]) {
        if (web && !env.COGNIDOC_WEB_PORT && id) continue;
        const key = web ? 'COGNIDOC_WEB_PORT' : 'COGNIDOC_RAG_PORT';
        const port = Number(env[key]);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          check(false, 'Проверьте ' + key + '.');
          continue;
        }
        const address = 'http://127.0.0.1:' + port;
        const ready = await service(address, target, env, id, web);
        check(
          ready,
          (web ? 'Веб-интерфейс и прокси' : 'RAG') +
            ' · ' +
            address +
            (ready
              ? ''
              : ' · нет ответа или запущена другая галактика. Проверьте порт и npm run cognidoc:serve.'),
        );
      }
    } catch {
      check(false, 'Ошибка диагностики. Проверьте .env.cognidoc, адрес шлюза и доступ к каталогу.');
    }
  }
  return ok;
}
