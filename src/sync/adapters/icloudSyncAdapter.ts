/**
 * iCloud Drive Sync Adapter (Apple Ecosystem: Mac · iPad · iPhone + iCloud for Windows).
 *
 * - On Mac & Windows Desktop: automatically connects to the system iCloud Drive
 *   `MaliPDF` container (`iCloud~com~maliyildirimtr~malipdf/Documents`) via Electron IPC.
 * - On iPadOS / iOS: talks directly to the native Apple Ubiquity Container
 *   (`iCloud.com.maliyildirimtr.malipdf/Documents`) via `MaliPDFiCloudBridge`.
 *   Without that bridge (older shell) iCloud is reported UNAVAILABLE: the
 *   app's local Documents folder must never be used as the "remote", or cloud
 *   docs would overwrite/delete local ones while the UI says "synced".
 */

import { base64ToBytes, bytesToBase64, isIpadApp, isIphoneDevice } from '../../platform/native';
import { useSyncStore } from '../../store/syncStore';
import {
  LEGACY_MANIFEST_NAME,
  deviceManifestFileName,
  isManifestFileName,
  mergeSyncManifests,
  parseSyncManifest,
  type RemoteFileEntry,
  type SyncAdapter,
  type SyncManifest,
} from '../syncTypes';
const noBridgeMessage = () =>
  isIphoneDevice()
    ? 'iCloud Drive sync needs the latest MaliPDF app on this iPhone. Please update the app.'
    : 'iCloud Drive sync needs the latest MaliPDF app on this iPad. Please update the app.';
const icloudOffMessage = () =>
  isIphoneDevice()
    ? 'iCloud Drive is turned off on this iPhone. Enable iCloud Drive in Settings › Apple Account › iCloud.'
    : 'iCloud Drive is turned off on this iPad. Enable iCloud Drive in Settings › Apple Account › iCloud.';
const icloudAppDisabledMessage = () =>
  isIphoneDevice()
    ? 'MaliPDF iCloud Drive permission is off on this iPhone. Enable MaliPDF in Settings › Apple Account › iCloud › Drive › Apps Syncing to iCloud Drive.'
    : 'MaliPDF iCloud Drive permission is off on this iPad. Enable MaliPDF in Settings › Apple Account › iCloud › Drive › Apps Syncing to iCloud Drive.';

interface NativeICloudReply {
  id: string;
  ok: boolean;
  available?: boolean;
  hasIdentityToken?: boolean;
  diskCount?: number;
  queryCount?: number;
  gatherDone?: boolean;
  reason?: string;
  files?: RemoteFileEntry[];
  data?: string | null;
  error?: string;
}

type WebKitWindow = Window & {
  webkit?: {
    messageHandlers?: {
      malipdfICloud?: { postMessage: (msg: Record<string, unknown>) => void };
    };
  };
  __malipdfICloudResolve?: (reply: NativeICloudReply) => void;
};

let nextReqId = 1;
const pendingNative = new Map<string, { resolve: (r: NativeICloudReply) => void; reject: (e: Error) => void }>();

function hasNativeICloudBridge(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean((window as WebKitWindow).webkit?.messageHandlers?.malipdfICloud);
}

async function ensureNativeICloudBridge(): Promise<boolean> {
  if (hasNativeICloudBridge()) return true;
  if (typeof window === 'undefined') return false;
  const isTest = Boolean(
    (globalThis as { process?: { env?: { VITEST?: string; NODE_ENV?: string } } }).process?.env?.VITEST
    || (typeof import.meta !== 'undefined' && (import.meta as { env?: { MODE?: string } }).env?.MODE === 'test'),
  );
  if (isTest) return false;
  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setTimeout(r, 120));
    if (hasNativeICloudBridge()) return true;
  }
  return hasNativeICloudBridge();
}

async function callNativeICloud(op: string, extra?: Record<string, unknown>): Promise<NativeICloudReply> {
  await ensureNativeICloudBridge();
  const win = window as WebKitWindow;
  const handler = win.webkit?.messageHandlers?.malipdfICloud;
  if (!handler) {
    useSyncStore.getState().setDiagnostics({
      bridgeReady: false,
      available: false,
      reason: 'no_bridge',
      checkedAt: Date.now(),
    });
    return Promise.reject(new Error(noBridgeMessage()));
  }
  if (!win.__malipdfICloudResolve) {
    win.__malipdfICloudResolve = (reply: NativeICloudReply) => {
      const entry = pendingNative.get(reply.id);
      if (!entry) return;
      pendingNative.delete(reply.id);
      if (reply.ok) entry.resolve(reply);
      else entry.reject(new Error(reply.error || 'iCloud operation failed.'));
    };
  }
  const id = `ic_${Date.now()}_${nextReqId++}`;
  return new Promise<NativeICloudReply>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (pendingNative.delete(id)) reject(new Error('iCloud request timed out.'));
    }, 45000);
    pendingNative.set(id, {
      resolve: (r) => { clearTimeout(timer); resolve(r); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    handler.postMessage({ id, op, ...extra });
  });
}

