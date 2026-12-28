import type { StorageProvider } from '@cognidoc/contracts';
import { grammarVersion } from '../../syntax/grammars';
import type { SyntaxIndex } from '../../syntax/index';
import { languageForExt } from '../../syntax/parse';
import type { ParsedFile, SyntaxLanguage } from '../../syntax/types';
import type { Being } from '../../types';
import type { SyncFileReader } from '../being/fileStore';
import { createFingerprint, createSnapshot } from '../io/snapshots';
import { fileFingerprint } from '../orchestration/generation';
import type { TreeFacts } from './adapters';
import { createNodeSyntaxIndex } from './structure';

type SyntaxSnapshot = { parsed: ParsedFile; facts: TreeFacts };

/** Менять при изменениях извлечения объявлений, ссылок или языковых правил. */
export const NODE_SYNTAX_RULES = 'node-syntax.v6';

/**
 * Прогреваем индекс до синхронной сборки графа. В снимке только факты одного
 * исходника. Привязка целей пересчитывается по текущим манифестам и экспортам.
 */
export async function prepareNodeSyntax(
  being: Being,
  store: SyncFileReader,
  storage: StorageProvider,
  useCache: boolean,
): Promise<SyntaxIndex> {
  const restored = new Map<string, ParsedFile>();
  const index = createNodeSyntaxIndex(restored);
  if (!useCache) return index;
  const versions = new Map<SyntaxLanguage, string | undefined>();
  const projectId = being.rootDir;
  const kind = 'node-syntax';
  for (const file of being.files) {
    const language = languageForExt(file.ext);
    if (!language || file.isBinary) continue;
    const loaded = store.load(file);
    if (!loaded || loaded.truncated) continue;
    if (!versions.has(language)) versions.set(language, await grammarVersion(language));
    const grammar = versions.get(language);
    if (!grammar) continue;
    const fingerprint = createFingerprint(
      {
        projectId,
        relPath: file.relPath,
        ext: file.ext,
        language,
        grammar,
        hash: fileFingerprint(loaded.content),
      },
      NODE_SYNTAX_RULES,
    );
    const id = kind + '-' + fingerprint.inputHash;
    const saved = await storage.get<SyntaxSnapshot>({ id, projectId, kind }).catch(() => undefined);
    const value = saved?.payload;
    if (
      saved?.projectId === projectId &&
      saved.kind === kind &&
      saved.fingerprint?.rulesVersion === NODE_SYNTAX_RULES &&
      saved.fingerprint.inputHash === fingerprint.inputHash &&
      value?.parsed?.status === 'ok' &&
      value.parsed.relPath === file.relPath &&
      value.parsed.language === language &&
      Array.isArray(value.parsed.decls) &&
      Array.isArray(value.parsed.imports) &&
      Array.isArray(value.facts?.refs) &&
      Array.isArray(value.facts.bindings) &&
      Array.isArray(value.facts.exports) &&
      Array.isArray(value.facts.imports) &&
      Array.isArray(value.facts.moduleSyntax) &&
      Array.isArray(value.facts.extra) &&
      Array.isArray(value.facts.commentSpans) &&
      Array.isArray(value.facts.statements)
    ) {
      restored.set(file.id, value.parsed);
      index.facts.set(file.relPath, value.facts);
      continue;
    }
    const parsed = index.get(file, loaded.content);
    const facts = index.facts.get(file.relPath);
    if (parsed.status !== 'ok' || !facts) continue;
    const snapshot = createSnapshot({ projectId, kind, fingerprint, payload: { parsed, facts } });
    await storage.save({ ...snapshot, id }).catch(() => undefined);
  }
  return index;
}
