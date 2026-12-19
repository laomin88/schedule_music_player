/**
 * Pure playlist persistence helpers.
 *
 * The unified store keeps ordered playlist members as `{ trackId, title }`
 * items. Bundled demo tracks are referenced by their stable ids; recoverable
 * HTTP(S) direct links are additionally recorded in `tracks` so a reload can
 * rebuild the playable track. Media URLs, file paths, Baidu sessions and
 * credentials never reach localStorage: everything else becomes an explicit
 * "reselect / re-add" placeholder instead of silently playing something else.
 *
 * The store is only written after a real user edit. Loading never mutates
 * localStorage, so corrupt or foreign payloads survive untouched until the
 * user actually changes something.
 */

export const PLAYLIST_STORE_KEY = "ty-playlists-v1";
export const PLAYLIST_STORE_VERSION = 1;
/** One-shot legacy key used by the earlier custom-playlist build. */
export const LEGACY_PLAYLIST_STORE_KEY = "tingyu.playlists.v1";
export const MAX_PLAYLIST_NAME = 60;

const MAX_PLAYLIST_ITEMS = 500;
const MAX_ITEM_TITLE = 120;
const MAX_TRACK_TITLE = 200;
const MAX_ARTIST = 120;
const MAX_SOURCE_LABEL = 80;

/** Bundled demo tracks whose ids are stable across reloads (no credentials). */
const DEMO_TRACK_TITLES: Record<string, string> = {
  "demo-evening": "晚风现场",
  "demo-tide": "潮汐",
  "demo-garden": "林间来信",
};
const DEMO_TRACK_IDS = new Set(Object.keys(DEMO_TRACK_TITLES));

const isNasId = (id: string) => /^nas-[a-f0-9]{64}$/.test(id);
const STORE_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const TRACK_ID_RE = /^[A-Za-z0-9_.:-]{1,120}$/;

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

/** Minimal readable record of a recoverable HTTP(S) direct link. */
export interface PersistedTrack {
  id: string;
  title: string;
  artist: string;
  sourceLabel: string;
  src: string;
  duration: number;
  video: boolean;
}

/**
 * Structural subset of the player's `Track`; keeps this module free of UI
 * types while still accepting `Track[]` directly.
 */
export interface PlaylistTrackLike {
  id: string;
  title: string;
  artist: string;
  sourceLabel: string;
  kind: string;
  src: string;
  duration: number;
  video?: boolean;
  demo?: boolean;
}

/** Bookkeeping for the one-shot import from `tingyu.playlists.v1`. */
export interface PlaylistLegacyImport {
  source: string;
  /** Legacy playlist ids already seen, whether imported, conflicted or deleted. */
  ids: string[];
}

export interface PlaylistStore {
  version: number;
  playlists: Playlist[];
  /** Persisted only after a user edit; prevents repeated / resurrecting import. */
  legacyImport?: PlaylistLegacyImport;
}

export interface PlaylistLoadResult {
  store: PlaylistStore;
  /** Entries whose original media could not be referenced after reload. */
  invalidItems: number;
  /** Recoverable HTTP(S) links referenced by the loaded playlists. */
  tracks: PersistedTrack[];
  /** Raw text currently stored under the main key (null when absent). */
  raw: string | null;
}

export interface PlaylistSaveResult {
  raw: string | null;
  warning?: string;
}

export function emptyPlaylistStore(): PlaylistStore {
  return { version: PLAYLIST_STORE_VERSION, playlists: [] };
}

