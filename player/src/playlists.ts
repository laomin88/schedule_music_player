/**
 * 自定义歌单的纯数据逻辑：名称校验、存储读取与最小化持久化。
 *
 * 媒体库本身不做持久化；这里只为「歌单涉及的、刷新后仍可恢复的 HTTP 直链」
 * 保存最小信息。内置演示曲目用稳定 ID 引用；本地 blob: 与真实百度会话仅本次
 * 有效，不写入存储，读取时自然被过滤。
 */

export interface Playlist {
  id: string;
  name: string;
  trackIds: string[];
}

/** 可恢复直链的最小记录；kind 固定为 http，恢复时补齐波形等展示字段。 */
export interface PersistedTrack {
  id: string;
  title: string;
  artist: string;
  sourceLabel: string;
  src: string;
  duration: number;
  video: boolean;
}

export interface PlaylistStore {
  version: number;
  playlists: Playlist[];
  tracks: PersistedTrack[];
}

export const PLAYLIST_STORAGE_KEY = "tingyu.playlists.v1";
export const PLAYLIST_STORAGE_VERSION = 1;
export const MAX_PLAYLIST_NAME = 60;

export function normalizePlaylistName(raw: string): string {
  return raw.trim();
}

/** 返回空字符串表示通过；否则为中文错误提示。 */
export function validatePlaylistName(
  raw: string,
  playlists: Playlist[],
  excludeId?: string,
): string {
  const name = normalizePlaylistName(raw);
  if (!name) return "请输入歌单名称";
  if (name.length > MAX_PLAYLIST_NAME) return `歌单名称最多 ${MAX_PLAYLIST_NAME} 个字符`;
  if (playlists.some((playlist) => playlist.id !== excludeId && playlist.name === name)) {
    return "已有同名歌单，请换一个名称";
  }
  return "";
}

export function createPlaylistId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `pl-${crypto.randomUUID()}`;
    }
  } catch {
    /* 老内核可能禁用 randomUUID，退回时间戳 + 随机串 */
  }
  return `pl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 保守的可恢复直链判定：只接受 HTTP(S)，原生仅 HTTPS；跳过带用户密码、
 * 查询参数或片段的地址，避免把可能含签名/凭证的链接写入本地存储。
 */
export function isPersistablePlaylistUrl(raw: string, native: boolean): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  if (native && url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  if (url.search || url.hash) return false;
  return true;
}

/** 仅 HTTP 直链可持久化；本地文件、百度网盘和内置演示不在这里保存。 */
export function toPersistedTrack(
  track: {
    id: string;
    title: string;
    artist: string;
    sourceLabel: string;
    kind: string;
    src: string;
    duration: number;
    video?: boolean;
  },
  native: boolean,
): PersistedTrack | null {
  if (track.kind !== "http") return null;
  if (!isPersistablePlaylistUrl(track.src, native)) return null;
  return {
    id: track.id,
    title: track.title,
    artist: track.artist,
    sourceLabel: track.sourceLabel,
    src: track.src,
    duration: Number.isFinite(track.duration) && track.duration > 0 ? track.duration : 0,
    video: Boolean(track.video),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * 校验并归一化读取结构：
 * - 只接受当前版本；
 * - 歌单与直链记录都校验字段类型；
 * - 歌单 ID、歌单名称、曲目 ID 去重；
 * - 直链按原生/网页协议与敏感参数规则过滤；
 * - 只保留确实被歌单引用的直链记录。
 */
export function readPlaylistStore(
  raw: string | null,
  native: boolean,
): { playlists: Playlist[]; tracks: PersistedTrack[] } {
  const empty = { playlists: [] as Playlist[], tracks: [] as PersistedTrack[] };
  if (!raw) return empty;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return empty;
  }
  if (!isRecord(parsed) || parsed.version !== PLAYLIST_STORAGE_VERSION) return empty;

  const tracks: PersistedTrack[] = [];
  const trackIds = new Set<string>();
  if (Array.isArray(parsed.tracks)) {
    for (const item of parsed.tracks) {
      if (!isRecord(item)) continue;
      const id = readString(item.id);
      const src = readString(item.src);
      const title = readString(item.title);
      if (!id || !src || !title || trackIds.has(id)) continue;
      if (!isPersistablePlaylistUrl(src, native)) continue;
      const rawDuration = typeof item.duration === "number" ? item.duration : 0;
      tracks.push({
        id,
        title: title.slice(0, 200),
        artist: readString(item.artist).slice(0, 120) || "HTTP 链接",
        sourceLabel: readString(item.sourceLabel).slice(0, 80) || "HTTP 直链",
        src,
        duration: Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : 0,
        video: item.video === true,
      });
      trackIds.add(id);
    }
  }

  const playlists: Playlist[] = [];
  const playlistIds = new Set<string>();
  const playlistNames = new Set<string>();
  if (Array.isArray(parsed.playlists)) {
    for (const item of parsed.playlists) {
      if (!isRecord(item)) continue;
      const id = readString(item.id);
      const name = normalizePlaylistName(readString(item.name)).slice(0, MAX_PLAYLIST_NAME);
      if (!id || !name || playlistIds.has(id) || playlistNames.has(name)) continue;

      const ids: string[] = [];
      const seen = new Set<string>();
      if (Array.isArray(item.trackIds)) {
        for (const value of item.trackIds) {
          const trackId = readString(value);
          if (!trackId || seen.has(trackId)) continue;
          seen.add(trackId);
          ids.push(trackId);
        }
      }

      playlistIds.add(id);
      playlistNames.add(name);
      playlists.push({ id, name, trackIds: ids });
    }
  }

  const referenced = new Set<string>();
  playlists.forEach((playlist) => playlist.trackIds.forEach((id) => referenced.add(id)));
  return { playlists, tracks: tracks.filter((track) => referenced.has(track.id)) };
}

export function readPlaylistRaw(): string | null {
  try {
    return window.localStorage.getItem(PLAYLIST_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function serializePlaylistStore(
  playlists: Playlist[],
  tracks: PersistedTrack[],
): string {
  const store: PlaylistStore = {
    version: PLAYLIST_STORAGE_VERSION,
    playlists,
    tracks,
  };
  return JSON.stringify(store);
}

export function writePlaylistRaw(raw: string): boolean {
  try {
    window.localStorage.setItem(PLAYLIST_STORAGE_KEY, raw);
    return true;
  } catch {
    return false;
  }
}

/**
 * True when the stored payload is valid JSON but not our current version/shape.
 * A malformed (unparseable) value is treated as recoverable corruption instead.
 */
export function isForeignPlaylistStore(raw: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  return !isRecord(parsed) || parsed.version !== PLAYLIST_STORAGE_VERSION;
}

/** True when the track can survive a refresh: built-in demo or safe HTTP link. */
export function isPersistablePlaylistTrack(
  track: {
    id: string;
    kind: string;
    demo?: boolean;
    title: string;
    artist: string;
    sourceLabel: string;
    src: string;
    duration: number;
    video?: boolean;
  },
  native: boolean,
): boolean {
  return Boolean(track.demo) || toPersistedTrack(track, native) !== null;
}
