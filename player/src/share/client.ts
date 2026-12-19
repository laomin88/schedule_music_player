import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { App } from '@capacitor/app';
import type { Meta, Pending, Phase } from './contracts';
import { checkedUrl, platformFor, resolveShare, ShareResolveError } from './resolver';

type Download = { file: string; bytes: number; blob?: Blob };
type Stored = Meta & Download & { duration: number; video: boolean };
export type Item = Omit<Stored, 'blob'> & { src: string };
type Hop = { redirect: string } | { html: string } | Download;

interface Bridge {
  pending(): Promise<{ items: Pending[] }>;
  ack(options: { id: string }): Promise<void>;
  request(options: { id: string; url: string; media: boolean }): Promise<Hop>;
  cancel(options: { id: string }): Promise<void>;
  adopt(options: { id: string }): Promise<Download>;
  files(): Promise<{ root: string; names: string[] }>;
  drop(options: { file: string }): Promise<void>;
  addListener(event: 'shareReady', listener: () => void): Promise<PluginListenerHandle>;
}

const native = Capacitor.isNativePlatform();
const bridge = registerPlugin<Bridge>('ShareImport');
let directory = '';
let database: Promise<IDBDatabase> | undefined;

function open() {
  return database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('tingyu-shares', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('media', { keyPath: 'key' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// Wait for transaction commit, not just the individual request, to catch quota failures.
async function store<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await open();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction('media', mode);
    const request = action(tx.objectStore('media'));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
  });
}

function source({ file, blob }: Download) {
  return blob ? URL.createObjectURL(blob) : Capacitor.convertFileSrc(directory + file);
}

function playable(record: Stored): Item {
  const { blob, ...meta } = record;
  return { ...meta, src: source(record) };
}

export async function listImports(): Promise<Item[]> {
  const rows: Stored[] = await store('readonly', table => table.getAll());
  if (!native) return rows.map(playable);
  // The iOS container's absolute path can change. Only persist names relative to the current root.
  const { root, names } = await bridge.files();
  directory = root;
  const referenced = new Set(rows.map(row => row.file));
  for (const file of names) {
    if (!referenced.has(file)) await bridge.drop({ file }).catch(() => {});
  }
  const present = new Set(names);
  for (const row of rows) {
    if (!present.has(row.file)) await store('readwrite', table => table.delete(row.key));
  }
  return rows.filter(row => present.has(row.file)).map(playable);
}

export async function removeImport(key: string) {
  if (native) {
    const row: Stored | undefined = await store('readonly', table => table.get(key));
    if (row) await bridge.drop({ file: row.file });
  }
  await store('readwrite', table => table.delete(key));
}

async function webRequest(url: string, media: boolean, signal: AbortSignal): Promise<Hop> {
  const fnos = document.documentElement.hasAttribute('data-fnos');
  const res = await fetch(fnos ? '/app/tingyu/share' : '/api/share', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(fnos ? { 'X-Tingyu': '1' } : {}) },
    body: JSON.stringify({ url, media }), credentials: fnos ? 'same-origin' : 'omit', signal,
  });
  const type = res.headers.get('content-type') ?? '';
  if (res.status === 404 || res.status === 405 || type.includes('text/html')) {
    throw new Error('此预览未启用分享下载，请在听屿手机应用中导入。');
  }
  if (res.status === 413) throw new Error('资源过大，单个音视频最多 200 MB。');
  if (!res.ok) throw new Error('暂时无法访问此作品，请检查网络或换一个公开链接。');
  if (type.includes('application/json')) return res.json();
  if (!media) return { html: await res.text() };
  const data = await res.blob();
  const blob = data.slice(0, data.size, res.headers.get('x-media-type') ?? '');
  return { file: '', blob, bytes: blob.size };
}

let requestSequence = 0;

