export { loadConfig, type DocMcpConfig } from './config';
export {
  buildIndex,
  createIndexCache,
  parseDoc,
  type DocIndex,
  type DocumentationSource,
  type NodeEntry,
} from './docs/load';
export { detectDrift, renderDrift, type DriftReport } from './docs/drift';
export { renderNodeDetail, renderOverview, renderPageCompact } from './docs/render';
export { resolveNode, search, type SearchHit } from './docs/search';
export { buildFileContext, renderFileContext, type FileContext } from './tools/context';
export { createServer } from './server';