export function createPlaylistId(): string {
  return `pl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function normalizePlaylistName(raw: string): string {
  return raw.trim();
}

/** Empty string means valid; otherwise a user-facing Chinese message. */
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

function asNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampTitle(value: unknown, max = MAX_ITEM_TITLE): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

/* ---------------------------- URL / id safety ----------------------------- */

/**
 * Real network-drive endpoints, never ordinary media paths: `/a-baidu-song.mp3`
 * or `/summer-session.mp3` are perfectly safe direct links.
 */
const NETWORK_DRIVE_API_RE = /\/api\/(?:baidu|bdpan)(?:\/|$)/i;

/**
 * Conservative recoverable-link check: only HTTP(S), HTTPS-only in the native
 * app; skip credentials, query strings or fragments so signed / session links
 * never reach localStorage. Local and network-drive media is never persisted.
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
  if (!url.hostname) return false;
  if (url.username || url.password) return false;
  if (url.search || url.hash) return false;
  if (NETWORK_DRIVE_API_RE.test(url.pathname)) return false;
  return true;
}

/**
 * Temporary / local-only / network-drive source ids must never be persisted.
 * Matches source prefixes only, so ordinary ids containing those words pass.
 */
function isBlockedTrackId(id: string): boolean {
  const lower = id.trim().toLowerCase();
  if (!lower) return true;
  return /^(local|tmp|temp|session|blob|data|baidu|bdpan)([-_.:]|$)/.test(lower);
}

/** Only HTTP direct links may be recorded; local, Baidu and demo links are not. */
export function toPersistedTrack(
  track: PlaylistTrackLike,
  native: boolean,
): PersistedTrack | null {
  if (track.kind !== "http" || track.demo) return null;
  const id = readString(track.id);
  if (!TRACK_ID_RE.test(id) || isBlockedTrackId(id)) return null;
  if (!isPersistablePlaylistUrl(track.src, native)) return null;
  return {
    id,
    title: clampTitle(readString(track.title), MAX_TRACK_TITLE) || "HTTP 链接",
    artist: readString(track.artist).slice(0, MAX_ARTIST) || "HTTP 链接",
    sourceLabel: readString(track.sourceLabel).slice(0, MAX_SOURCE_LABEL) || "HTTP 直链",
    src: track.src,
    duration: Number.isFinite(track.duration) && track.duration > 0 ? track.duration : 0,
    video: Boolean(track.video),
  };
}

/** True when the track can survive a refresh: built-in demo or safe HTTP link. */
export function isPersistablePlaylistTrack(
  track: PlaylistTrackLike,
  native: boolean,
): boolean {
  if (track.demo || track.kind === "demo" || (track.kind === "nas" && isNasId(track.id))) return true;
  return toPersistedTrack(track, native) !== null;
}

/* ------------------------------- sanitizing ------------------------------- */

function sanitizePersistedTrack(raw: unknown, native: boolean): PersistedTrack | null {
  if (!isRecord(raw)) return null;
  const id = readString(raw.id);
  if (!TRACK_ID_RE.test(id) || isBlockedTrackId(id) || isNasId(id) || DEMO_TRACK_IDS.has(id)) return null;
  const src = readString(raw.src);
  if (!src || !isPersistablePlaylistUrl(src, native)) return null;
  const title = clampTitle(readString(raw.title), MAX_TRACK_TITLE);
  if (!title) return null;
  const duration = asNumber(raw.duration, 0);
  return {
    id,
    title,
    artist: readString(raw.artist).slice(0, MAX_ARTIST) || "HTTP 链接",
    sourceLabel: readString(raw.sourceLabel).slice(0, MAX_SOURCE_LABEL) || "HTTP 直链",
    src,
    duration: duration > 0 ? duration : 0,
    video: raw.video === true,
  };
}

function sanitizeItems(
  raw: Record<string, unknown>,
  knownTitles: Map<string, string>,
): PlaylistItem[] {
  const rawItems: unknown[] = Array.isArray(raw.items)
    ? raw.items
    : Array.isArray(raw.trackIds)
      ? raw.trackIds
      : [];
  const seen = new Set<string>();
  const items: PlaylistItem[] = [];

  for (const entry of rawItems) {
    if (items.length >= MAX_PLAYLIST_ITEMS) break;

    let rawId = "";
    let title = "";
    if (typeof entry === "string") {
      rawId = entry.trim();
    } else if (isRecord(entry)) {
      rawId = readString(entry.trackId) || readString(entry.id);
      title = clampTitle(entry.title);
    } else {
      continue;
    }

    const trusted = rawId !== "" && (knownTitles.has(rawId) || isNasId(rawId));
    const trackId = trusted ? rawId : "";
    if (!title && rawId) title = knownTitles.get(rawId) ?? "";
    // A placeholder without a title carries no useful information.
    if (!trackId && !title) continue;

    const key = trackId || `missing:${title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ trackId, title });
  }

  return items;
}