function recordNativeStatusDiagnostics(res: NativeICloudReply): void {
  useSyncStore.getState().setDiagnostics({
    bridgeReady: true,
    available: Boolean(res.available),
    hasIdentityToken: res.hasIdentityToken,
    diskCount: res.diskCount,
    queryCount: res.queryCount,
    gatherDone: res.gatherDone,
    reason: res.reason,
    checkedAt: Date.now(),
  });
}

/** Another device's library index is still downloading from iCloud; the sync retries later. */
export class ICloudStillDownloadingError extends Error {
  constructor(readonly pendingNames: readonly string[]) {
    super('iCloud is still downloading your library from your other devices. Folders and documents appear as soon as it finishes.');
    this.name = 'ICloudStillDownloadingError';
  }
}

export class ICloudSyncAdapter implements SyncAdapter {
  readonly id = 'icloud' as const;

  private async resolveDesktopICloudPath(): Promise<string | null> {
    if (!window.electronAPI?.syncDetectCloudFolders) return null;
    const detected = await window.electronAPI.syncDetectCloudFolders();
    return detected.find((d) => d.id === 'icloud')?.path ?? null;
  }

  private async desktopFolder(): Promise<string> {
    // Always check live detected iCloud path first when available so macOS
    // automatically upgrades from a fallback CloudDocs path to the real
    // iCloud~com~maliyildirimtr~malipdf/Documents container shared with iPad & iPhone.
    const liveDetected = await this.resolveDesktopICloudPath();
    const saved = useSyncStore.getState().folderPath;
    const folder = liveDetected ?? saved;
    if (!folder || !window.electronAPI?.syncReadFile) throw new Error('iCloud Drive folder not found.');
    if (liveDetected && liveDetected !== saved) {
      useSyncStore.getState().setFolderPath(liveDetected);
    }
    return folder;
  }

  async isAvailable(): Promise<boolean> {
    if (isIpadApp()) {
      if (!(await ensureNativeICloudBridge())) {
        useSyncStore.getState().setDiagnostics({
          bridgeReady: false,
          available: false,
          reason: 'no_bridge',
          checkedAt: Date.now(),
        });
        return false;
      }
      try {
        const res = await callNativeICloud('status');
        recordNativeStatusDiagnostics(res);
        return Boolean(res.available);
      } catch {
        return false;
      }
    }
    if (await this.resolveDesktopICloudPath()) return true;
    // In the Mac App Store sandbox, ~/Library/Mobile Documents requires a one-time user folder selection.
    return Boolean(useSyncStore.getState().folderPath || window.electronAPI?.platform === 'darwin');
  }

  async isConnected(): Promise<boolean> {
    if (isIpadApp()) return this.isAvailable();
    const path = (await this.resolveDesktopICloudPath()) ?? useSyncStore.getState().folderPath;
    return Boolean(path);
  }

  async connect(): Promise<boolean> {
    if (isIpadApp()) {
      if (!(await ensureNativeICloudBridge())) throw new Error(noBridgeMessage());
      const res = await callNativeICloud('status');
      recordNativeStatusDiagnostics(res);
      if (!res.available) {
        if (res.reason === 'container_disabled' || res.hasIdentityToken === true) {
          throw new Error(icloudAppDisabledMessage());
        }
        throw new Error(icloudOffMessage());
      }
      return true;
    }
    let icloudPath = await this.resolveDesktopICloudPath();
    if (!icloudPath && window.electronAPI?.platform === 'darwin') {
      icloudPath = useSyncStore.getState().folderPath
        ?? (await window.electronAPI.chooseFolder?.('Choose your iCloud Drive › MaliPDF folder'))
        ?? null;
    }
    if (!icloudPath || !window.electronAPI?.syncActivateFolder) return false;
    const activated = await window.electronAPI.syncActivateFolder(icloudPath);
    useSyncStore.getState().setFolderPath(activated);
    return true;
  }

  async disconnect(): Promise<void> {
    // Keep local files untouched on disconnect
  }

  private async listAllEntries(): Promise<RemoteFileEntry[]> {
    if (isIpadApp()) {
      const res = await callNativeICloud('list');
      return res.files ?? [];
    }
    const folder = await this.desktopFolder();
    await window.electronAPI.syncActivateFolder!(folder);
    if (!window.electronAPI?.syncList) throw new Error('iCloud Drive folder not found.');
    return await window.electronAPI.syncList(folder);
  }

