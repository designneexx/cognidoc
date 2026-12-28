import type { ChatProvider } from './types/chat.js';
import type { EmbeddingProvider } from './types/embedding.js';
import type { LlmProvider } from './types/llm.js';
import type { ProjectSettings } from './types/settings.js';

export declare function createLocalLlm(options: {
  baseURL: string;
  model: string;
  timeoutMs?: number;
  maxTokens?: number;
  embeddings?: false | { model: string; dimensions: number };
  messages?: boolean;
}): {
  core: LlmProvider;
  rag: ChatProvider;
  embedding?: EmbeddingProvider;
  gateway: { baseURL: string; model: string; timeoutMs: number; maxTokens?: number };
};

export type FileSettings = ProjectSettings & {
  galaxyDir?: string;
  rag?: { database?: { galaxyId?: string } };
  core?: {
    nodeGraph?: {
      galaxyId?: string;
      galaxies?: { galaxyId: string; graph?: string; contracts?: string[] }[];
    };
  };
};
export declare function defineConfig<T extends FileSettings>(settings: T): T;
/** Настройки локального шлюза, поиска и бюджета из окружения выбранного корня. */
export declare function createLocalConfig(options?: FileSettings): FileSettings;