function sanitizePlaylist(
  raw: unknown,
  knownTitles: Map<string, string>,
): Playlist | null {
  if (!isRecord(raw)) return null;
  const id = readString(raw.id);
  if (!STORE_ID_RE.test(id)) return null;
  const name = normalizePlaylistName(readString(raw.name)).slice(0, MAX_PLAYLIST_NAME);
  if (!name) return null;

  const items = sanitizeItems(raw, knownTitles);
  const createdAt = asNumber(raw.createdAt, Date.now());
  return {
    id,
    name,
    items,
    createdAt,
    updatedAt: asNumber(raw.updatedAt, createdAt),
  };
}

function sanitizeLegacyImport(raw: unknown): PlaylistLegacyImport | null {
  if (!isRecord(raw)) return null;
  const source = readString(raw.source) || LEGACY_PLAYLIST_STORE_KEY;
  const ids: string[] = [];
  const seen = new Set<string>();
  if (Array.isArray(raw.ids)) {
    for (const entry of raw.ids) {
      const id = readString(entry);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      ids.push(id.slice(0, 80));
      if (ids.length >= 200) break;
    }
  }
  return { source, ids };
}

/**
 * Validate and normalize a parsed main-key payload. Supports the current
 * `items` model, older `trackIds` members and persisted direct-link records.
 * Everything untrusted is turned into a titled placeholder (never dropped if
 * a title is available) so the playlist itself and its order stay intact.
 */
export function sanitizePlaylistStore(
  raw: unknown,
  native = false,
  rawText: string | null = null,
): PlaylistLoadResult {
  const base = (): PlaylistLoadResult => ({
    store: emptyPlaylistStore(),
    invalidItems: 0,
    tracks: [],
    raw: rawText,
  });
  if (!isRecord(raw)) return base();
  if (raw.version !== PLAYLIST_STORE_VERSION || !Array.isArray(raw.playlists)) return base();

  const tracks: PersistedTrack[] = [];
  const trackById = new Map<string, PersistedTrack>();
  if (Array.isArray(raw.tracks)) {
    for (const entry of raw.tracks) {
      const track = sanitizePersistedTrack(entry, native);
      if (!track || trackById.has(track.id)) continue;
      trackById.set(track.id, track);
      tracks.push(track);
    }
  }

  const knownTitles = new Map<string, string>(Object.entries(DEMO_TRACK_TITLES));
  trackById.forEach((track, id) => knownTitles.set(id, track.title));

  const playlists: Playlist[] = [];
  const seenIds = new Set<string>();
  let invalidItems = 0;
  for (const entry of raw.playlists) {
    const playlist = sanitizePlaylist(entry, knownTitles);
    if (!playlist || seenIds.has(playlist.id)) continue;
    seenIds.add(playlist.id);
    playlist.items.forEach((item) => {
      if (!item.trackId) invalidItems += 1;
    });
    playlists.push(playlist);
  }

  const referenced = new Set<string>();
  playlists.forEach((playlist) =>
    playlist.items.forEach((item) => {
      if (item.trackId) referenced.add(item.trackId);
    }),
  );
  const referencedTracks = tracks.filter((track) => referenced.has(track.id));

  const legacyImport = sanitizeLegacyImport(raw.legacyImport);
  const store: PlaylistStore = { version: PLAYLIST_STORE_VERSION, playlists };
  if (legacyImport) store.legacyImport = legacyImport;

  return { store, invalidItems, tracks: referencedTracks, raw: rawText };
}

/* ------------------------------- loading ---------------------------------- */

