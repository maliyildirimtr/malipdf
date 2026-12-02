import { afterEach, describe, expect, it, vi } from 'vitest';
import { FolderSyncAdapter } from '../adapters/folderSyncAdapter';
import { ICloudSyncAdapter } from '../adapters/icloudSyncAdapter';
import { GoogleDriveSyncAdapter } from '../adapters/googleDriveSyncAdapter';
import { useSyncStore } from '../../store/syncStore';

const g = globalThis as unknown as { window?: any };

function bytes(text: string): ArrayBuffer {
  const e = new TextEncoder().encode(text);
  return e.buffer.slice(e.byteOffset, e.byteOffset + e.byteLength);
}

function desktopWindow(readFile: (folder: string, name: string) => Promise<ArrayBuffer | null>) {
  g.window = {
    electronAPI: {
      syncList: async () => [],
      syncReadFile: readFile,
      syncWriteFile: async () => true,
      syncDeleteFile: async () => true,
      syncActivateFolder: async (f: string) => f,
    },
  };
}

afterEach(() => {
  delete g.window;
  vi.unstubAllGlobals();
  useSyncStore.setState({ folderPath: null });
});

describe('manifest read failures are not "no manifest"', () => {
  it('folder adapter: missing manifest -> null', async () => {
    desktopWindow(async () => null);
    useSyncStore.setState({ folderPath: '/sync' });
    expect(await new FolderSyncAdapter().readManifest()).toBeNull();
  });

  it('folder adapter: IPC error, broken JSON or unknown version -> throws', async () => {
    useSyncStore.setState({ folderPath: '/sync' });
    desktopWindow(async () => { throw new Error('EIO'); });
    await expect(new FolderSyncAdapter().readManifest()).rejects.toThrow();
    desktopWindow(async () => bytes('{"version":1,"items":['));
    await expect(new FolderSyncAdapter().readManifest()).rejects.toThrow();
    desktopWindow(async () => bytes('{"version":2}'));
    await expect(new FolderSyncAdapter().readManifest()).rejects.toThrow();
  });

  it('folder adapter: no folder configured -> throws', async () => {
    desktopWindow(async () => null);
    await expect(new FolderSyncAdapter().readManifest()).rejects.toThrow();
  });

  it('desktop iCloud adapter: broken JSON -> throws', async () => {
    desktopWindow(async () => bytes('not json'));
    useSyncStore.setState({ folderPath: '/icloud' });
    await expect(new ICloudSyncAdapter().readManifest()).rejects.toThrow();
  });

  it('Google Drive adapter: non-OK download -> throws', async () => {
    useSyncStore.setState({ googleAccessToken: 't', googleTokenExpiresAt: Date.now() + 3_600_000, googleRootFolderId: 'root' });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('alt=media')) return new Response('oops', { status: 500 });
      return new Response(JSON.stringify({ files: [{ id: 'm', name: 'library-sync.json' }] }), { status: 200 });
    }));
    await expect(new GoogleDriveSyncAdapter().readManifest()).rejects.toThrow();
  });
});

