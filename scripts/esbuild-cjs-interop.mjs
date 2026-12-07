/**
 * Мост между CJS-сборкой и кодом, написанным для ESM.
 *
 * При `format: 'cjs'` esbuild заменяет `import.meta` пустым объектом, и
 * `import.meta.url` становится `undefined`. Пакеты экосистемы (например,
 * `@llamaindex/env`) вызывают `createRequire(import.meta.url)` на верхнем
 * уровне модуля и падают ещё до первого запроса:
 *
 *   TypeError [ERR_INVALID_ARG_VALUE]: The argument 'filename' must be a file
 *   URL object, file URL string, or absolute path string. Received undefined
 *
 * Здесь `import.meta.url` подменяется на этапе сборки настоящим file URL
 * собранного файла. Баннер считает его из `__filename`: в CJS он есть всегда
 * и указывает ровно на тот файл, который исполняется, — в том числе когда
 * бандл лежит в `node_modules` потребителя.
 *
 * Для ESM-вывода ничего не нужно: `import.meta.url` там настоящий.
 */

/** Редкое имя: не должно совпасть ни с одним идентификатором внутри бандла. */
const FILE_URL = '__cognidocModuleUrl';

export const cjsInterop = {
  define: { 'import.meta.url': FILE_URL },
  banner: {
    js: `const ${FILE_URL} = require('url').pathToFileURL(__filename).href;`,
  },
  /**
   * Без этого esbuild при `format: 'cjs'` заменяет `import()` на `require()`
   * по цели `node12`, а `require` не принимает file URL: загрузчик конфига
   * падал на `cognidoc.config.mts` с «Cannot find module 'file:///...'».
   *
   * Динамический импорт в CJS Node умеет с 12.17 — ровно та версия, под
   * которую идёт сборка.
   */
  supported: { 'dynamic-import': true },
};