function getStoredRaw(key: string): { ok: boolean; raw: string | null } {
  if (typeof window === "undefined") return { ok: false, raw: null };
  try {
    return { ok: true, raw: window.localStorage.getItem(key) };
  } catch {
    return { ok: false, raw: null };
  }
}

function parseLegacyTrackIds(
  entry: unknown,
  titles: Map<string, string>,
): PlaylistItem | null {
  let rawId = "";
  let title = "";
  if (typeof entry === "string") {
    rawId = entry.trim();
  } else if (isRecord(entry)) {
    rawId = readString(entry.trackId) || readString(entry.id);
    title = clampTitle(entry.title);
  } else {
    return null;
  }
  if (!rawId && !title) return null;
  if (rawId && titles.has(rawId)) {
    return { trackId: rawId, title: title || titles.get(rawId)! };
  }
  // Unknown / unsafe member: keep only an explicit, non-empty placeholder.
  return title ? { trackId: "", title } : null;
}

interface LegacyStore {
  playlists: Playlist[];
  tracks: PersistedTrack[];
}

function readLegacyStore(native: boolean): LegacyStore | null {
  const { ok, raw } = getStoredRaw(LEGACY_PLAYLIST_STORE_KEY);
  if (!ok || !raw) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (parsed.version !== undefined && parsed.version !== PLAYLIST_STORE_VERSION) return null;

  const tracks: PersistedTrack[] = [];
  const titles = new Map<string, string>(Object.entries(DEMO_TRACK_TITLES));
  const seenTracks = new Set<string>();
  if (Array.isArray(parsed.tracks)) {
    for (const entry of parsed.tracks) {
      const track = sanitizePersistedTrack(entry, native);
      if (!track || seenTracks.has(track.id) || DEMO_TRACK_IDS.has(track.id)) continue;
      seenTracks.add(track.id);
      titles.set(track.id, track.title);
      tracks.push(track);
    }
  }

  const now = Date.now();
  const playlists: Playlist[] = [];
  const seenIds = new Set<string>();

  const pushPlaylist = (rawPlaylist: unknown, fallbackId: string) => {
    const value = isRecord(rawPlaylist) ? rawPlaylist : {};
    const id = readString(value.id) || fallbackId;
    if (!STORE_ID_RE.test(id) || seenIds.has(id)) return;
    const name =
      normalizePlaylistName(readString(value.name)).slice(0, MAX_PLAYLIST_NAME) || "导入的歌单";
    const source = Array.isArray(value.items)
      ? value.items
      : Array.isArray(value.trackIds)
        ? value.trackIds
        : [];
    const items: PlaylistItem[] = [];
    const seenItems = new Set<string>();
    for (const entry of source) {
      if (items.length >= MAX_PLAYLIST_ITEMS) break;
      const item = parseLegacyTrackIds(entry, titles);
      if (!item) continue;
      const key = item.trackId || `missing:${item.title}`;
      if (seenItems.has(key)) continue;
      seenItems.add(key);
      items.push(item);
    }
    seenIds.add(id);
    const createdAt = asNumber(value.createdAt, now);
    playlists.push({
      id,
      name,
      items,
      createdAt,
      updatedAt: asNumber(value.updatedAt, createdAt),
    });
  };

  if (Array.isArray(parsed.playlists)) {
    parsed.playlists.forEach((entry, index) => {
      pushPlaylist(entry, `legacy-import-${index}`);
    });
  } else if (Array.isArray(parsed.trackIds)) {
    // Tolerate the bare `{ trackIds, tracks }` legacy payload.
    pushPlaylist(
      { id: "legacy-import", name: "导入的歌单", trackIds: parsed.trackIds },
      "legacy-import",
    );
  }

  if (playlists.length === 0 && tracks.length === 0) return null;
  return { playlists, tracks };
}

/** Deterministic short hash: stable ids without randomness. */
function stableHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function sameItems(a: PlaylistItem[], b: PlaylistItem[]): boolean {
  if (a.length !== b.length) return false;
  return a.every(
    (item, index) => item.trackId === b[index].trackId && item.title === b[index].title,
  );
}