describe('iPad iCloud adapter', () => {
  function ipadWindow(bridge?: (msg: Record<string, unknown>) => void) {
    g.window = {
      Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios' },
      webkit: bridge ? { messageHandlers: { malipdfICloud: { postMessage: bridge } } } : undefined,
    };
  }

  it('without the native bridge it is unavailable and never touches the local Documents folder', async () => {
    const nativePromise = vi.fn(async () => ({ data: '{"version":1,"folders":[],"items":[]}', files: [] }));
    ipadWindow();
    g.window.Capacitor.nativePromise = nativePromise;
    const a = new ICloudSyncAdapter();
    expect(await a.isAvailable()).toBe(false);
    expect(await a.isConnected()).toBe(false);
    await expect(a.connect()).rejects.toThrow(/iCloud/);
    await expect(a.readManifest()).rejects.toThrow();
    await expect(a.listRemotePdfs()).rejects.toThrow();
    await expect(a.writePdf('x.pdf', new Uint8Array([1]))).rejects.toThrow();
    expect(nativePromise).not.toHaveBeenCalled();
  });

  it('bridge errors on manifest read or list are thrown, not treated as empty', async () => {
    ipadWindow((msg) => {
      setTimeout(() => g.window.__malipdfICloudResolve({ id: msg.id, ok: false, error: 'not downloaded yet' }), 0);
    });
    const a = new ICloudSyncAdapter();
    await expect(a.readManifest()).rejects.toThrow(/not downloaded/);
    await expect(a.listRemotePdfs()).rejects.toThrow(/not downloaded/);
  });

  it('distinguishes disabled MaliPDF app permission from disabled iCloud Drive and records diagnostics', async () => {
    ipadWindow((msg) => {
      setTimeout(() => g.window.__malipdfICloudResolve({
        id: msg.id,
        ok: true,
        available: false,
        hasIdentityToken: true,
        diskCount: 0,
        queryCount: 0,
        gatherDone: false,
        reason: 'container_disabled',
      }), 0);
    });
    const a = new ICloudSyncAdapter();
    await expect(a.connect()).rejects.toThrow(/Apps Syncing to iCloud Drive/);
    expect(useSyncStore.getState().lastDiagnostics).toMatchObject({
      bridgeReady: true,
      hasIdentityToken: true,
      available: false,
      reason: 'container_disabled',
    });
  });

  it('waits instead of syncing a partial library while another device manifest is still downloading', async () => {
    const manifestA = JSON.stringify({
      version: 1,
      updatedAt: 1000,
      deviceId: 'dev-mac',
      folders: [{ id: 'f1', name: 'Dersler', color: 'blue', parentId: null, scope: 'cloud', favorite: false, createdAt: 900, updatedAt: 900 }],
      items: [],
    });
    const base64A = Buffer.from(manifestA, 'utf8').toString('base64');
    ipadWindow((msg) => {
      setTimeout(() => {
        if (msg.op === 'list') {
          g.window.__malipdfICloudResolve({
            id: msg.id,
            ok: true,
            files: [
              { name: 'sync-device-dev-mac.json', size: manifestA.length, updatedAt: 1000 },
              { name: 'sync-device-dev-ipad.json', size: 100, updatedAt: 1001 },
            ],
          });
        } else if (msg.op === 'read' && msg.name === 'sync-device-dev-mac.json') {
          g.window.__malipdfICloudResolve({ id: msg.id, ok: true, data: base64A });
        } else if (msg.op === 'read' && msg.name === 'sync-device-dev-ipad.json') {
          g.window.__malipdfICloudResolve({ id: msg.id, ok: false, error: 'iCloud is still downloading sync-device-dev-ipad.json.' });
        } else {
          g.window.__malipdfICloudResolve({ id: msg.id, ok: true, data: null });
        }
      }, 0);
    });
    const a = new ICloudSyncAdapter();
    // Syncing with only the Mac's index would hide the iPad's folders on this
    // device and could push stale records back: the sync must wait.
    await expect(a.readManifest()).rejects.toThrow(/still downloading/i);
  });

  it('merges every device manifest once all of them have downloaded', async () => {
    const make = (deviceId: string, folder: string) => Buffer.from(JSON.stringify({
      version: 1,
      updatedAt: 1000,
      deviceId,
      folders: [{ id: `f-${deviceId}`, name: folder, color: 'blue', parentId: null, scope: 'cloud', favorite: false, createdAt: 900, updatedAt: 900 }],
      items: [],
    }), 'utf8').toString('base64');
    const data: Record<string, string> = {
      'sync-device-dev-mac.json': make('dev-mac', 'Dersler'),
      'sync-device-dev-ipad.json': make('dev-ipad', 'Lab'),
    };
    ipadWindow((msg) => {
      setTimeout(() => {
        if (msg.op === 'list') {
          g.window.__malipdfICloudResolve({
            id: msg.id,
            ok: true,
            files: Object.keys(data).map((name) => ({ name, size: 100, updatedAt: 1000 })),
          });
        } else if (msg.op === 'read') {
          g.window.__malipdfICloudResolve({ id: msg.id, ok: true, data: data[msg.name as string] ?? null });
        }
      }, 0);
    });
    const merged = await new ICloudSyncAdapter().readManifest();
    expect(merged?.folders.map((f) => f.name).sort()).toEqual(['Dersler', 'Lab']);
  });
});
