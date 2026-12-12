export interface FileNode {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size?: number;
  lines?: number;
  children?: FileNode[];
}

export interface WorkspaceInfo {
  rootPath: string;
  name: string;
  hasWorkspace: boolean;
  fileCount: number;
  hasHtmlPreview: boolean;
  previewEntry: string | null;
}

export interface OpenTab {
  path: string;
  name: string;
  content: string;
  savedContent: string;
  language: string;
}

export interface VectorChunkHit {
  id: string;
  filePath: string;
  startLine: number;
  endLine: number;
  content: string;
  score: number;
}

export interface VectorIndexStats {
  indexed: boolean;
  fileCount: number;
  chunkCount: number;
  embeddingModel: string;
  embeddingMode: 'ollama' | 'local-lexical';
  lastIndexedAt: number | null;
  dbPath: string;
}

export interface OllamaModelInfo {
  name: string;
  size: number;
  modifiedAt: string;
  parameterSize?: string;
}

export interface OllamaStatus {
  connected: boolean;
  baseUrl: string;
  models: OllamaModelInfo[];
  embeddingModels: string[];
  recommendedContextLength: number;
  anthropicApiSupported?: boolean;
  error?: string;
}

export interface AgentGateFeedback {
  terminal: Array<{
    command: string;
    status: 'pending' | 'executed' | 'rejected';
    exitCode?: number | null;
    outputSummary?: string;
  }>;
}

export interface OllamaSamplingConfig {
  temperature: number;
  topP: number;
  repeatPenalty: number;
}

export interface AgentToolTrace {
  id: string;
  toolName: string;
  inputSummary: string;
  status: 'running' | 'completed' | 'queued' | 'error';
  outputSummary?: string;
}

export interface AgentMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
  modeLabel?: string;
  ttftMs?: number;
  streamChars?: number;
  streamDurationMs?: number;
  streamStartedAt?: number;
  toolTraces?: AgentToolTrace[];
  ragHits?: VectorChunkHit[];
  proposedTerminalIds?: string[];
}

export interface AppUpdateInfo {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseName?: string;
  releaseNotes?: string;
  publishedAt?: string;
  downloadUrl?: string;
  assetName?: string;
  repo: string;
  isDesktop: boolean;
  error?: string;
}

export interface ThemeTokens {
  canvas: string;
  surface: string;
  elevated: string;
  border: string;
  text: string;
  muted: string;
  accent: string;
  accentFg: string;
  synKeyword: string;
  synString: string;
  synFunction: string;
  synComment: string;
  synType: string;
}

export interface ThemePreset {
  id: string;
  name: string;
  isDark: boolean;
  editorFontSize: number;
  tokens: ThemeTokens;
}

export interface TerminalCommandProposal {
  id: string;
  command: string;
  reason: string;
  status: 'pending' | 'executed' | 'rejected';
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  createdAt: number;
}

export interface TerminalEntry {
  id: string;
  command: string;
  cwd: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  durationMs: number;
  timestamp: number;
  running?: boolean;
}