async function nativeRequest(url: string, media: boolean, signal: AbortSignal) {
  const id = String(++requestSequence);
  const cancel = () => { void bridge.cancel({ id }).catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return await bridge.request({ url, media, id });
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

async function download(raw: string, media: boolean, signal: AbortSignal) {
  let url = checkedUrl(raw, media);
  const platform = platformFor(url, media);
  for (let i = 0; i <= 6; i++) {
    if (signal.aborted) throw new Error('已取消');
    const response = native ? await nativeRequest(url.href, media, signal)
      : await webRequest(url.href, media, signal);
    if (!('redirect' in response)) return { url: url.href, response };
    url = checkedUrl(new URL(response.redirect, url).href, media, platform);
  }
  throw new Error('分享链接跳转过多，请重新复制链接。');
}

function measure(src: string) {
  return new Promise<{ video: boolean; duration: number }>((resolve, reject) => {
    const player = document.createElement('video');
    player.preload = 'metadata';
    player.muted = true;
    player.playsInline = true;
    const finish = () => {
      clearTimeout(timer);
      player.onloadedmetadata = player.onerror = null;
      if (Number.isFinite(player.duration) && player.duration > 0) {
        resolve({ video: player.videoWidth > 0, duration: player.duration });
      } else reject(new Error('文件无法播放，请换一个公开的音视频作品。'));
      player.removeAttribute('src');
      player.load();
    };
    const timer = setTimeout(finish, 15000);
    player.onloadedmetadata = player.onerror = finish;
    player.src = src;
  });
}

export async function importShare(input: Pending, phase: (p: Phase) => void, signal: AbortSignal, title?: string): Promise<Item> {
  if (input.error) throw new Error(input.error);
  phase('resolving');
  const { candidates, ...meta } = input.fileId ? {
    key: 'file:' + input.id, platform: 'file' as const, title: input.name || '分享文件', candidates: [],
  } : await resolveShare(input.text || '', async raw => {
    const { url, response } = await download(raw, false, signal);
    if (!('html' in response)) throw new ShareResolveError('无法读取作品页面。', 'NO_MEDIA');
    return { url, html: response.html };
  });
  const existing: Stored | undefined = await store('readonly', table => table.get(meta.key));
  if (existing) return playable(existing);
  if (native && !directory) directory = (await bridge.files()).root;
  if (title?.trim()) meta.title = title.trim();
  let error = new Error('无法下载，请重新分享或检查网络。');
  for (const candidate of input.fileId ? [null] : candidates.slice(0, 6)) {
    phase('downloading');
    let data: Download | undefined;
    let src = '';
    let saving = false;
    try {
      const result = candidate ? (await download(candidate.url, true, signal)).response
        : await bridge.adopt({ id: input.id });
      if (!('file' in result)) throw error;
      data = result;
      if (signal.aborted || !data.bytes) throw error;
      src = source(data);
      const details = await measure(src);
      if (signal.aborted) throw error;
      phase('saving');
      saving = true;
      await store('readwrite', table => table.put({ ...data, ...meta, ...details }));
      return { ...meta, ...details, src, file: data.file, bytes: data.bytes };
    } catch (reason) {
      if (data?.file) await bridge.drop({ file: data.file }).catch(() => {});
      if (src.startsWith('blob:')) URL.revokeObjectURL(src);
      if (signal.aborted) throw new Error('已取消');
      if (saving) throw new Error('本机保存失败，请检查剩余空间。');
      if (reason instanceof Error && /[一-龥]/.test(reason.message)) error = reason;
    }
  }
  throw error;
}

export async function ackShare(id: string) {
  if (native) await bridge.ack({ id });
}

export function watchShares(receive: (item: Pending) => void, onError: () => void) {
  if (!native) return () => {};
  let stopped = false;
  const seen = new Set<string>();
  const scan = async () => {
    try {
      const { items } = await bridge.pending();
      for (const item of items) {
        if (stopped || seen.has(item.id)) continue;
        seen.add(item.id);
        receive(item);
      }
    } catch { if (!stopped) onError(); }
  };
  const listeners = [bridge.addListener('shareReady', scan), App.addListener('resume', scan)];
  void Promise.all(listeners).then(scan).catch(onError);
  return () => {
    stopped = true;
    for (const listener of listeners) void listener.then(handle => handle.remove()).catch(() => {});
  };
}
