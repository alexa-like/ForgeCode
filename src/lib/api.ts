interface TauriInternals {
  invoke: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternals;
  }
}

let cachedApiBase = '';
let bridgeReadyPromise: Promise<string> | null = null;

export function isTauriDesktop(): boolean {
  return typeof window !== 'undefined' && Boolean(window.__TAURI_INTERNALS__?.invoke);
}

export function getApiBase(): string {
  return cachedApiBase;
}

export async function initApiBridge(): Promise<string> {
  if (!isTauriDesktop()) {
    cachedApiBase = '';
    return '';
  }
  if (cachedApiBase) {
    return cachedApiBase;
  }
  if (!bridgeReadyPromise) {
    bridgeReadyPromise = window
      .__TAURI_INTERNALS__!.invoke<string>('get_backend_url')
      .then((url) => {
        cachedApiBase = (url || '').replace(/\/+$/, '');
        return cachedApiBase;
      })
      .catch(() => '');
  }
  return bridgeReadyPromise;
}

export async function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  const base = await initApiBridge();
  return fetch(`${base}${path}`, init);
}

export async function pickNativeWorkspaceFolder(): Promise<string | null> {
  if (!isTauriDesktop()) {
    return null;
  }
  try {
    const selected = await window.__TAURI_INTERNALS__!.invoke<string | null>(
      'pick_workspace_folder',
    );
    return selected || null;
  } catch {
    return null;
  }
}