/** Stable, non-colliding id for an imported playlist whose original id is taken. */
function uniquePlaylistId(base: string, taken: Set<string>): string {
  const stem = base.slice(0, 70);
  let candidate = `${stem}-import`.slice(0, 80);
  if (!STORE_ID_RE.test(candidate)) candidate = `pl-${stableHash(base)}`;
  let suffix = 2;
  while (taken.has(candidate)) {
    candidate = `${stem}-import-${suffix}`.slice(0, 80);
    suffix += 1;
  }
  return candidate;
}

/** Short suffix on name conflicts; never exceeds MAX_PLAYLIST_NAME. */
function uniquePlaylistName(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  let count = 1;
  while (true) {
    const suffix = count === 1 ? "（导入）" : `（导入${count}）`;
    const stem = base.slice(0, Math.max(1, MAX_PLAYLIST_NAME - suffix.length));
    const candidate = `${stem}${suffix}`;
    if (!taken.has(candidate)) return candidate;
    count += 1;
  }
}

/**
 * Align legacy direct-link records with the main store. A legacy id that points
 * at a different URL gets a stable new id, and the mapping is applied to the
 * legacy playlists; main records are never overwritten.
 */
function remapLegacyTracks(
  legacyTracks: PersistedTrack[],
  mainTracks: PersistedTrack[],
): { idMap: Map<string, string>; extraTracks: PersistedTrack[] } {
  const mainById = new Map(mainTracks.map((track) => [track.id, track]));
  const reserved = new Set<string>([
    ...DEMO_TRACK_IDS,
    ...mainById.keys(),
    ...legacyTracks.map((track) => track.id),
  ]);
  const idMap = new Map<string, string>();
  const extraTracks: PersistedTrack[] = [];

  legacyTracks.forEach((track) => {
    const main = mainById.get(track.id);
    if (!main) {
      idMap.set(track.id, track.id);
      extraTracks.push(track);
      return;
    }
    if (main.src === track.src) {
      idMap.set(track.id, track.id);
      return;
    }
    // Same id, different URL: keep the mainline record, import under a new id.
    const stem = track.id.slice(0, 100);
    let candidate = `${stem}-l${stableHash(track.src)}`.slice(0, 120);
    if (!TRACK_ID_RE.test(candidate) || isBlockedTrackId(candidate)) {
      candidate = `http-l${stableHash(`${track.id}\n${track.src}`)}`;
    }
    let suffix = 2;
    while (reserved.has(candidate)) {
      candidate = `${stem}-l${stableHash(track.src)}-${suffix}`.slice(0, 120);
      suffix += 1;
    }
    reserved.add(candidate);
    idMap.set(track.id, candidate);
    extraTracks.push({ ...track, id: candidate });
  });

  return { idMap, extraTracks };
}

/**
 * Merge the one-shot legacy store into the main store without overwriting
 * anything. Mainline playlist ids always win; a conflicting legacy playlist
 * with different content is imported under a stable new id, identical content
 * is skipped. Imported original ids are remembered in `legacyImport.ids` so a
 * later delete cannot resurrect them. Never writes to localStorage.
 */
