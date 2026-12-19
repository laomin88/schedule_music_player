/**
 * Pure playlist persistence helpers.
 *
 * A playlist only stores ordered opaque track ids and display titles. Media
 * URLs, file paths, Baidu sessions and credentials never reach localStorage:
 * after a reload only bundled demo ids survive, every other entry becomes an
 * explicit "reselect / re-add" placeholder instead of silently playing a
 * different track.
 */

export const PLAYLIST_STORE_KEY = "ty-playlists-v1";
export const PLAYLIST_STORE_VERSION = 1;

/** Bundled demo tracks whose ids are stable across reloads (no credentials). */
const DEMO_TRACK_IDS = new Set(["demo-evening", "demo-tide", "demo-garden"]);

export interface PlaylistItem {
  /** Empty means the original track must be re-added after a reload. */
  trackId: string;
  title: string;
}

export interface Playlist {
  id: string;
  name: string;
  items: PlaylistItem[];
  createdAt: number;
  updatedAt: number;
}

export interface PlaylistStore {
  version: number;
  playlists: Playlist[];
}

export interface PlaylistLoadResult {
  store: PlaylistStore;
  /** Entries whose original media could not be referenced after reload. */
  invalidItems: number;
}

export function emptyPlaylistStore(): PlaylistStore {
  return { version: PLAYLIST_STORE_VERSION, playlists: [] };
}

export function createPlaylistId(): string {
  return `pl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function sanitizeItem(raw: unknown): PlaylistItem | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const rawId = typeof value.trackId === "string" ? value.trackId : "";
  const title = typeof value.title === "string" ? value.title.slice(0, 120) : "";
  const id = DEMO_TRACK_IDS.has(rawId) ? rawId : "";
  // A placeholder without a title carries no useful information.
  if (!id && !title) return null;
  return { trackId: id, title };
}

function sanitizePlaylist(raw: unknown): Playlist | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const id = typeof value.id === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(value.id) ? value.id : "";
  if (!id) return null;
  const name = typeof value.name === "string" ? value.name.trim().slice(0, 60) : "";
  if (!name) return null;
  const rawItems = Array.isArray(value.items) ? value.items : [];
  const seen = new Set<string>();
  const items: PlaylistItem[] = [];
  rawItems.forEach((entry) => {
    const item = sanitizeItem(entry);
    if (!item) return;
    const key = item.trackId || `missing:${item.title}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (items.length < 500) items.push(item);
  });
  const createdAt = asNumber(value.createdAt, Date.now());
  return {
    id,
    name,
    items,
    createdAt,
    updatedAt: asNumber(value.updatedAt, createdAt),
  };
}

export function sanitizePlaylistStore(raw: unknown): PlaylistLoadResult {
  if (!raw || typeof raw !== "object") {
    return { store: emptyPlaylistStore(), invalidItems: 0 };
  }
  const value = raw as Record<string, unknown>;
  if (value.version !== PLAYLIST_STORE_VERSION || !Array.isArray(value.playlists)) {
    return { store: emptyPlaylistStore(), invalidItems: 0 };
  }
  let invalidItems = 0;
  const seenIds = new Set<string>();
  const playlists: Playlist[] = [];
  value.playlists.forEach((entry) => {
    const playlist = sanitizePlaylist(entry);
    if (!playlist || seenIds.has(playlist.id)) return;
    seenIds.add(playlist.id);
    playlist.items.forEach((item) => {
      if (!item.trackId) invalidItems += 1;
    });
    playlists.push(playlist);
  });
  return {
    store: { version: PLAYLIST_STORE_VERSION, playlists },
    invalidItems,
  };
}

function serializeItem(item: PlaylistItem): PlaylistItem {
  return {
    // Only stable demo references may be restored automatically.
    trackId: DEMO_TRACK_IDS.has(item.trackId) ? item.trackId : "",
    title: item.title.slice(0, 120),
  };
}

function serializeStore(store: PlaylistStore): PlaylistStore {
  return {
    version: PLAYLIST_STORE_VERSION,
    playlists: store.playlists.map((playlist) => ({
      id: playlist.id,
      name: playlist.name.slice(0, 60),
      items: playlist.items.map(serializeItem),
      createdAt: playlist.createdAt,
      updatedAt: playlist.updatedAt,
    })),
  };
}

export function loadPlaylistStore(): PlaylistLoadResult {
  if (typeof window === "undefined") {
    return { store: emptyPlaylistStore(), invalidItems: 0 };
  }
  try {
    const raw = window.localStorage.getItem(PLAYLIST_STORE_KEY);
    if (!raw) return { store: emptyPlaylistStore(), invalidItems: 0 };
    return sanitizePlaylistStore(JSON.parse(raw));
  } catch {
    return { store: emptyPlaylistStore(), invalidItems: 0 };
  }
}

export function savePlaylistStore(store: PlaylistStore): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(PLAYLIST_STORE_KEY, JSON.stringify(serializeStore(store)));
  } catch {
    /* Storage may be full or blocked (private mode); the session still works. */
  }
}
