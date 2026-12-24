import type { ProjectSettings } from './types/settings.js';
import type { LlmProvider } from './types/llm.js';
import type { ChatProvider } from './types/chat.js';

export declare function createLocalLlm(options: {
  baseURL: string;
  model: string;
  timeoutMs?: number;
  messages?: boolean;
}): { core: LlmProvider; rag: ChatProvider };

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
