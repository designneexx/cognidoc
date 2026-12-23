/** Строки с содержимым для 3D-графа. Без пути текст уже очищен по AST.
 * При чтении без парсера учитываем типичные отдельные комментарии и заголовки. */
export function estimateCodeLines(content: string, relPath = ''): number {
  const js = /\.[cm]?[jt]sx?$/i.test(relPath);
  const slashes =
    js || /\.(?:c|h|cpp|hpp|cs|go|java|php|rs|swift|kt|css|scss|less|jsonc)$/i.test(relPath);
  const hash = /\.(?:py|pyi|rb|sh|bash|ps1|toml|ya?ml)$/i.test(relPath);
  let block = false;
  let lines = 0;
  for (let row of content.split('\n')) {
    row = row.trim();
    if (slashes) {
      if (block) {
        const end = row.indexOf('*/');
        if (end === -1) continue;
        block = false;
        row = row.slice(end + 2).trimStart();
      }
      if (row.startsWith('/*') && !row.includes('*/')) {
        block = true;
        continue;
      }
      row = row
        .replace(/\/\*.*?\*\//g, '')
        .replace(/\/\/.*$/, '')
        .trim();
      if (js && /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\b.*\{$/.test(row)) continue;
    }
    if (hash && row.startsWith('#')) continue;
    if (/[^\s{}()[\];,]/.test(row)) lines++;
  }
  return lines;
}