  private async readRawFile(name: string): Promise<Uint8Array | null> {
    if (isIpadApp()) {
      const res = await callNativeICloud('read', { name });
      return res.data == null ? null : base64ToBytes(res.data);
    }
    const folder = await this.desktopFolder();
    const buf = await window.electronAPI.syncReadFile!(folder, name);
    return buf ? new Uint8Array(buf) : null;
  }

  /**
   * null ONLY when no manifest exists yet; bridge/IPC/download failures throw.
   *
   * Every device's index must be read before syncing. On a newly set-up device
   * (e.g. an iPhone) the other devices' indexes are often still iCloud
   * placeholders: syncing with only part of the library would show no folders
   * here and could send stale records back to the other devices. So a listed
   * index that cannot be read yet stops this sync; the iCloud change event and
   * the periodic sync retry once it has downloaded.
   */
  async readManifest(): Promise<SyncManifest | null> {
    const entries = await this.listAllEntries();
    const listedNames = entries.map((e) => e.name).filter(isManifestFileName);
    const listed = new Set(listedNames.map((n) => n.toLowerCase()));
    const hasPerDevice = listedNames.some((n) => n.toLowerCase() !== LEGACY_MANIFEST_NAME);
    const manifestNames = Array.from(new Set([...listedNames, LEGACY_MANIFEST_NAME]));

    const manifests: SyncManifest[] = [];
    const pending: string[] = [];
    for (const name of manifestNames) {
      const isLegacy = name.toLowerCase() === LEGACY_MANIFEST_NAME;
      let bytes: Uint8Array | null;
      try {
        bytes = await this.readRawFile(name);
      } catch (err) {
        // The retired legacy index never blocks the per-device ones.
        if (isLegacy && hasPerDevice) continue;
        pending.push(name);
        if (!(err instanceof Error) || !/download/i.test(err.message)) {
          console.warn(`[MaliPDF] iCloud: could not read ${name}:`, err);
        }
        continue;
      }
      if (!bytes) {
        // Listed by iCloud but not readable yet: still arriving.
        if (listed.has(name.toLowerCase()) && !(isLegacy && hasPerDevice)) pending.push(name);
        continue;
      }
      try {
        manifests.push(parseSyncManifest(bytes));
      } catch (err) {
        // The retired legacy index never blocks the per-device ones.
        if (isLegacy && hasPerDevice) continue;
        // A damaged index stops the sync: treating it as missing would overwrite
        // newer files. Its device rewrites it (atomically) on its next sync.
        throw err;
      }
    }
    if (pending.length > 0) {
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        setTimeout(() => window.dispatchEvent(new CustomEvent('malipdf:icloud-changed')), 4000);
      }
      throw new ICloudStillDownloadingError(pending);
    }
    return mergeSyncManifests(manifests);
  }

  async writeManifest(manifest: SyncManifest): Promise<void> {
    const targetName = deviceManifestFileName(manifest.deviceId);
    const enc = new TextEncoder().encode(JSON.stringify(manifest, null, 2));
    if (isIpadApp()) {
      await callNativeICloud('write', { name: targetName, data: bytesToBase64(enc) });
      return;
    }
    const folder = await this.desktopFolder();
    await window.electronAPI.syncActivateFolder!(folder);
    await window.electronAPI.syncWriteFile!(folder, targetName, enc.buffer.slice(enc.byteOffset, enc.byteOffset + enc.byteLength));
  }

  async readPdf(remoteName: string): Promise<Uint8Array | null> {
    if (isIpadApp()) {
      const res = await callNativeICloud('read', { name: remoteName });
      return res.data ? base64ToBytes(res.data) : null;
    }
    const folder = await this.desktopFolder();
    const buf = await window.electronAPI.syncReadFile!(folder, remoteName);
    return buf ? new Uint8Array(buf) : null;
  }

  async writePdf(remoteName: string, bytes: Uint8Array): Promise<void> {
    if (isIpadApp()) {
      await callNativeICloud('write', { name: remoteName, data: bytesToBase64(bytes) });
      return;
    }
    const folder = await this.desktopFolder();
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    await window.electronAPI.syncWriteFile!(folder, remoteName, ab);
  }

  async deletePdf(remoteName: string): Promise<void> {
    if (isIpadApp()) {
      if (!hasNativeICloudBridge()) throw new Error(noBridgeMessage());
      await callNativeICloud('delete', { name: remoteName }).catch(() => undefined);
      return;
    }
    const folder = await this.desktopFolder();
    if (!window.electronAPI?.syncDeleteFile) return;
    await window.electronAPI.syncDeleteFile(folder, remoteName);
  }

  async listRemotePdfs(): Promise<RemoteFileEntry[]> {
    const entries = await this.listAllEntries();
    return entries.filter((e) => /\.pdf$/i.test(e.name));
  }
}