function mergeLegacyStore(
  result: PlaylistLoadResult,
  native: boolean,
  mainValid: boolean,
): PlaylistLoadResult {
  if (!mainValid) return result;
  const legacy = readLegacyStore(native);
  if (!legacy) return result;

  const { idMap, extraTracks } = remapLegacyTracks(legacy.tracks, result.tracks);
  const knownTitles = new Map<string, string>(Object.entries(DEMO_TRACK_TITLES));
  result.tracks.forEach((track) => knownTitles.set(track.id, track.title));
  extraTracks.forEach((track) => knownTitles.set(track.id, track.title));

  const playlists = [...result.store.playlists];
  const takenIds = new Set(playlists.map((playlist) => playlist.id));
  const takenNames = new Set(playlists.map((playlist) => playlist.name));
  const importedIds = new Set(result.store.legacyImport?.ids ?? []);

  legacy.playlists.forEach((legacyPlaylist) => {
    const originalId = legacyPlaylist.id;
    const alreadySeen = importedIds.has(originalId);
    importedIds.add(originalId);
    if (alreadySeen) return;

    const items = legacyPlaylist.items
      .map((item) => {
        if (!item.trackId) return item;
        const trackId = idMap.get(item.trackId) ?? item.trackId;
        if (!knownTitles.has(trackId)) return { trackId: "", title: item.title };
        return { trackId, title: item.title || knownTitles.get(trackId)! };
      })
      .filter((item) => item.trackId || item.title);

    const duplicate = playlists.some(
      (playlist) => playlist.name === legacyPlaylist.name && sameItems(playlist.items, items),
    );
    if (duplicate) return;

    let id = originalId;
    if (takenIds.has(id)) id = uniquePlaylistId(originalId, takenIds);
    takenIds.add(id);
    const name = uniquePlaylistName(legacyPlaylist.name, takenNames);
    takenNames.add(name);

    playlists.push({ ...legacyPlaylist, id, name, items });
  });

  // Only direct links referenced by a member are worth restoring.
  const referenced = new Set<string>();
  playlists.forEach((playlist) =>
    playlist.items.forEach((item) => {
      if (item.trackId) referenced.add(item.trackId);
    }),
  );
  const tracks = [...result.tracks];
  const knownTrackIds = new Set(tracks.map((track) => track.id));
  extraTracks.forEach((track) => {
    if (!referenced.has(track.id) || knownTrackIds.has(track.id)) return;
    knownTrackIds.add(track.id);
    tracks.push(track);
  });

  let invalidItems = 0;
  playlists.forEach((playlist) =>
    playlist.items.forEach((item) => {
      if (!item.trackId) invalidItems += 1;
    }),
  );

  return {
    store: {
      version: PLAYLIST_STORE_VERSION,
      playlists,
      legacyImport: { source: LEGACY_PLAYLIST_STORE_KEY, ids: [...importedIds] },
    },
    invalidItems,
    tracks,
    raw: result.raw,
  };
}

/**
 * Read the main store (new or old `items` shape) and, on first run, map the
 * legacy `tingyu.playlists.v1` payload. Loading never writes anything.
 */
export function loadPlaylistStore(native = false): PlaylistLoadResult {
  const { ok, raw } = getStoredRaw(PLAYLIST_STORE_KEY);
  if (!ok) {
    return { store: emptyPlaylistStore(), invalidItems: 0, tracks: [], raw: null };
  }
  if (raw === null) {
    const empty: PlaylistLoadResult = {
      store: emptyPlaylistStore(),
      invalidItems: 0,
      tracks: [],
      raw: null,
    };
    return mergeLegacyStore(empty, native, true);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Corrupt JSON: surface an empty store, keep the raw text untouched until
    // the user actually edits something (save then replaces it).
    return { store: emptyPlaylistStore(), invalidItems: 0, tracks: [], raw };
  }

  const mainValid =
    isRecord(parsed) &&
    parsed.version === PLAYLIST_STORE_VERSION &&
    Array.isArray(parsed.playlists);
  const result = sanitizePlaylistStore(parsed, native, raw);
  return mergeLegacyStore(result, native, mainValid);
}

/* -------------------------------- saving ---------------------------------- */

