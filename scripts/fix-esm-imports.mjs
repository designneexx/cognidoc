#!/usr/bin/env node
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from 'fs';
import { join, extname, dirname } from 'path';

/**
 * Добавляет .js расширения к относительным импортам в скомпилированных .js файлах.
 * Рекурсивно обходит указанную директорию.
 */
function fixImportsInFile(filePath, rootDir) {
  const content = readFileSync(filePath, 'utf8');
  const fixed = content.replace(
    /(from\s+['"])(\.[^'"]+)(['"])/g,
    (match, before, path, after) => {
      if (path.endsWith('.js') || path.includes('.js?')) return match;

      // Проверяем, является ли путь папкой с index.js
      const dir = dirname(filePath);
      const resolved = join(dir, path);
      const indexPath = join(resolved, 'index.js');

      if (existsSync(indexPath)) {
        return `${before}${path}/index.js${after}`;
      }

      return `${before}${path}.js${after}`;
    }
  );

  if (fixed !== content) {
    writeFileSync(filePath, fixed, 'utf8');
    console.log(`Fixed: ${filePath}`);
  }
}

function walk(dir, rootDir) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      walk(full, rootDir);
    } else if (extname(full) === '.js') {
      fixImportsInFile(full, rootDir);
    }
  }
}

const targetDir = process.argv[2];
if (!targetDir) {
  console.error('Usage: fix-esm-imports.mjs <dist-dir>');
  process.exit(1);
}

walk(targetDir, targetDir);
console.log('ESM imports fixed.');
