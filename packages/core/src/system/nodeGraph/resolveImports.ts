import { posix as path } from 'node:path';
import type { DependencyEdge } from '../../types';
import { readPackage } from '../graph/importGraph';
import type { TreeFacts } from './adapters';
import type { NodeModule } from './resolve';

type ImportSite = TreeFacts['imports'][number];
type Targets = { candidates: string[]; destination?: NodeModule; ambiguous: boolean };

function register(index: Map<string, string[]>, key: string, id: string): void {
  const bucket = index.get(key) ?? [];
  bucket.push(id);
  index.set(key, bucket);
}

/**
 * importGraph учитывает в том числе эвристические совпадения по хвосту пути.
 * Для явной связи нужна проверяемая привязка, а не только такой кандидат.
 */
export function moduleTargets(
  modules: Map<string, NodeModule>,
  snippets: Map<string, string>,
): (source: NodeModule, site: ImportSite, edge?: DependencyEdge) => Targets {
  const js = new Map<string, string[]>();
  const tsSources = new Map<string, NodeModule[]>();
  const python = new Map<string, string[]>();
  const manifests = new Map<string, { root: string; entry: string }[]>();
  for (const module of modules.values()) {
    const { file } = module;
    const rel = file.relPath;
    if (file.name === 'package.json') {
      const manifest = readPackage(snippets.get(file.id) ?? '');
      if (manifest) {
        const packages = manifests.get(manifest.name) ?? [];
        packages.push({ root: path.dirname(rel), entry: manifest.info.entry });
        manifests.set(manifest.name, packages);
      }
    }
    if (/\.[cm]?[jt]sx?$/.test(rel) || rel.endsWith('.json')) {
      const stem = rel.slice(0, rel.lastIndexOf('.'));
      register(js, rel, file.id);
      register(js, stem, file.id);
      if (path.basename(stem) === 'index') register(js, path.dirname(stem), file.id);
      // В NodeNext исходник TS ссылается на имя выходного JS-файла.
      // Индексируем только точные пути исходников, без поиска по хвосту.
      if (/\.(?:[cm]?ts|tsx)$/.test(rel) && !/\.d\.[cm]?ts$/.test(rel)) {
        const output = rel.replace(/\.([cm]?)tsx?$/, '.$1js');
        const bucket = tsSources.get(output) ?? [];
        bucket.push(module);
        tsSources.set(output, bucket);
      }
    }
    if (file.language === 'python') {
      const stem = rel.replace(/\.pyi?$/, '');
      register(python, path.basename(stem) === '__init__' ? path.dirname(stem) : stem, file.id);
    }
  }
  return ({ file }, site, edge) => {
    let destination = edge?.status === 'resolved' ? modules.get(edge.to) : undefined;
    const target = destination?.file;
    const dir = path.dirname(file.relPath);
    const specifier = site.specifier;
    const relative = specifier.startsWith('.');
    let matches: string[] = [];
    let duplicatePackage = false;
    if (file.language === 'python') {
      const prefix = /^\.+/.exec(specifier)?.[0] ?? '';
      const rest = specifier.slice(prefix.length).replaceAll('.', '/');
      const paths = relative
        ? [path.join(dir, '../'.repeat(prefix.length - 1), rest)]
        : [rest, 'src/' + rest, 'lib/' + rest];
      matches = paths.flatMap((key) => python.get(key) ?? []);
    }
    if (['javascript', 'typescript', 'tsx'].includes(file.language ?? '')) {
      if (relative) {
        const key = path.join(dir, specifier);
        matches = js.get(key) ?? [];
        if (file.language === 'typescript' || file.language === 'tsx') {
          const sources = tsSources.get(key)?.filter((m) => m.file.id !== file.id);
          if (sources?.length) {
            matches = [...matches, ...sources.map((m) => m.file.id)];
            if (sources.length === 1) destination ??= sources[0];
          }
        }
      } else {
        // Путь пакета уже выбрал importGraph с учётом main/exports и src/index.
        const name = specifier
          .split('/')
          .slice(0, specifier.startsWith('@') ? 2 : 1)
          .join('/');
        const packages = manifests.get(name) ?? [];
        const root = packages[0]?.root;
        if (
          target &&
          packages.length === 1 &&
          (root === '.' || target.relPath.startsWith(root + '/'))
        )
          matches = [target.id];
        else if (packages.length > 1) {
          duplicatePackage = true;
          const rest = specifier.slice(name.length + 1);
          matches = packages.flatMap(({ root, entry }) => {
            if (rest) return js.get(path.join(root, rest)) ?? [];
            const direct = entry && js.get(path.join(root, entry));
            return direct || js.get(root) || js.get(path.join(root, 'src/index')) || [];
          });
        }
      }
    }
    if (file.language === 'rust' && site.form === 'mod' && target) {
      const base = path.join(dir, specifier);
      if (target.relPath === base + '.rs' || target.relPath === base + '/mod.rs')
        matches = [target.id];
    }
    if (file.language === 'cpp' && site.local && target?.relPath === path.join(dir, specifier))
      matches = [target.id];
    const conditional = site.form === 'dynamic' || site.form === 'require';
    const candidates = [...new Set(matches)];
    const ambiguous = duplicatePackage || edge?.status === 'ambiguous' || candidates.length > 1;
    if (
      conditional ||
      ambiguous ||
      candidates.length !== 1 ||
      destination?.file.id !== candidates[0]
    )
      return { candidates, ambiguous };
    return { candidates, destination, ambiguous };
  };
}