function sanitizeSaveStore(
  store: PlaylistStore,
  tracks: readonly PlaylistTrackLike[],
  native: boolean,
): { playlists: Playlist[]; tracks: PersistedTrack[]; legacyImport?: PlaylistLegacyImport } {
  const byId = new Map<string, PlaylistTrackLike>();
  tracks.forEach((track) => byId.set(track.id, track));

  const savedTracks = new Map<string, PersistedTrack>();
  const seenIds = new Set<string>();
  const playlists: Playlist[] = [];

  store.playlists.forEach((playlist) => {
    const id = typeof playlist.id === "string" ? playlist.id : "";
    if (!STORE_ID_RE.test(id) || seenIds.has(id)) return;
    const name = normalizePlaylistName(playlist.name ?? "").slice(0, MAX_PLAYLIST_NAME);
    if (!name) return;
    seenIds.add(id);

    const items: PlaylistItem[] = [];
    const rawItems = Array.isArray(playlist.items) ? playlist.items : [];
    for (const item of rawItems) {
      if (items.length >= MAX_PLAYLIST_ITEMS) break;
      const rawId = typeof item?.trackId === "string" ? item.trackId : "";
      const title = clampTitle(item?.title);

      if (!rawId) {
        // Preserve existing "reselect" placeholders, drop title-less noise.
        if (title) items.push({ trackId: "", title });
        continue;
      }

      if (DEMO_TRACK_IDS.has(rawId) || isNasId(rawId)) {
        items.push({ trackId: rawId, title: title || DEMO_TRACK_TITLES[rawId] || "NAS 曲目" });
        continue;
      }

      const track = byId.get(rawId);
      if (!track) continue;
      const persisted = toPersistedTrack(track, native);
      if (!persisted) continue; // Session-only member: never written.
      savedTracks.set(persisted.id, persisted);
      items.push({ trackId: persisted.id, title: title || persisted.title });
    }

    const createdAt = asNumber(playlist.createdAt, Date.now());
    playlists.push({
      id,
      name,
      items,
      createdAt,
      updatedAt: asNumber(playlist.updatedAt, createdAt),
    });
  });

  const legacyImport = sanitizeLegacyImport(store.legacyImport);
  return {
    playlists,
    tracks: [...savedTracks.values()],
    ...(legacyImport ? { legacyImport } : {}),
  };
}

export function serializePlaylistStore(
  store: PlaylistStore,
  tracks: readonly PlaylistTrackLike[] = [],
  native = false,
): string {
  const saved = sanitizeSaveStore(store, tracks, native);
  const payload: Record<string, unknown> = {
    version: PLAYLIST_STORE_VERSION,
    playlists: saved.playlists,
    tracks: saved.tracks,
  };
  if (saved.legacyImport) payload.legacyImport = saved.legacyImport;
  return JSON.stringify(payload);
}

/**
 * True when the payload is valid JSON but not our current version/shape.
 * Unparseable text is treated as recoverable corruption instead.
 */
export function isForeignPlaylistStore(raw: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  return !isRecord(parsed) || parsed.version !== PLAYLIST_STORE_VERSION;
}

/**
 * Persist playlists plus only referenced demo ids / safe direct links.
 *
 * `previousRaw` is the raw text returned by `loadPlaylistStore`. If storage
 * changed since then, or holds an unknown version, the write is refused with
 * a user-facing warning so another page/version is never clobbered. Corrupt
 * JSON is replaced only after a real user edit.
 */
export function savePlaylistStore(
  store: PlaylistStore,
  tracks: readonly PlaylistTrackLike[] = [],
  native = false,
  previousRaw: string | null = null,
): PlaylistSaveResult {
  const raw = serializePlaylistStore(store, tracks, native);

  const current = getStoredRaw(PLAYLIST_STORE_KEY);
  if (!current.ok) return { raw: null, warning: "歌单未能保存" };

  if (current.raw !== previousRaw) {
    if (current.raw !== null && isForeignPlaylistStore(current.raw)) {
      return { raw: null, warning: "歌单数据格式已更新" };
    }
    return { raw: null, warning: "歌单已在其他页面更新" };
  }

  if (previousRaw !== null && isForeignPlaylistStore(previousRaw)) {
    return { raw: null, warning: "歌单数据格式已更新" };
  }

  if (raw === previousRaw) return { raw };

  try {
    window.localStorage.setItem(PLAYLIST_STORE_KEY, raw);
  } catch {
    return { raw: null, warning: "歌单未能保存" };
  }
  return { raw };
}
