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

export interface DiffProposal {
  id: string;
  filePath: string;
  originalContent: string;
  proposedContent: string;
  summary: string;
  status: 'pending' | 'applied' | 'rejected';
  createdAt: number;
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
  error?: string;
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
  proposedDiffIds?: string[];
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
  releaseUrl?: string;
  assetName?: string;
  assetSize?: number;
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
}

export type CheckpointFileEntry = {
  path: string;
  existedBefore: boolean;
  snapshotFile: string | null;
  lastAction: 'create' | 'modify' | 'delete';
};

export type TurnCheckpoint = {
  id: string;
  turnIndex?: number;
  timestamp?: number;
  createdAt?: number;
  promptSummary?: string;
  description?: string;
  files: CheckpointFileEntry[];
  restoredAt?: number | null;
};

export type GitFileChange = {
  path: string;
  status: string;
  additions?: number;
  deletions?: number;
  staged?: boolean;
  unstaged?: boolean;
  untracked?: boolean;
};

export type GitStatusInfo = {
  isRepo: boolean;
  gitAvailable?: boolean;
  branch: string;
  branches?: string[];
  ahead?: number;
  behind?: number;
  clean?: boolean;
  changes: GitFileChange[];
  error?: string;
};

export type TerminalPermissionMode = 'prompt' | 'allow' | 'deny' | 'rules' | 'ask' | 'always';

export type TerminalPermissionRules = {
  mode: TerminalPermissionMode;
  allowPrefixes: string[];
  denyPrefixes: string[];
};

export type ChatSessionRecord = {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: AgentMessage[];
  terminalProposals?: TerminalCommandProposal[];
};

export type ChatSessionSummary = {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messageCount?: number;
};

export type BackgroundProcessInfo = {
  id: string;
  command: string;
  cwd?: string;
  running: boolean;
  exitCode: number | null;
  startedAt: number;
  detectedUrls?: string[];
  logsTail?: string;
  pid?: number;
  status?: 'running' | 'stopped' | 'error';
};

export type VerifyConfig = {
  detectedCommand: string | null;
  customCommand: string;
  effectiveCommand: string | null;
  source: 'package.json' | 'cargo' | 'python' | 'custom' | 'none';
  enabled?: boolean;
  command?: string;
  timeoutMs?: number;
};

export type VerifyResult = {
  command: string;
  passed: boolean;
  exitCode: number | null;
  output: string;
  durationMs: number;
  attempt?: number;
  success?: boolean;
};


