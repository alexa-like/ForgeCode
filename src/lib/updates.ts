import { isTauriDesktop } from './api';
import type { AppUpdateInfo } from '../types/ide';

const ALLOWED_GITHUB_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);

const DEFAULT_RELEASES_URL = 'https://github.com/alexa-like/ForgeCode/releases';

export function isSafeGitHubUrl(rawUrl?: string | null): rawUrl is string {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    return ALLOWED_GITHUB_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function getSafeReleasePageUrl(updateInfo: AppUpdateInfo | null): string {
  if (updateInfo?.releaseUrl && isSafeGitHubUrl(updateInfo.releaseUrl)) {
    return updateInfo.releaseUrl;
  }
  const repo = updateInfo?.repo?.trim();
  if (repo && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) && !repo.includes('..')) {
    return `https://github.com/${repo}/releases`;
  }
  return DEFAULT_RELEASES_URL;
}

export function getDirectInstallerHref(updateInfo: AppUpdateInfo | null): string | null {
  const rawDownload = updateInfo?.downloadUrl;
  if (!isSafeGitHubUrl(rawDownload)) return null;
  if (!isTauriDesktop()) {
    const params = new URLSearchParams({ url: rawDownload });
    if (updateInfo?.assetName) {
      params.set('name', updateInfo.assetName);
    }
    return `/api/app/update-download?${params.toString()}`;
  }
  return rawDownload;
}

export function triggerDirectUpdateDownload(updateInfo: AppUpdateInfo | null): boolean {
  const href = getDirectInstallerHref(updateInfo);
  if (!href || typeof document === 'undefined') return false;
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.download = updateInfo?.assetName || 'ForgeCode-Setup.exe';
  anchor.rel = 'noopener noreferrer';
  if (isTauriDesktop()) {
    anchor.target = '_blank';
  }
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  return true;
}

export function formatAssetSize(bytes?: number): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) {
    return null;
  }
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  const kb = bytes / 1024;
  return `${Math.max(1, Math.round(kb))} KB`;
}
