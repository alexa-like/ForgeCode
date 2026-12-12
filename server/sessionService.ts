import fs from 'fs';
import path from 'path';
import type { ChatSessionRecord, ChatSessionSummary } from '../src/types/ide.ts';
import { getWorkspaceRoot } from './workspaceService.ts';

const MAX_SESSIONS = 30;
const MAX_MESSAGES_PER_SESSION = 60;

function getSessionsFilePath(root: string): string {
  return path.join(root, '.forgecode', 'sessions.json');
}

function readSessions(root: string): ChatSessionRecord[] {
  const file = getSessionsFilePath(root);
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as ChatSessionRecord[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeSessions(root: string, sessions: ChatSessionRecord[]): void {
  const file = getSessionsFilePath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const sorted = [...sessions]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_SESSIONS);
  fs.writeFileSync(file, JSON.stringify(sorted, null, 2), 'utf-8');
}

export function listWorkspaceSessions(workspaceRoot?: string | null): ChatSessionSummary[] {
  const root = workspaceRoot ?? getWorkspaceRoot();
  if (!root || !fs.existsSync(root)) return [];
  return readSessions(root).map((s) => ({
    id: s.id,
    title: s.title,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    messageCount: Array.isArray(s.messages) ? s.messages.length : 0,
  }));
}

export function getWorkspaceSession(sessionId: string, workspaceRoot?: string | null): ChatSessionRecord | null {
  const root = workspaceRoot ?? getWorkspaceRoot();
  if (!root || !fs.existsSync(root)) return null;
  return readSessions(root).find((s) => s.id === sessionId) || null;
}

export function saveWorkspaceSession(
  record: ChatSessionRecord,
  workspaceRoot?: string | null,
): ChatSessionSummary[] {
  const root = workspaceRoot ?? getWorkspaceRoot();
  if (!root || !fs.existsSync(root)) return [];
  if (!record.id || typeof record.id !== 'string') {
    throw new Error('Session ID is required.');
  }

  const sanitized: ChatSessionRecord = {
    id: record.id.slice(0, 80),
    title: (record.title || 'Untitled session').trim().slice(0, 100),
    createdAt: Number.isFinite(record.createdAt) ? record.createdAt : Date.now(),
    updatedAt: Date.now(),
    messages: Array.isArray(record.messages) ? record.messages.slice(-MAX_MESSAGES_PER_SESSION) : [],
    terminalProposals: Array.isArray(record.terminalProposals)
      ? record.terminalProposals.slice(0, 30)
      : [],
  };

  const list = readSessions(root);
  const idx = list.findIndex((s) => s.id === sanitized.id);
  if (idx >= 0) {
    list[idx] = sanitized;
  } else {
    list.unshift(sanitized);
  }
  writeSessions(root, list);
  return listWorkspaceSessions(root);
}

export function deleteWorkspaceSession(
  sessionId: string,
  workspaceRoot?: string | null,
): ChatSessionSummary[] {
  const root = workspaceRoot ?? getWorkspaceRoot();
  if (!root || !fs.existsSync(root)) return [];
  const next = readSessions(root).filter((s) => s.id !== sessionId);
  writeSessions(root, next);
  return listWorkspaceSessions(root);
}
