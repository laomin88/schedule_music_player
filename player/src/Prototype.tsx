import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";
import WaveSurfer from "wavesurfer.js";
import {
  CaretDown,
  DotsThree,
  Waveform as WaveformIcon,
  YoutubeLogo as PlayRectangle,
  Play,
  Pause,
  Heart,
  Cloud,
  ListNumbers,
  Repeat,
  RepeatOnce,
  Shuffle,
  SkipBack,
  SkipForward,
  Queue,
  Timer,
  SpeakerHigh,
  X,
  Check,
  Plus,
  FolderOpen,
  LinkSimple,
  UploadSimple,
  MusicNotes,
  WarningCircle,
  ClockCountdown,
  Gauge,
  Info,
  Trash,
  HardDrive,
  ArrowCounterClockwise,
  ListChecks,
  CaretRight,
  CaretLeft,
  FolderSimple,
  MagnifyingGlass,
  SpinnerGap,
  SignOut,
  CloudCheck,
  Bluetooth,
  CaretUp,
  PencilSimple,
  ArrowUUpLeft,
  Playlist as PlaylistIcon,
} from "@phosphor-icons/react";
import {
  BottomSheet,
  KeyboardInput,
  MobileScroll,
  useKeyboard,
  useMobileDevice,
} from "./mobile";
import {
  MAX_PLAYLIST_NAME,
  createPlaylistId,
  isForeignPlaylistStore,
  isPersistablePlaylistTrack,
  normalizePlaylistName,
  readPlaylistRaw,
  readPlaylistStore,
  serializePlaylistStore,
  toPersistedTrack,
  validatePlaylistName,
  writePlaylistRaw,
  type PersistedTrack,
  type Playlist,
} from "./playlists";

/* ---------------------------------- types --------------------------------- */
const isNativeApp = document.documentElement.hasAttribute("data-native");

type SourceKind = "demo" | "local" | "baidu" | "http";
type Mode = "listen" | "video";
type PlayMode = "normal" | "shuffle" | "repeat-one" | "repeat-all";
const PLAY_MODE_ORDER: PlayMode[] = ["normal", "shuffle", "repeat-one", "repeat-all"];
const PLAY_MODE_LABELS: Record<PlayMode, string> = {
  normal: "正常播放",
  shuffle: "随机播放",
  "repeat-one": "单曲循环",
  "repeat-all": "列表循环",
};
type SheetName =
  | "library"
  | "add"
  | "timer"
  | "speed"
  | "output"
  | "queue"
  | "details"
  | "more"
  | "playlists"
  | "playlist"
  | "playlist-add"
  | null;

/** 播放歌单时复制的有序 ID 快照；null 表示按整个媒体库播放。 */
interface QueueSnapshot {
  playlistId: string;
  trackIds: string[];
}

type TimerAction = "play" | "pause";

/** A single scheduled task: one action at one absolute deadline. */
interface TimerTask {
  id: number;
  action: TimerAction;
  deadline: number;
  presetMinutes?: number;
}

interface Track {
  id: string;
  title: string;
  artist: string;
  sourceLabel: string;
  kind: SourceKind;
  src: string;
  duration: number;
  peaks: number[];
  cover?: string;
  video?: boolean;
  /** 内置演示曲目（kind 为 "demo"），不代表真实网盘内容。 */
  demo?: boolean;
  blobUrl?: string;
  sizeLabel?: string;
  /** 真实百度网盘曲目：fs_id（十进制字符串）与连接标识。 */
  baiduFsId?: string;
  baiduSessionId?: string;
  baiduPath?: string;
}

/* ------------------------------ baidu API types ---------------------------- */

const BAIDU_API_PREFIX = "/api/baidu";

interface BaiduStatus {
  configured: boolean;
  connected: boolean;
  roots: string[];
  sessionId?: string;
  error?: string;
}

interface BaiduEntry {
  id: string;
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  video: boolean;
}

interface BaiduListResult {
  items: BaiduEntry[];
  nextStart: number | null;
}

interface BaiduNode {
  path: string;
  name: string;
  entries: BaiduEntry[];
  start: number;
  nextStart: number | null;
  loadingMore: boolean;
  loaded: boolean;
  error: string;
}

type BaiduLoadState = "idle" | "loading" | "ok" | "error";

/**
 * Same-origin only. The dev:baidu service serves both this page and /api/baidu
 * on 127.0.0.1:8787; plain `npm run dev` / static hosting has no API, and the
 * fetch fails or receives the SPA HTML fallback — both surface as unavailable.
 */
async function baiduRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(BAIDU_API_PREFIX + path, init);
  if (res.status === 204) return undefined as T;
  const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok) {
    const err = new Error(data?.error || `请求失败（${res.status}）`) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  if (!data || typeof data !== "object") {
    const err = new Error("网盘服务不可用") as Error & { unavailable?: boolean };
    err.unavailable = true;
    throw err;
  }
  return data as T;
}

/** Media URL for a real baidu track; sessionId is a non-sensitive connection id. */
function baiduMediaUrl(sessionId: string, fsId: string): string {
  return `${BAIDU_API_PREFIX}/media/${encodeURIComponent(sessionId)}/${encodeURIComponent(fsId)}`;
}

/** Login is a same-origin navigation inside the dev:baidu service. */
function baiduLoginUrl(): string {
  return `${BAIDU_API_PREFIX}/login`;
}

/**
 * Dedup key for baidu selection: session + fs_id. Demo/local/http ids live in
 * their own namespaces and never collide.
 */
function baiduTrackKey(sessionId: string, fsId: string): string {
  return `baidu:${sessionId}:${fsId}`;
}

interface ToastData {
  id: number;
  title: string;
  description?: string;
  actions?: { label: string; onClick: () => void }[];
  modeHint?: boolean;
}

/* --------------------------------- helpers -------------------------------- */

const INITIAL_TIME = 92; // 01:32, design's paused first-frame position

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Stable numeric seed from a string id (fs_id is a decimal string). */
function hashStringSeed(value: string): number {
  let h = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** 66 hand-shaped-looking static bars; purely decorative / illustrative. */
function makePeaks(seed: number, shape: "evening" | "tide" | "garden" | "random" = "random"): number[] {
  const rnd = mulberry32(seed);
  const bars = 66;
  return Array.from({ length: bars }, (_, i) => {
    const t = i / (bars - 1);
    let v = 0.14 + rnd() * 0.4;
    if (shape === "evening") {
      v += Math.exp(-((i - 27) ** 2) / 22) * 0.62;
      v += Math.exp(-((i - 20) ** 2) / 10) * 0.22;
      v += Math.exp(-((i - 47) ** 2) / 26) * 0.2;
    } else if (shape === "tide") {
      v += Math.sin(t * Math.PI * 2.2) * 0.18 + Math.exp(-((i - 38) ** 2) / 30) * 0.34;
    } else if (shape === "garden") {
      v += Math.exp(-((i - 14) ** 2) / 16) * 0.3 + Math.exp(-((i - 52) ** 2) / 20) * 0.26;
    } else {
      v += Math.exp(-((i - Math.floor(rnd() * 60)) ** 2) / 12) * 0.3;
    }
    return Math.max(0.07, Math.min(1, v));
  });
}

const EVENING_PEAKS = makePeaks(20260312, "evening");
const TIDE_PEAKS = makePeaks(77123, "tide");
const GARDEN_PEAKS = makePeaks(90421, "garden");

function formatTime(sec: number) {
  if (!Number.isFinite(sec) || sec < 0) return "00:00";
  const s = Math.floor(sec % 60);
  const m = Math.floor(sec / 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function formatSize(bytes: number) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const DEMO_TRACKS: Track[] = [
  {
    id: "demo-evening",
    title: "晚风现场",
    artist: "岛屿乐队",
    sourceLabel: "内置演示",
    kind: "demo",
    src: "/assets/player/evening.mp4",
    duration: 248,
    peaks: EVENING_PEAKS,
    video: true,
    demo: true,
  },
  {
    id: "demo-tide",
    title: "潮汐",
    artist: "林川",
    sourceLabel: "内置演示",
    kind: "demo",
    src: "/assets/player/tide.m4a",
    duration: 161,
    peaks: TIDE_PEAKS,
    cover: "/assets/player/tide.png",
    demo: true,
  },
  {
    id: "demo-garden",
    title: "林间来信",
    artist: "小满",
    sourceLabel: "内置演示",
    kind: "demo",
    src: "/assets/player/garden.m4a",
    duration: 185,
    peaks: GARDEN_PEAKS,
    cover: "/assets/player/garden.png",
    demo: true,
  },
];

/* ------------------------------- playlists ------------------------------- */

interface InitialPlaylistState {
  playlists: Playlist[];
  extraTracks: Track[];
  raw: string | null;
}

/**
 * Read persisted playlists once on startup. Built-in demo IDs are stable; HTTP
 * direct links are restored only when they still pass the same safety rules.
 * Members that cannot survive a refresh (blob: files, real Baidu sessions) are
 * dropped while the playlist itself and its recoverable members are kept.
 */
function loadInitialPlaylistState(): InitialPlaylistState {
  const raw = readPlaylistRaw();
  const stored = readPlaylistStore(raw, isNativeApp);
  const knownIds = new Set(DEMO_TRACKS.map((track) => track.id));
  const extraTracks: Track[] = [];

  stored.tracks.forEach((saved) => {
    if (knownIds.has(saved.id)) return;
    knownIds.add(saved.id);
    extraTracks.push({
      id: saved.id,
      title: saved.title,
      artist: saved.artist,
      sourceLabel: saved.sourceLabel,
      kind: "http",
      src: saved.src,
      duration: saved.duration,
      peaks: makePeaks(hashStringSeed(saved.id)),
      video: saved.video,
    });
  });

  const playlists = stored.playlists.map((playlist) => ({
    ...playlist,
    trackIds: playlist.trackIds.filter((id) => knownIds.has(id)),
  }));

  return { playlists, extraTracks, raw };
}

/** Local files, Baidu sessions and unsafe direct links cannot survive refresh. */
function isSessionOnlyTrack(track: Track): boolean {
  return !isPersistablePlaylistTrack(track, isNativeApp);
}

/** Next effective queue neighbor after removing tracks; null when none remain. */
function nextQueueIdAfterRemoval(
  removed: Set<string>,
  snapshot: QueueSnapshot | null,
  sourceTracks: Track[],
  currentId: string,
): string | null {
  if (!snapshot) return null;
  const available = new Set(sourceTracks.map((track) => track.id));
  const remaining = snapshot.trackIds.filter((id) => !removed.has(id) && available.has(id));
  if (remaining.length === 0) return null;

  const index = snapshot.trackIds.indexOf(currentId);
  if (index >= 0) {
    for (let i = index + 1; i < snapshot.trackIds.length; i += 1) {
      const id = snapshot.trackIds[i];
      if (!removed.has(id) && available.has(id)) return id;
    }
    for (let i = index - 1; i >= 0; i -= 1) {
      const id = snapshot.trackIds[i];
      if (!removed.has(id) && available.has(id)) return id;
    }
  }
  return remaining[0];
}

const SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2];
const TIMER_OPTIONS = [15, 30, 45, 60];

/* -------------------------------- waveform -------------------------------- */

function Waveform({
  peaks,
  duration,
  time,
  onSeek,
}: {
  peaks: number[];
  duration: number;
  time: number;
  onSeek: (t: number) => void;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const hitRef = useRef<HTMLDivElement | null>(null);
  const wsRef = useRef<WaveSurfer | null>(null);
  const draggingRef = useRef(false);
  const seekRef = useRef(onSeek);
  seekRef.current = onSeek;
  const durationRef = useRef(duration);
  durationRef.current = duration;
  const timeRef = useRef(time);
  timeRef.current = time;

  useEffect(() => {
    if (!hostRef.current) return;
    const ws = WaveSurfer.create({
      container: hostRef.current,
      peaks: [peaks.flatMap(value => [value, value, value, value])],
      duration: duration > 0 ? duration : 1,
      height: 36,
      waveColor: "#d4bcfe",
      progressColor: "#9b57fa",
      cursorWidth: 0,
      barWidth: 3,
      barGap: 2.25,
      barRadius: 1.5,
      normalize: true,
      interact: false,
      fillParent: true,
      hideScrollbar: true,
    });
    wsRef.current = ws;
    const paint = () => {
      try {
        ws.setTime(timeRef.current);
      } catch {
        /* appearance-only widget; never block playback */
      }
    };
    ws.on("ready", paint);
    paint();
    return () => {
      ws.destroy();
      wsRef.current = null;
    };
  }, [peaks, duration]);

  useEffect(() => {
    try {
      wsRef.current?.setTime(time);
    } catch {
      /* noop */
    }
  }, [time]);

  const seekFromEvent = (event: ReactPointerEvent<HTMLDivElement>) => {
    const el = hitRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    const d = durationRef.current > 0 ? durationRef.current : 0;
    seekRef.current(ratio * d);
  };

  return (
    <div
      ref={hitRef}
      className="ty-wave-hit"
      data-scroll-drag="ignore"
      role="slider"
      aria-label="播放进度"
      aria-valuemin={0}
      aria-valuemax={Math.round(duration)}
      aria-valuenow={Math.round(time)}
      tabIndex={0}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        draggingRef.current = true;
        seekFromEvent(e);
      }}
      onPointerMove={(e) => {
        if (draggingRef.current) seekFromEvent(e);
      }}
      onPointerUp={(e) => {
        draggingRef.current = false;
        try {
          e.currentTarget.releasePointerCapture(e.pointerId);
        } catch {
          /* noop */
        }
      }}
      onPointerCancel={() => {
        draggingRef.current = false;
      }}
      onKeyDown={(e) => {
        if (e.key === "ArrowRight") seekRef.current(Math.min(duration, time + 5));
        if (e.key === "ArrowLeft") seekRef.current(Math.max(0, time - 5));
      }}
    >
      <div ref={hostRef} className="ty-wave-host" />
    </div>
  );
}

/* --------------------------------- pieces --------------------------------- */

function SourceBadge({ kind, demo }: { kind: SourceKind; demo?: boolean }) {
  if (kind === "local")
    return (
      <span className="ty-badge ty-badge-local">
        <HardDrive size={11} weight="fill" /> 本地
      </span>
    );
  if (kind === "http")
    return (
      <span className="ty-badge ty-badge-http">
        <LinkSimple size={11} weight="bold" /> 链接
      </span>
    );
  if (kind === "demo" || demo)
    return (
      <span className="ty-badge ty-badge-demo">
        <Cloud size={11} weight="fill" /> 内置演示
      </span>
    );
  return (
    <span className="ty-badge ty-badge-baidu">
      <Cloud size={11} weight="fill" /> 百度网盘
    </span>
  );
}

function TrackThumb({ track, size = 46 }: { track: Track; size?: number }) {
  if (track.cover) {
    return (
      <img
        className="ty-thumb-img"
        src={track.cover}
        alt=""
        style={{ width: size, height: size }}
        draggable={false}
      />
    );
  }
  if (track.id === "demo-evening") {
    return (
      <img
        className="ty-thumb-img ty-thumb-disc"
        src="/assets/player/disc.png"
        alt=""
        style={{ width: size, height: size }}
        draggable={false}
      />
    );
  }
  return (
    <span className="ty-thumb-fallback" style={{ width: size, height: size }}>
      <MusicNotes size={size * 0.42} weight="fill" />
    </span>
  );
}

function DiscArt({ track, spinning }: { track: Track; spinning: boolean }) {
  const [discFailed, setDiscFailed] = useState(false);
  const [coverFailed, setCoverFailed] = useState(false);
  const showCustomCover = Boolean(track.cover) && !coverFailed;
  return (
    <div className={`ty-disc${spinning ? " is-spinning" : ""}`}>
      {!discFailed ? (
        <img
          className="ty-disc-img"
          src="/assets/player/disc.png"
          alt=""
          draggable={false}
          onError={() => setDiscFailed(true)}
        />
      ) : (
        <span className="ty-disc-fallback" />
      )}
      {showCustomCover ? (
        <img
          className="ty-disc-cover"
          src={track.cover}
          alt={`${track.title} 封面`}
          draggable={false}
          onError={() => setCoverFailed(true)}
        />
      ) : track.id === "demo-evening" ? null : (
        <span className="ty-disc-cover ty-disc-cover-fallback">
          <MusicNotes size={72} weight="fill" />
        </span>
      )}
    </div>
  );
}

/* ---------------------------------- app ----------------------------------- */

export default function Prototype() {
  const { device } = useMobileDevice();
  const keyboard = useKeyboard();

  const [initialPlaylistState] = useState<InitialPlaylistState>(loadInitialPlaylistState);
  const [tracks, setTracks] = useState<Track[]>(() => [...DEMO_TRACKS, ...initialPlaylistState.extraTracks]);
  const [playlists, setPlaylists] = useState<Playlist[]>(initialPlaylistState.playlists);
  const [queue, setQueue] = useState<QueueSnapshot | null>(null);
  const [currentId, setCurrentId] = useState<string>(DEMO_TRACKS[0].id);
  const [favorites, setFavorites] = useState<Set<string>>(new Set(["demo-evening"]));
  const [filter, setFilter] = useState<"all" | "fav">("all");

  const [mode, setMode] = useState<Mode>("listen");
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(INITIAL_TIME);
  const [duration, setDuration] = useState(DEMO_TRACKS[0].duration);
  const [volume, setVolume] = useState(0.9);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(1);
  const [playMode, setPlayMode] = useState<PlayMode>("normal");

  const [sheet, setSheet] = useState<SheetName>(null);
  const [addTab, setAddTab] = useState<"local" | "baidu" | "link">("local");
  const [linkUrl, setLinkUrl] = useState("");
  const [linkTitle, setLinkTitle] = useState("");
  const [linkError, setLinkError] = useState("");
  const [libraryQuery, setLibraryQuery] = useState("");
  const [baiduFolderOpen, setBaiduFolderOpen] = useState(false);

  // ---- Custom playlists ----
  const [newPlaylistName, setNewPlaylistName] = useState("");
  const [playlistNameError, setPlaylistNameError] = useState("");
  const [editingPlaylistId, setEditingPlaylistId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [activePlaylistId, setActivePlaylistId] = useState<string | null>(null);
  const [pickIds, setPickIds] = useState<string[]>([]);

  // ---- Baidu netdisk connection & browser state ----
  const [baiduStatus, setBaiduStatus] = useState<BaiduStatus | null>(null);
  const [baiduStatusState, setBaiduStatusState] = useState<BaiduLoadState>("loading");
  const [baiduStatusError, setBaiduStatusError] = useState("");
  const [baiduAuthMessage, setBaiduAuthMessage] = useState("");
  const [baiduConnecting, setBaiduConnecting] = useState(false);
  const [baiduPathStack, setBaiduPathStack] = useState<string[]>([]);
  const [baiduNodes, setBaiduNodes] = useState<Record<string, BaiduNode>>({});
  const [baiduNotice, setBaiduNotice] = useState("");
  const baiduReqSeqRef = useRef(0);
  const baiduLoginWindowRef = useRef<Window | null>(null);
  const baiduPollTimerRef = useRef<number | null>(null);

  const [timerMin, setTimerMin] = useState<number | null>(null);
  const [timerEndsAt, setTimerEndsAt] = useState<number | null>(null);
  const [timerRemain, setTimerRemain] = useState<number | null>(null);
  const [audioOutputs, setAudioOutputs] = useState<MediaDeviceInfo[]>([]);
  const [outputId, setOutputId] = useState<string>("");
  const [outputHint, setOutputHint] = useState("");
  const [outputBusy, setOutputBusy] = useState(false);
  const [outputPickerSupported, setOutputPickerSupported] = useState(false);
  const [bleSupported, setBleSupported] = useState(false);
  const [bleStatus, setBleStatus] = useState<"idle" | "connecting" | "connected" | "disconnected" | "error">("idle");
  const [bleDeviceName, setBleDeviceName] = useState("");
  const [bleMessage, setBleMessage] = useState("");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastData | null>(null);

  const audioRef = useRef<HTMLVideoElement | null>(null);
  const outputBusyRef = useRef(false);
  const knownOutputIdsRef = useRef<Set<string> | null>(null);
  const bleDeviceRef = useRef<BluetoothDeviceLike | null>(null);
  const bleListenerRef = useRef<(() => void) | null>(null);
  const bleConnectingRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const objectUrlsRef = useRef<Set<string>>(new Set());
  const toastTimerRef = useRef<number | null>(null);
  const endAtRef = useRef<number | null>(null);
  const playIntentRef = useRef(false);
  const currentIdRef = useRef(currentId);
  currentIdRef.current = currentId;
  const queueRef = useRef<QueueSnapshot | null>(queue);
  queueRef.current = queue;
  const tracksRefForError = useRef<Track[]>(tracks);
  tracksRefForError.current = tracks;
  const baiduStatusRef = useRef<BaiduStatus | null>(baiduStatus);
  baiduStatusRef.current = baiduStatus;
  const playlistRawRef = useRef<string | null>(initialPlaylistState.raw);
  const playlistsDirtyRef = useRef(false);
  const initialSeekPendingRef = useRef(true);
  const storageWriteWarnedRef = useRef(false);

  const EMPTY_TRACK: Track = useMemo(
    () => ({
      id: "__empty__",
      title: "还没有曲目",
      artist: "从媒体库添加音乐",
      sourceLabel: "",
      kind: "demo",
      src: "",
      duration: 0,
      peaks: EVENING_PEAKS,
    }),
    [],
  );
  const current = useMemo(
    () => tracks.find((t) => t.id === currentId) ?? tracks[0] ?? EMPTY_TRACK,
    [tracks, currentId, EMPTY_TRACK],
  );
  /** Effective queue: a playlist snapshot, or the whole library when null. */
  const queueTracks = useMemo(() => {
    if (!queue) return tracks;
    const byId = new Map(tracks.map((track) => [track.id, track]));
    return queue.trackIds
      .map((id) => byId.get(id))
      .filter((track): track is Track => Boolean(track));
  }, [queue, tracks]);
  const currentIndex = queueTracks.findIndex((t) => t.id === current?.id);
  const hasCurrentTrack = current.id !== "__empty__";
  const queuePlaylist = queue ? playlists.find((p) => p.id === queue.playlistId) ?? null : null;
  /** Whether the snapshot still equals the playlist's current effective order. */
  const queueFollowsPlaylist = useCallback(
    (playlist: Playlist | null) => {
      if (!playlist || !queue || queue.playlistId !== playlist.id) return false;
      const validIds = new Set(tracks.map((track) => track.id));
      const currentIds = playlist.trackIds.filter((id) => validIds.has(id));
      return (
        currentIds.length === queue.trackIds.length &&
        currentIds.every((id, index) => id === queue.trackIds[index])
      );
    },
    [queue, tracks],
  );
  const queueSourceLabel = useMemo(() => {
    if (!queue) return "全库";
    return queueFollowsPlaylist(queuePlaylist)
      ? `歌单「${queuePlaylist?.name ?? ""}」`
      : "当前队列";
  }, [queue, queuePlaylist, queueFollowsPlaylist]);
  const activePlaylist = useMemo(
    () => playlists.find((playlist) => playlist.id === activePlaylistId) ?? null,
    [playlists, activePlaylistId],
  );
  const activePlaylistTracks = useMemo(() => {
    if (!activePlaylist) return [] as Track[];
    const byId = new Map(tracks.map((track) => [track.id, track]));
    return activePlaylist.trackIds
      .map((id) => byId.get(id))
      .filter((track): track is Track => Boolean(track));
  }, [activePlaylist, tracks]);
  const totalPlaylistTracks = useMemo(
    () => playlists.reduce((sum, playlist) => sum + playlist.trackIds.length, 0),
    [playlists],
  );

  const showToast = useCallback(
    (title: string, description?: string, actions?: ToastData["actions"], modeHint = false) => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      setToast({ id: Date.now(), title, description, actions, modeHint });
      toastTimerRef.current = window.setTimeout(() => setToast(null), modeHint ? 1300 : 3600);
    },
    [],
  );

  /* --------------------------- baidu connection ---------------------------- */

  /**
   * Drop Baidu tracks for one expired/rotated session (or all sessions when
   * omitted). Effective queue/playlist references are pruned by the tracks
   * effect; the current item follows a safe queue neighbor or library fallback.
   */
  const removeBaiduTracksBySession = useCallback((sessionId?: string) => {
    setTracks((prev) => {
      const removedIds = new Set(
        prev
          .filter(
            (track) =>
              track.kind === "baidu" &&
              (sessionId === undefined || track.baiduSessionId === sessionId),
          )
          .map((track) => track.id),
      );
      if (removedIds.size === 0) return prev;
      const next = prev.filter((track) => !removedIds.has(track.id));
      setFavorites((favorites) => {
        if (![...removedIds].some((id) => favorites.has(id))) return favorites;
        const updated = new Set(favorites);
        removedIds.forEach((id) => updated.delete(id));
        return updated;
      });
      if (removedIds.has(currentIdRef.current)) {
        const neighbor = nextQueueIdAfterRemoval(
          removedIds,
          queueRef.current,
          prev,
          currentIdRef.current,
        );
        const fallbackId = neighbor ?? next[0]?.id ?? "";
        playIntentRef.current = false;
        setCurrentId(fallbackId);
        if (!fallbackId) {
          setPlaying(false);
          const el = audioRef.current;
          if (el) {
            el.pause();
            el.removeAttribute("src");
            el.load();
          }
        }
      }
      return next;
    });
  }, []);

  const applyBaiduStatus = useCallback(
    (status: BaiduStatus) => {
      const previous = baiduStatusRef.current;
      // A fresh auth success rotates sessionId; old media URLs then 401, so
      // drop only the previous session's baidu tracks.
      if (
        status.connected &&
        status.sessionId &&
        previous?.connected &&
        previous.sessionId &&
        previous.sessionId !== status.sessionId
      ) {
        removeBaiduTracksBySession(previous.sessionId);
      }
      setBaiduStatus(status);
      setBaiduStatusState("ok");
      setBaiduStatusError("");
      if (status.connected) {
        setBaiduAuthMessage("");
        setBaiduPathStack((prev) => (prev.length === 0 && status.roots.length === 1 ? [status.roots[0]] : prev));
      }
      return status;
    },
    [removeBaiduTracksBySession],
  );

  const refreshBaiduStatus = useCallback(async (): Promise<BaiduStatus | null> => {
    try {
      const status = await baiduRequest<BaiduStatus>("/status");
      applyBaiduStatus(status);
      return status;
    } catch (err) {
      const unavailable = err instanceof Error && (err as Error & { unavailable?: boolean }).unavailable;
      setBaiduStatusState(unavailable ? "error" : "ok");
      setBaiduStatusError(
        unavailable
          ? "本机网盘服务未运行。请在 player 目录运行 npm run dev:baidu 后重试。"
          : err instanceof Error
            ? err.message
            : "无法获取网盘状态。",
      );
      return null;
    }
  }, [applyBaiduStatus]);

  // Initial status probe: the plain static dev environment simply shows the
  // "service not configured" guidance and keeps all local/demo features.
  useEffect(() => {
    void refreshBaiduStatus();
  }, [refreshBaiduStatus]);

  // Poll while the login popup is open, and re-check when the original window
  // regains focus (user returns from the consent page).
  useEffect(() => {
    if (!baiduConnecting) return;
    const tick = () => {
      void refreshBaiduStatus().then((status) => {
        if (status?.connected) setBaiduConnecting(false);
      });
    };
    baiduPollTimerRef.current = window.setInterval(tick, 2000);
    const onFocus = () => tick();
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      if (baiduPollTimerRef.current) window.clearInterval(baiduPollTimerRef.current);
      baiduPollTimerRef.current = null;
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [baiduConnecting, refreshBaiduStatus]);

  // Close/release the popup reference on unmount.
  useEffect(() => {
    return () => {
      baiduLoginWindowRef.current?.close();
    };
  }, []);

  const startBaiduLogin = useCallback(() => {
    setBaiduAuthMessage("");
    setBaiduNotice("");
    // New tab with noopener; the callback page guides the user back here.
    const win = window.open(baiduLoginUrl(), "_blank", "noopener");
    baiduLoginWindowRef.current = win;
    setBaiduConnecting(true);
    showToast("已打开百度授权页", "请在新标签页完成授权，完成后会自动连接。");
  }, [showToast]);

  const cancelBaiduConnecting = useCallback(() => {
    setBaiduConnecting(false);
    try {
      baiduLoginWindowRef.current?.close();
    } catch {
      /* popup may already be gone */
    }
    baiduLoginWindowRef.current = null;
  }, []);

  const disconnectBaidu = useCallback(async () => {
    try {
      await baiduRequest("/logout", { method: "POST" });
    } catch {
      // Even if the service is unreachable, clear local baidu state below.
    }
    setBaiduConnecting(false);
    setBaiduStatus((prev) => (prev ? { ...prev, connected: false, sessionId: undefined, roots: [] } : prev));
    setBaiduPathStack([]);
    setBaiduNodes({});
    setBaiduNotice("");
    // Remove every real baidu track; other sources are preserved. Playlist and
    // effective queue references then drop via the tracks change.
    removeBaiduTracksBySession();
    showToast("已断开百度网盘", "网盘中的曲目已从媒体库、歌单和队列移除。");
  }, [removeBaiduTracksBySession, showToast]);

  /* --------------------------- baidu folder browser ------------------------ */

  const patchBaiduNode = useCallback((path: string, patch: Partial<BaiduNode>) => {
    setBaiduNodes((prev) => {
      const existing = prev[path];
      if (!existing) return prev;
      return { ...prev, [path]: { ...existing, ...patch } };
    });
  }, []);

  const loadBaiduDir = useCallback(
    async (dir: string, start = 0, append = false) => {
      const seq = ++baiduReqSeqRef.current;
      const requestSession = baiduStatusRef.current?.sessionId;
      setBaiduNotice("");
      setBaiduNodes((prev) => {
        const existing = prev[dir];
        return {
          ...prev,
          [dir]: existing
            ? { ...existing, loadingMore: append, error: "" }
            : { path: dir, name: dir.split("/").filter(Boolean).pop() ?? "网盘", entries: [], start, nextStart: null, loadingMore: false, loaded: false, error: "" },
        };
      });
      try {
        const result = await baiduRequest<BaiduListResult>(
          `/list?dir=${encodeURIComponent(dir)}&start=${start}`,
        );
        if (seq !== baiduReqSeqRef.current) return; // stale response; newer navigation won
        setBaiduNodes((prev) => {
          const existing = prev[dir];
          const entries = append && existing ? [...existing.entries, ...result.items] : result.items;
          return {
            ...prev,
            [dir]: {
              path: dir,
              name: dir.split("/").filter(Boolean).pop() || "全部文件",
              entries,
              start,
              nextStart: result.nextStart,
              loadingMore: false,
              loaded: true,
              error: "",
            },
          };
        });
        if (result.items.length === 0 && !append) {
          // empty handled by UI
        }
      } catch (err) {
        if (seq !== baiduReqSeqRef.current) return;
        const status = err instanceof Error ? (err as Error & { status?: number }).status : undefined;
        const message =
          status === 401
            ? "网盘授权已过期，请重新连接。"
            : err instanceof Error
              ? err.message
              : "读取目录失败，请重试。";
        if (status === 401) {
          // A re-auth may have completed while this old request was in flight.
          if (requestSession && baiduStatusRef.current?.sessionId === requestSession) {
            setBaiduStatus((prev) => (prev ? { ...prev, connected: false, sessionId: undefined } : prev));
            setBaiduAuthMessage(message);
            removeBaiduTracksBySession(requestSession);
          }
        }
        setBaiduNodes((prev) => {
          const existing = prev[dir];
          return {
            ...prev,
            [dir]: {
              path: dir,
              name: existing?.name ?? dir.split("/").filter(Boolean).pop() ?? "网盘",
              entries: existing?.entries ?? [],
              start,
              nextStart: existing?.nextStart ?? null,
              loadingMore: false,
              loaded: existing?.loaded ?? false,
              error: message,
            },
          };
        });
      }
    },
    [removeBaiduTracksBySession],
  );

  const enterBaiduRoot = useCallback(
    (root: string) => {
      setBaiduPathStack([root]);
      void loadBaiduDir(root, 0);
    },
    [loadBaiduDir],
  );

  const openBaiduDir = useCallback(
    (path: string) => {
      setBaiduPathStack((prev) => [...prev, path]);
      if (!baiduNodes[path]?.loaded) void loadBaiduDir(path, 0);
    },
    [baiduNodes, loadBaiduDir],
  );

  const backBaiduDir = useCallback(() => {
    setBaiduPathStack((prev) => {
      if (prev.length <= 1) return prev;
      const next = prev.slice(0, -1);
      return next;
    });
  }, []);

  const loadMoreBaidu = useCallback(() => {
    const dir = baiduPathStack[baiduPathStack.length - 1];
    const node = dir ? baiduNodes[dir] : undefined;
    if (!dir || !node || node.loadingMore || node.nextStart === null) return;
    void loadBaiduDir(dir, node.nextStart, true);
  }, [baiduPathStack, baiduNodes, loadBaiduDir]);

  // After a fresh connection: a single authorized root enters directly; with
  // multiple roots the user picks one. Track the session so a re-auth (new id)
  // re-runs this exactly once.
  const autoEnteredSessionRef = useRef<string | null>(null);
  useEffect(() => {
    if (!baiduStatus?.connected || !baiduStatus.sessionId) return;
    if (autoEnteredSessionRef.current === baiduStatus.sessionId) return;
    autoEnteredSessionRef.current = baiduStatus.sessionId;
    if (baiduStatus.roots.length === 1) {
      setBaiduPathStack([baiduStatus.roots[0]]);
      void loadBaiduDir(baiduStatus.roots[0], 0);
    } else {
      setBaiduPathStack([]);
      setBaiduNodes({});
    }
  }, [baiduStatus, loadBaiduDir]);

  const baiduCurrentPath = baiduPathStack[baiduPathStack.length - 1] ?? "";
  const baiduCurrentNode = baiduCurrentPath ? baiduNodes[baiduCurrentPath] : undefined;
  const baiduServiceUnavailable = baiduStatusState === "error";
  const baiduChecking = baiduStatusState === "loading";
  const baiduConfigured = baiduStatus?.configured ?? false;
  const baiduRoots = baiduStatus?.roots ?? [];
  const baiduConnected = Boolean(baiduStatus?.connected && baiduStatus.sessionId);

  /* ------------------------------ media wiring ----------------------------- */

  // One persistent playsInline media element: switching 只听/视频 never reloads.
  useEffect(() => {
    const el = audioRef.current;
    if (!el || !current) return;
    setLoadError(null);
    setPlaying(false);
    setTime(0);
    setDuration(current.duration || 0);
    if (!current.src) {
      // Empty queue placeholder: detach the media element without errors.
      playIntentRef.current = false;
      el.removeAttribute("src");
      el.load();
      return;
    }
    el.src = current.src;
    el.defaultPlaybackRate = rate;
    el.playbackRate = rate;
    el.volume = volume;
    el.muted = muted;
    el.load();

    const onLoadedMetadata = () => {
      // 01:32 is only the designed paused frame on the very first open;
      // every later selection (including switching back) starts at zero.
      if (initialSeekPendingRef.current) {
        initialSeekPendingRef.current = false;
        try {
          if (current.id === "demo-evening") el.currentTime = INITIAL_TIME;
        } catch {
          /* seek not ready yet; appearance-only position */
        }
      }
      // Unified play intent: start as soon as metadata is available.
      if (playIntentRef.current) {
        playIntentRef.current = false;
        void handlePlay();
      }
    };
    el.addEventListener("loadedmetadata", onLoadedMetadata);
    return () => {
      el.removeEventListener("loadedmetadata", onLoadedMetadata);
      el.removeAttribute("src");
      el.load();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.id]);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    el.playbackRate = rate;
  }, [rate]);
  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    el.volume = volume;
    el.muted = muted;
  }, [volume, muted]);

  // Cleanup object URLs on unmount.
  useEffect(() => {
    const urls = objectUrlsRef.current;
    return () => {
      urls.forEach((u) => URL.revokeObjectURL(u));
      urls.clear();
    };
  }, []);

  const handlePlay = useCallback(async () => {
    const el = audioRef.current;
    if (!el || !current) return;
    setLoadError(null);
    try {
      await el.play();
    } catch (err) {
      const name = err instanceof DOMException ? err.name : "";
      if (name === "NotAllowedError") {
        showToast("浏览器拦截了自动播放", "请再次点击播放按钮开始播放。");
      } else if (name === "NotSupportedError") {
        setLoadError("当前浏览器不支持该媒体格式，可换一个文件或链接。");
      } else {
        setLoadError("媒体暂时无法播放，请重试或更换来源。");
      }
    }
  }, [current, showToast]);

  const togglePlay = useCallback(() => {
    const el = audioRef.current;
    if (!el) return;
    if (el.paused) void handlePlay();
    else el.pause();
  }, [handlePlay]);

  const seekTo = useCallback(
    (t: number) => {
      const el = audioRef.current;
      const d = duration || current?.duration || 0;
      const clamped = Math.max(0, Math.min(d || t, t));
      setTime(clamped);
      if (el && el.src) {
        try {
          el.currentTime = clamped;
        } catch {
          /* metadata not ready yet */
        }
      }
    },
    [duration, current],
  );

  const stopTimer = useCallback(() => {
    setTimerMin(null);
    setTimerEndsAt(null);
    setTimerRemain(null);
    endAtRef.current = null;
  }, []);

  // Sleep timer tick.
  useEffect(() => {
    if (!timerEndsAt) return;
    const tick = () => {
      const remain = Math.max(0, Math.round((timerEndsAt - Date.now()) / 1000));
      setTimerRemain(remain);
      if (remain <= 0) {
        audioRef.current?.pause();
        stopTimer();
        showToast("定时已到", "已暂停播放。");
      }
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [timerEndsAt, stopTimer, showToast]);

  const startTimer = (minutes: number) => {
    const ends = Date.now() + minutes * 60_000;
    endAtRef.current = ends;
    setTimerMin(minutes);
    setTimerEndsAt(ends);
    setTimerRemain(minutes * 60);
    setSheet(null);
    showToast(`将在 ${minutes} 分钟后暂停`);
  };

  /* ------------------------------ queue logic ------------------------------ */

  const playTrack = useCallback(
    (id: string, autoplay = true) => {
      setMode("listen");
      if (id === currentIdRef.current) {
        // Re-selecting the same track must also (re)start playback.
        if (autoplay) void handlePlay();
        return;
      }
      playIntentRef.current = autoplay;
      setCurrentId(id);
    },
    [handlePlay],
  );

  const goNext = useCallback(
    (auto = false) => {
      if (queueTracks.length === 0) return;
      if (auto && playMode === "normal" && currentIndex === queueTracks.length - 1) {
        // Normal mode ends at the last queue item; the media has already ended.
        setPlaying(false);
        return;
      }
      if (auto && (playMode === "repeat-one" || queueTracks.length === 1)) {
        // Natural end in repeat-one, or a single-item queue: restart in place.
        const el = audioRef.current;
        if (el) {
          try {
            el.currentTime = 0;
          } catch {
            /* noop */
          }
          void handlePlay();
        }
        return;
      }
      let nextIndex: number;
      if (playMode === "shuffle" && queueTracks.length > 1) {
        // Pick a non-zero offset so the next track always differs from current.
        const offset = 1 + Math.floor(Math.random() * (queueTracks.length - 1));
        nextIndex = (currentIndex + offset) % queueTracks.length;
      } else {
        nextIndex = (currentIndex + 1) % queueTracks.length;
      }
      playTrack(queueTracks[nextIndex].id, true);
    },
    [queueTracks, currentIndex, playMode, playTrack, handlePlay],
  );

  const goPrev = useCallback(() => {
    if (queueTracks.length === 0) return;
    const prevIndex = (currentIndex - 1 + queueTracks.length) % queueTracks.length;
    playTrack(queueTracks[prevIndex].id, true);
  }, [currentIndex, queueTracks, playTrack]);

  const toggleFavorite = (id: string) => {
    setFavorites((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  /* ---------------------------- playlist actions --------------------------- */

  const playFromLibrary = useCallback(
    (id: string) => {
      // Any direct library selection (and user-added media below) returns the
      // playback source to the full library.
      setQueue(null);
      playTrack(id, true);
    },
    [playTrack],
  );

  const playPlaylist = useCallback(
    (playlistId: string, startTrackId?: string) => {
      const playlist = playlists.find((item) => item.id === playlistId);
      if (!playlist) return;
      const validIds = new Set(tracks.map((track) => track.id));
      const orderedIds = playlist.trackIds.filter((id) => validIds.has(id));
      if (orderedIds.length === 0) {
        showToast("歌单里还没有可播放的曲目", "请先从媒体库添加歌曲。");
        return;
      }
      const targetId =
        startTrackId && orderedIds.includes(startTrackId) ? startTrackId : orderedIds[0];
      setQueue({ playlistId, trackIds: orderedIds });
      playTrack(targetId, true);
    },
    [playlists, tracks, playTrack, showToast],
  );

  const returnToFullLibrary = useCallback(() => {
    setQueue(null);
    showToast("已返回全库播放");
  }, [showToast]);

  const createPlaylist = () => {
    const error = validatePlaylistName(newPlaylistName, playlists);
    setPlaylistNameError(error);
    if (error) return;
    const name = normalizePlaylistName(newPlaylistName);
    playlistsDirtyRef.current = true;
    setPlaylists((prev) => [...prev, { id: createPlaylistId(), name, trackIds: [] }]);
    setNewPlaylistName("");
    keyboard.hide();
    showToast("已创建歌单", name);
  };

  const beginRenamePlaylist = (playlist: Playlist) => {
    setEditingPlaylistId(playlist.id);
    setRenameDraft(playlist.name);
    setConfirmDeleteId(null);
    setPlaylistNameError("");
  };

  const cancelRenamePlaylist = () => {
    setEditingPlaylistId(null);
    setRenameDraft("");
    setPlaylistNameError("");
    keyboard.hide();
  };

  const commitRenamePlaylist = () => {
    if (!editingPlaylistId) return;
    const error = validatePlaylistName(renameDraft, playlists, editingPlaylistId);
    setPlaylistNameError(error);
    if (error) return;
    const name = normalizePlaylistName(renameDraft);
    playlistsDirtyRef.current = true;
    setPlaylists((prev) =>
      prev.map((playlist) =>
        playlist.id === editingPlaylistId ? { ...playlist, name } : playlist,
      ),
    );
    setEditingPlaylistId(null);
    setRenameDraft("");
    keyboard.hide();
    showToast("已重命名歌单", name);
  };

  const deletePlaylist = (id: string) => {
    playlistsDirtyRef.current = true;
    setPlaylists((prev) => prev.filter((playlist) => playlist.id !== id));
    setConfirmDeleteId(null);
    setEditingPlaylistId((prev) => (prev === id ? null : prev));
    // Deleting a playlist removes only its definition. The queue snapshot is a
    // copy, so current playback, progress, mode and queue order stay untouched;
    // the queue source simply becomes "当前队列" until the user returns to 全库.
    if (activePlaylistId === id) {
      setActivePlaylistId(null);
      setPickIds([]);
      setSheet("playlists");
    }
    showToast("已删除歌单", "当前队列与播放不受影响，歌曲与收藏仍保留。");
  };

  const confirmDeletePlaylist = confirmDeleteId
    ? playlists.find((playlist) => playlist.id === confirmDeleteId) ?? null
    : null;

  const openPlaylistDetail = (id: string) => {
    keyboard.hide();
    setActivePlaylistId(id);
    setPickIds([]);
    setPlaylistNameError("");
    setSheet("playlist");
  };

  const openPlaylistPicker = () => {
    keyboard.hide();
    setPickIds([]);
    setSheet("playlist-add");
  };

  const backToPlaylists = () => {
    keyboard.hide();
    setPickIds([]);
    setSheet("playlists");
  };

  const movePlaylistTrack = (trackId: string, direction: -1 | 1) => {
    if (!activePlaylistId) return;
    playlistsDirtyRef.current = true;
    setPlaylists((prev) =>
      prev.map((playlist) => {
        if (playlist.id !== activePlaylistId) return playlist;
        const index = playlist.trackIds.indexOf(trackId);
        const target = index + direction;
        if (index < 0 || target < 0 || target >= playlist.trackIds.length) return playlist;
        const trackIds = [...playlist.trackIds];
        [trackIds[index], trackIds[target]] = [trackIds[target], trackIds[index]];
        return { ...playlist, trackIds };
      }),
    );
    keyboard.hide();
  };

  const removePlaylistTrack = (trackId: string) => {
    if (!activePlaylistId) return;
    playlistsDirtyRef.current = true;
    setPlaylists((prev) =>
      prev.map((playlist) =>
        playlist.id === activePlaylistId
          ? { ...playlist, trackIds: playlist.trackIds.filter((id) => id !== trackId) }
          : playlist,
      ),
    );
    showToast("已从歌单移除", "歌曲仍在媒体库中。");
  };

  const togglePick = (id: string) => {
    setPickIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  };

  const addPickedToPlaylist = () => {
    if (!activePlaylist) return;
    const existing = new Set(activePlaylist.trackIds);
    const valid = new Set(tracks.map((track) => track.id));
    const toAdd = pickIds.filter((id) => valid.has(id) && !existing.has(id));
    if (toAdd.length === 0) {
      showToast("没有可添加的曲目", "所选曲目已在歌单中。");
      return;
    }
    playlistsDirtyRef.current = true;
    setPlaylists((prev) =>
      prev.map((playlist) =>
        playlist.id === activePlaylist.id
          ? { ...playlist, trackIds: [...playlist.trackIds, ...toAdd] }
          : playlist,
      ),
    );
    setPickIds([]);
    setSheet("playlist");
    showToast("已添加到歌单", `${toAdd.length} 首`);
  };

  // Drop references to media removed from the library (manual delete, Baidu
  // session rotation or disconnect). Playlists stay; only stale members go.
  useEffect(() => {
    const validIds = new Set(tracks.map((track) => track.id));
    setPlaylists((prev) => {
      let changed = false;
      const next = prev.map((playlist) => {
        const trackIds = playlist.trackIds.filter((id) => validIds.has(id));
        if (trackIds.length === playlist.trackIds.length) return playlist;
        changed = true;
        return { ...playlist, trackIds };
      });
      if (changed) playlistsDirtyRef.current = true;
      return changed ? next : prev;
    });
    setQueue((prev) => {
      if (!prev) return prev;
      const trackIds = prev.trackIds.filter((id) => validIds.has(id));
      if (trackIds.length === prev.trackIds.length) return prev;
      if (trackIds.length === 0) return null;
      return { ...prev, trackIds };
    });
  }, [tracks]);

  // Persist only playlists plus built-in IDs and minimal recoverable HTTP links.
  // Session-only IDs (local blob, real Baidu, unsafe links) are never written.
  const persistPlaylists = useCallback(() => {
    const byId = new Map(tracks.map((track) => [track.id, track]));
    const savedById = new Map<string, PersistedTrack>();
    const savedPlaylists = playlists.map((playlist) => ({
      ...playlist,
      trackIds: playlist.trackIds.filter((id) => {
        const track = byId.get(id);
        if (!track) return false;
        if (track.demo) return true;
        const saved = toPersistedTrack(track, isNativeApp);
        if (!saved) return false;
        savedById.set(saved.id, saved);
        return true;
      }),
    }));
    const raw = serializePlaylistStore(savedPlaylists, [...savedById.values()]);
    if (raw === playlistRawRef.current) return;

    const warnOnce = (title: string, description: string) => {
      if (storageWriteWarnedRef.current) return;
      storageWriteWarnedRef.current = true;
      showToast(title, description);
    };

    const currentRaw = readPlaylistRaw();
    if (currentRaw !== playlistRawRef.current) {
      // Another tab (or a newer app version) changed the store since our last
      // read/write. Never clobber it; the user is told to refresh.
      if (currentRaw !== null && isForeignPlaylistStore(currentRaw)) {
        warnOnce("歌单数据格式已更新", "为避免覆盖其他版本，本次修改未写入本机。");
      } else {
        warnOnce("歌单已在其他页面更新", "本次修改未保存，请刷新后重试。");
      }
      return;
    }
    if (currentRaw && isForeignPlaylistStore(currentRaw)) {
      warnOnce("歌单数据格式已更新", "为避免覆盖其他版本，本次修改未写入本机。");
      return;
    }
    if (!writePlaylistRaw(raw)) {
      warnOnce("歌单未能保存", "浏览器禁止写入本地存储，本次修改仅在当前页面有效。");
      return;
    }
    playlistRawRef.current = raw;
  }, [playlists, tracks, showToast]);

  useEffect(() => {
    // Initial load already reflects the stored data; unrelated playback or
    // media metadata changes must not rewrite localStorage.
    if (!playlistsDirtyRef.current) return;
    persistPlaylists();
    // Only playlist mutations (marks below) trigger a write.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playlists]);

  /* ------------------------------ adding media ----------------------------- */

  const addTracks = useCallback(
    (incoming: Track[], options?: { autoplayFirst?: boolean; dedupe?: boolean }) => {
      if (incoming.length === 0) return;
      let addedCount = incoming.length;
      setTracks((prev) => {
        // Baidu selections dedupe by sessionId + fs_id inside the track id;
        // other sources keep their existing append behaviour.
        const existing = new Set(options?.dedupe ? prev.map((t) => t.id) : []);
        const fresh = options?.dedupe ? incoming.filter((t) => !existing.has(t.id)) : incoming;
        addedCount = fresh.length;
        if (fresh.length === 0) return prev;
        return [...prev, ...fresh];
      });
      setFilter("all");
      if (options?.autoplayFirst !== false) {
        // User-added files start immediately; imported video defaults to 只听.
        setMode("listen");
        setQueue(null);
        const first = incoming[0];
        if (first.id === currentIdRef.current) {
          void handlePlay();
        } else {
          playIntentRef.current = true;
          setCurrentId(first.id);
        }
        showToast(
          addedCount > 0 ? `已添加 ${addedCount} 首` : "该曲目已在媒体库",
          incoming[0].title,
        );
      }
    },
    [showToast],
  );

  /** Select one real baidu entry: dedupe by session+fs_id and play via shared path. */
  const selectBaiduEntry = useCallback(
    (entry: BaiduEntry) => {
      const sessionId = baiduStatus?.sessionId;
      if (!sessionId) {
        setBaiduAuthMessage("连接已失效，请重新连接百度网盘。");
        return;
      }
      const id = baiduTrackKey(sessionId, entry.id);
      const track: Track = {
        id,
        title: entry.name.replace(/\.[^.]+$/, "") || entry.name,
        artist: "百度网盘",
        sourceLabel: "百度网盘",
        kind: "baidu",
        src: baiduMediaUrl(sessionId, entry.id),
        duration: 0,
        peaks: makePeaks(hashStringSeed(entry.id)),
        video: entry.video,
        baiduFsId: entry.id,
        baiduSessionId: sessionId,
        baiduPath: entry.path,
        sizeLabel: entry.size ? formatSize(entry.size) : undefined,
      };
      addTracks([track], { dedupe: true });
    },
    [baiduStatus?.sessionId, addTracks],
  );

  const handleLocalFiles = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const accepted: Track[] = [];
    Array.from(files).forEach((file, index) => {
      const isMedia =
        file.type.startsWith("audio/") ||
        file.type.startsWith("video/") ||
        /\.(mp3|m4a|aac|wav|flac|ogg|opus|mp4|mov|mkv|webm|avi)$/i.test(file.name);
      if (!isMedia) return;
      const blobUrl = URL.createObjectURL(file);
      objectUrlsRef.current.add(blobUrl);
      const isVideo = file.type.startsWith("video/") || /\.(mp4|mov|mkv|webm|avi)$/i.test(file.name);
      const baseName = file.name.replace(/\.[^.]+$/, "");
      accepted.push({
        id: `local-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 7)}`,
        title: baseName || "本地音频",
        artist: "本地文件",
        sourceLabel: "本地文件",
        kind: "local",
        src: blobUrl,
        duration: 0,
        peaks: makePeaks(Date.now() % 100000 + index),
        video: isVideo,
        blobUrl,
        sizeLabel: formatSize(file.size),
      });
    });
    if (accepted.length === 0) {
      showToast("未识别到音视频文件", "请选择 MP3、M4A、WAV、MP4 等格式。");
      return;
    }
    setSheet(null);
    addTracks(accepted);
  };

  const validateHttpUrl = (raw: string) => {
    try {
      const u = new URL(raw.trim());
      if (u.protocol !== "http:" && u.protocol !== "https:") return null;
      return u.toString();
    } catch {
      return null;
    }
  };

  const submitLink = () => {
    keyboard.hide();
    const url = validateHttpUrl(linkUrl);
    if (isNativeApp && url?.startsWith("http:")) {
      setLinkError("手机应用仅支持 HTTPS 音视频直链，请使用 https:// 地址。");
      return;
    }
    if (!url) {
      setLinkError("请输入以 http:// 或 https:// 开头的音视频直链。");
      return;
    }
    // Extensionless addresses and an empty title are both allowed.
    const rawName = url.split("/").pop()?.split("?")[0]?.split("#")[0] ?? "";
    let guessedTitle = "网络音频";
    try {
      guessedTitle = decodeURIComponent(rawName).replace(/\.[^.]+$/, "") || "网络音频";
    } catch {
      // Malformed percent-escape in the URL: fall back to the raw path segment.
      guessedTitle = rawName.replace(/\.[^.]+$/, "") || "网络音频";
    }
    const title = linkTitle.trim() || guessedTitle;
    const track: Track = {
      id: `http-${Date.now()}`,
      title,
      artist: "HTTP 链接",
      sourceLabel: "HTTP 直链",
      kind: "http",
      src: url,
      duration: 0,
      peaks: makePeaks(Date.now() % 90000),
      video: /\.(mp4|mov|mkv|webm|avi)(\?|#|$)/i.test(url),
    };
    setLinkError("");
    setLinkUrl("");
    setLinkTitle("");
    setSheet(null);
    addTracks([track]);
  };

  const addBaiduSample = (sample: Track) => {
    const existing = tracks.some((t) => t.id === sample.id);
    if (!existing) {
      setTracks((prev) => [...prev, sample]);
    }
    setSheet(null);
    setMode("listen");
    setQueue(null);
    if (sample.id === currentIdRef.current) {
      void handlePlay();
    } else {
      playIntentRef.current = true;
      setCurrentId(sample.id);
    }
    showToast("已加入内置演示", sample.title);
  };

  /* ------------------------------ output devices --------------------------- */

  type OutputSinkElement = HTMLVideoElement & {
    setSinkId?: (sinkId: string) => Promise<void>;
  };
  type SelectAudioOutputFn = () => Promise<MediaDeviceInfo>;
  type BluetoothGattLike = {
    connected: boolean;
    connect: () => Promise<BluetoothGattLike>;
    disconnect: () => void;
  };
  type BluetoothDeviceLike = {
    id: string;
    name?: string;
    gatt?: BluetoothGattLike | null;
    addEventListener?: (type: string, listener: () => void) => void;
    removeEventListener?: (type: string, listener: () => void) => void;
  };
  type BluetoothApiLike = {
    requestDevice: (options: { acceptAllDevices?: boolean }) => Promise<BluetoothDeviceLike>;
  };
  type BluetoothNavigatorLike = Navigator & {
    bluetooth?: BluetoothApiLike;
  };

  const getBluetooth = useCallback((): BluetoothApiLike | null => {
    const api = (navigator as BluetoothNavigatorLike).bluetooth;
    return window.isSecureContext && api ? api : null;
  }, []);

  const getMediaDevices = useCallback(
    (): (MediaDevices & { selectAudioOutput?: SelectAudioOutputFn }) | undefined =>
      navigator.mediaDevices as MediaDevices & { selectAudioOutput?: SelectAudioOutputFn },
    [],
  );

  // 打开面板、手动刷新、页面重新可见及 devicechange 时枚举 audiooutput
  const loadOutputs = useCallback(async () => {
    const mediaDevices = getMediaDevices();
    if (!mediaDevices?.enumerateDevices) {
      setOutputHint("当前环境不支持枚举输出设备，可使用系统音频输出选择。");
      return;
    }
    try {
      const devices = await mediaDevices.enumerateDevices();
      const seen = new Set<string>();
      const outs: MediaDeviceInfo[] = [];
      for (const device of devices) {
        if (device.kind !== "audiooutput" || !device.deviceId) continue;
        // “系统默认输出”行已代表 default / communications，避免重复
        if (device.deviceId === "default" || device.deviceId === "communications") continue;
        if (seen.has(device.deviceId)) continue;
        seen.add(device.deviceId);
        outs.push(device);
      }
      setAudioOutputs(outs);
      setOutputHint("");
    } catch {
      setOutputHint("浏览器未授权设备信息，可在系统声音设置中切换输出。");
    }
  }, [getMediaDevices]);

  // 已选输出设备消失（如蓝牙耳机断电/离开）：暂停并回退系统默认，避免突然外放
  useEffect(() => {
    const ids = new Set(audioOutputs.map((d) => d.deviceId));
    const known = knownOutputIdsRef.current;
    const lostId = outputId;
    if (lostId && !ids.has(lostId) && (!known || known.has(lostId))) {
      const el = audioRef.current as OutputSinkElement | null;
      el?.pause();
      if (el?.setSinkId) {
        el.setSinkId("").catch(() => undefined);
      }
      setOutputId("");
      showToast("蓝牙输出已断开", "已暂停播放并切回系统默认输出，避免突然外放。");
    }
    knownOutputIdsRef.current = ids;
  }, [audioOutputs, outputId, showToast]);

  useEffect(() => {
    setOutputPickerSupported(typeof getMediaDevices()?.selectAudioOutput === "function");
    setBleSupported(Boolean(getBluetooth()));
  }, [getBluetooth, getMediaDevices]);

  useEffect(() => {
    const handleDeviceChange = () => {
      void loadOutputs();
    };
    const handleVisibility = () => {
      if (document.visibilityState === "visible") void loadOutputs();
    };
    const mediaDevices = getMediaDevices();
    mediaDevices?.addEventListener?.("devicechange", handleDeviceChange);
    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("focus", handleDeviceChange);
    return () => {
      mediaDevices?.removeEventListener?.("devicechange", handleDeviceChange);
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("focus", handleDeviceChange);
    };
  }, [getMediaDevices, loadOutputs]);

  const applyOutputSink = useCallback(async (id: string) => {
    const el = audioRef.current as OutputSinkElement | null;
    if (!el || typeof el.setSinkId !== "function") {
      setOutputHint("此浏览器不支持网页内切换输出设备，请使用系统声音设置。");
      return false;
    }
    await el.setSinkId(id);
    // 仅在切换成功后更新勾选
    setOutputId(id);
    return true;
  }, []);

  const chooseOutput = useCallback(
    async (id: string) => {
      if (outputBusyRef.current) return;
      outputBusyRef.current = true;
      setOutputBusy(true);
      try {
        const ok = await applyOutputSink(id);
        if (ok) showToast(id === "" ? "已使用系统默认输出" : "已切换音频输出");
      } catch {
        setOutputHint("切换失败，设备可能已断开，请重新选择输出。");
        showToast("无法切换输出设备", "请确认设备仍在连接，或使用系统声音设置。");
      } finally {
        outputBusyRef.current = false;
        setOutputBusy(false);
      }
    },
    [applyOutputSink, showToast],
  );

  // 支持时在用户点击中直接调用 selectAudioOutput()
  const pickOutputDevice = useCallback(async () => {
    if (outputBusyRef.current) return;
    const mediaDevices = getMediaDevices();
    if (typeof mediaDevices?.selectAudioOutput !== "function") {
      setOutputHint("当前浏览器不支持设备选择器，可在下方列表选择，或使用系统声音设置。");
      return;
    }
    outputBusyRef.current = true;
    setOutputBusy(true);
    try {
      const device = await mediaDevices.selectAudioOutput();
      if (!device?.deviceId) throw new Error("empty-output-device");
      const pickedId = device.deviceId === "default" || device.deviceId === "communications" ? "" : device.deviceId;
      const ok = await applyOutputSink(pickedId);
      if (ok) {
        showToast("已切换音频输出", device.label ? device.label.slice(0, 40) : undefined);
        void loadOutputs();
      }
    } catch (err) {
      const name = err instanceof DOMException ? err.name : "";
      if (name === "AbortError") {
        setOutputHint("");
      } else if (name === "NotAllowedError") {
        setOutputHint("未授权选择输出设备，可改用下方列表或系统声音设置。");
      } else {
        setOutputHint("选择输出设备失败，请确认设备已配对并连接后重试。");
      }
    } finally {
      outputBusyRef.current = false;
      setOutputBusy(false);
    }
  }, [applyOutputSink, getMediaDevices, loadOutputs, showToast]);

  /* --------------------------- nearby BLE devices -------------------------- */

  const clearBleListener = useCallback(() => {
    const device = bleDeviceRef.current;
    const handler = bleListenerRef.current;
    if (device && handler) {
      try {
        device.removeEventListener?.("gattserverdisconnected", handler);
      } catch {
        /* 监听清理失败可忽略 */
      }
    }
    bleListenerRef.current = null;
  }, []);

  const connectBleDevice = useCallback(async () => {
    const bluetooth = getBluetooth();
    if (!bluetooth) {
      setBleStatus("error");
      setBleMessage("当前环境不支持 Web Bluetooth。请使用 Chrome/Edge，并通过 HTTPS 或 localhost 打开。");
      return;
    }
    if (bleConnectingRef.current) return;
    bleConnectingRef.current = true;
    setBleStatus("connecting");
    setBleMessage("");
    try {
      // 点击手势内直接发起设备选择；acceptAllDevices 仅用于发现，不猜测设备类型
      const device = await bluetooth.requestDevice({ acceptAllDevices: true });
      clearBleListener();
      bleDeviceRef.current = device;
      setBleDeviceName(device.name?.trim() || "未命名蓝牙设备");
      const handleDisconnect = () => setBleStatus("disconnected");
      bleListenerRef.current = handleDisconnect;
      device.addEventListener?.("gattserverdisconnected", handleDisconnect);
      const server = await device.gatt?.connect();
      if (!server) throw new Error("gatt-unavailable");
      setBleStatus("connected");
    } catch (err) {
      const name = err instanceof DOMException ? err.name : "";
      const previous = bleDeviceRef.current;
      if (name === "NotFoundError") {
        setBleStatus(previous?.gatt?.connected ? "connected" : previous ? "disconnected" : "idle");
        setBleMessage("已取消选择附近设备。");
      } else if (name === "SecurityError") {
        setBleStatus("error");
        setBleMessage("蓝牙需要安全上下文（HTTPS 或 localhost）。");
      } else {
        setBleStatus("error");
        setBleMessage("连接失败，请确认设备已开机、在附近且可连接，然后重试。");
      }
    } finally {
      bleConnectingRef.current = false;
    }
  }, [clearBleListener, getBluetooth]);

  const retryBleConnection = useCallback(async () => {
    const device = bleDeviceRef.current;
    if (!device?.gatt) {
      await connectBleDevice();
      return;
    }
    if (bleConnectingRef.current) return;
    bleConnectingRef.current = true;
    setBleStatus("connecting");
    setBleMessage("");
    try {
      await device.gatt.connect();
      setBleStatus("connected");
    } catch {
      setBleStatus("error");
      setBleMessage("重连失败，请靠近设备后再试。");
    } finally {
      bleConnectingRef.current = false;
    }
  }, [connectBleDevice]);

  const disconnectBleDevice = useCallback(() => {
    try {
      bleDeviceRef.current?.gatt?.disconnect();
    } catch {
      /* 断开失败时以状态提示为准 */
    }
    setBleStatus("disconnected");
  }, []);

  useEffect(() => {
    return () => {
      const device = bleDeviceRef.current;
      const handler = bleListenerRef.current;
      if (device && handler) {
        try {
          device.removeEventListener?.("gattserverdisconnected", handler);
        } catch {
          /* noop */
        }
      }
      try {
        device?.gatt?.disconnect();
      } catch {
        /* noop */
      }
    };
  }, []);

  /* ------------------------------ media events ----------------------------- */

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    const onTime = () => {
      setTime(el.currentTime);
    };
    const onMeta = () => {
      if (Number.isFinite(el.duration) && el.duration > 0) setDuration(el.duration);
      // Judge the real media kind from decoded frames (extension/MIME guesses
      // can be wrong for extensionless or mislabeled addresses), and write the
      // measured duration back onto the user-imported track record.
      const detectedVideo = el.videoWidth > 0 || el.videoHeight > 0;
      const metaDuration = el.duration;
      const id = currentIdRef.current;
      setTracks((prev) => {
        const idx = prev.findIndex((t) => t.id === id);
        if (idx < 0) return prev;
        const t = prev[idx];
        let changed = false;
        const next: Track = { ...t };
        if (Number.isFinite(metaDuration) && metaDuration > 0 && Math.abs((t.duration || 0) - metaDuration) > 0.05) {
          next.duration = metaDuration;
          changed = true;
        }
        if (detectedVideo && !t.video) {
          next.video = true;
          changed = true;
        } else if (!detectedVideo && t.video && !t.demo) {
          next.video = false;
          changed = true;
        }
        return changed ? prev.map((x, i) => (i === idx ? next : x)) : prev;
      });
    };
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);
    const onEnded = () => goNext(true);
    const onError = () => {
      if (!el.getAttribute("src")) return;
      setPlaying(false);
      const failedId = currentIdRef.current;
      const failedTrack = tracksRefForError.current.find((t) => t.id === failedId);
      if (failedTrack?.kind === "baidu" && failedTrack.baiduSessionId) {
        const failedSession = failedTrack.baiduSessionId;
        // Probe the media URL to distinguish an expired session (401) from a
        // plain unsupported format. The media element itself hides status codes.
        fetch(failedTrack.src, { method: "HEAD" })
          .then((res) => {
            // Ignore a late response if the user already switched tracks or a
            // newer Baidu session took over.
            if (currentIdRef.current !== failedId) return;
            if (res.status === 401 || res.status === 403) {
              if (baiduStatusRef.current?.sessionId !== failedSession) return;
              setLoadError("百度网盘授权已过期，请重新连接后再播放。");
              setBaiduStatus((prev) => (prev ? { ...prev, connected: false, sessionId: undefined } : prev));
              setBaiduAuthMessage("授权已过期，请重新连接百度网盘。");
              removeBaiduTracksBySession(failedSession);
            } else {
              setLoadError("网盘媒体暂时无法播放，可重试或重新连接。");
            }
          })
          .catch(() => {
            if (currentIdRef.current === failedId) {
              setLoadError("网盘媒体加载失败：服务不可用或网络异常。");
            }
          });
        return;
      }
      setLoadError("媒体加载失败：格式可能不受支持，或来源无法访问。");
    };
    el.addEventListener("timeupdate", onTime);
    el.addEventListener("loadedmetadata", onMeta);
    el.addEventListener("durationchange", onMeta);
    el.addEventListener("play", onPlay);
    el.addEventListener("pause", onPause);
    el.addEventListener("ended", onEnded);
    el.addEventListener("error", onError);
    return () => {
      el.removeEventListener("timeupdate", onTime);
      el.removeEventListener("loadedmetadata", onMeta);
      el.removeEventListener("durationchange", onMeta);
      el.removeEventListener("play", onPlay);
      el.removeEventListener("pause", onPause);
      el.removeEventListener("ended", onEnded);
      el.removeEventListener("error", onError);
    };
  }, [goNext, removeBaiduTracksBySession]);

  // Keep duration in sync if the track record carries a known length.
  useEffect(() => {
    if (current?.duration && (!duration || duration !== current.duration) && !audioRef.current?.duration) {
      setDuration(current.duration);
    }
  }, [current, duration]);

  const retryCurrent = () => {
    const el = audioRef.current;
    if (!el || !current) return;
    setLoadError(null);
    el.src = current.src;
    el.load();
    void el.play().catch(() => setLoadError("仍无法播放，请更换来源或文件。"));
  };

  const removeTrack = (id: string) => {
    const index = tracks.findIndex((track) => track.id === id);
    if (index < 0) return;
    const removed = tracks[index];
    const nextTracks = tracks.filter((track) => track.id !== id);
    const wasCurrent = id === currentIdRef.current;
    // Prefer the effective queue's neighbor before the snapshot is pruned.
    const queueNeighbor = wasCurrent
      ? nextQueueIdAfterRemoval(new Set([id]), queue, tracks, id)
      : null;

    if (removed?.blobUrl) {
      URL.revokeObjectURL(removed.blobUrl);
      objectUrlsRef.current.delete(removed.blobUrl);
    }
    setTracks(nextTracks);
    setFavorites((fav) => {
      if (!fav.has(id)) return fav;
      const next = new Set(fav);
      next.delete(id);
      return next;
    });
    setPlaylists((prev) => {
      let changed = false;
      const next = prev.map((playlist) => {
        if (!playlist.trackIds.includes(id)) return playlist;
        changed = true;
        return { ...playlist, trackIds: playlist.trackIds.filter((trackId) => trackId !== id) };
      });
      if (changed) playlistsDirtyRef.current = true;
      return changed ? next : prev;
    });
    if (queue) {
      const trackIds = queue.trackIds.filter((trackId) => trackId !== id);
      setQueue(trackIds.length === 0 ? null : { ...queue, trackIds });
    }

    if (wasCurrent) {
      const fallbackId =
        queueNeighbor ??
        (nextTracks.length > 0
          ? nextTracks[Math.min(index, nextTracks.length - 1)].id
          : "");
      playIntentRef.current = false;
      if (fallbackId) {
        setCurrentId(fallbackId);
      } else {
        // Nothing left: stop the shared element and clear stale state.
        setCurrentId("");
        setPlaying(false);
        const el = audioRef.current;
        if (el) {
          el.pause();
          el.removeAttribute("src");
          el.load();
        }
      }
    }
  };

  const openSheet = (name: SheetName) => {
    keyboard.hide();
    if (name === "output") void loadOutputs();
    setSheet(name);
  };

  /** Dismiss the simulated keyboard before any sheet close path. */
  const closeSheetOnChange = (name: Exclude<SheetName, null>) => (open: boolean) => {
    if (!open) keyboard.hide();
    setSheet(open ? name : null);
  };

  const isVideoMode = mode === "video" && current?.video;
  const progressRatio = duration > 0 ? Math.min(1, time / duration) : 0;
  const displayedDuration = duration || current?.duration || 0;
  const visibleTracks = useMemo(() => {
    const q = libraryQuery.trim().toLowerCase();
    return tracks.filter((t) => {
      if (filter === "fav" && !favorites.has(t.id)) return false;
      if (q && !`${t.title} ${t.artist} ${t.sourceLabel}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [tracks, filter, favorites, libraryQuery]);

  const availableH =
    device.geometry.screen.height - (device.platform === "android" ? device.geometry.safeArea.bottom : 0);
  const scale = Math.min(device.geometry.screen.width / 393, availableH / 852);
  const [bgOk, setBgOk] = useState(true);

  const activeTimerLabel = timerMin ? `${timerMin} 分钟` : null;

  return (
    <div className="ty-root" style={{ "--ty-scale": scale } as CSSProperties}>
      <div className="ty-stage">
        {bgOk ? (
          <img className="ty-bg" src="/assets/player/bg.png" alt="" draggable={false} onError={() => setBgOk(false)} />
        ) : null}
        <div className="ty-bg-fallback" aria-hidden="true" />

        {/* Persistent shared media element: audio + video, 只听/视频 never reload it */}
        <video
          ref={audioRef}
          className={`ty-shared-media${isVideoMode ? " is-video" : ""}`}
          playsInline
          preload="metadata"
          aria-hidden="true"
        />

        {/* Top bar */}
        <header className="ty-topbar">
          <button
            type="button"
            className="ty-icon-btn ty-back"
            aria-label="打开媒体库"
            onClick={() => openSheet("library")}
          >
            <CaretDown size={26} weight="bold" />
          </button>
          <div className="ty-mode-switch" role="tablist" aria-label="播放模式">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "listen"}
              className={`ty-mode-tab${mode === "listen" ? " is-active" : ""}`}
              onClick={() => setMode("listen")}
            >
              <WaveformIcon size={21} weight="bold" />
              <span>只听</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "video"}
              className={`ty-mode-tab${mode === "video" ? " is-active" : ""}`}
              onClick={() => setMode("video")}
            >
              <PlayRectangle size={21} weight="regular" />
              <span>视频</span>
            </button>
          </div>
          <button
            type="button"
            className="ty-icon-btn ty-more"
            aria-label="更多选项"
            onClick={() => openSheet("more")}
          >
            <DotsThree size={24} weight="bold" />
          </button>
        </header>

        {/* Disc / video stage */}
        <div className="ty-disc-slot">
          {mode === "video" && current?.video ? (
            <div className="ty-video-frame">
              <div className="ty-video-surface">
                {/* The shared element is moved here visually via class only when video mode */}
              </div>
            </div>
          ) : (
            <DiscArt track={current} spinning={playing} />
          )}
          {mode === "video" && !current?.video ? (
            <div className="ty-audio-only-hint">
              <MusicNotes size={22} weight="fill" />
              <span>纯音频作品 · 暂无画面</span>
            </div>
          ) : null}
        </div>

        {/* Title row */}
        <div className="ty-title-row">
          <h1 className="ty-title" data-testid="track-title">
            {current.title}
          </h1>
          <button
            type="button"
            className={`ty-heart${favorites.has(current.id) ? " is-fav" : ""}`}
            aria-label={favorites.has(current.id) ? "取消收藏" : "收藏"}
            aria-pressed={favorites.has(current.id)}
            onClick={() => toggleFavorite(current.id)}
          >
            <Heart size={29} weight={favorites.has(current.id) ? "fill" : "regular"} />
          </button>
        </div>
        <p
          className="ty-subtitle"
          role="button"
          tabIndex={0}
          aria-label={hasCurrentTrack ? "查看曲目详情" : "打开媒体库"}
          style={{ cursor: "pointer" }}
          onClick={() => {
            keyboard.hide();
            setSheet(hasCurrentTrack ? "details" : "library");
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              keyboard.hide();
              setSheet(hasCurrentTrack ? "details" : "library");
            }
          }}
        >
          {current.kind === "local" ? (
            <>
              <HardDrive size={19} weight="fill" className="ty-sub-cloud" />
              <span>{current.sourceLabel}</span>
            </>
          ) : current.kind === "http" ? (
            <>
              <LinkSimple size={19} weight="bold" className="ty-sub-cloud" />
              <span>{current.sourceLabel}</span>
            </>
          ) : (
            <>
              <span>{current.artist}</span>
              <span className="ty-dot">·</span>
              <Cloud size={19} weight={current.kind === "demo" ? "regular" : "fill"} className="ty-sub-cloud" />
              <span>{current.kind === "demo" ? "内置演示" : current.sourceLabel}</span>
            </>
          )}
        </p>

        {/* Waveform */}
        <div className="ty-wave-row">
          <Waveform peaks={current.peaks} duration={displayedDuration} time={time} onSeek={seekTo} />
        </div>
        <div className="ty-times">
          <span className="ty-time-current">{formatTime(time)}</span>
          <span className="ty-time-total">{formatTime(displayedDuration)}</span>
        </div>

        {loadError ? (
          <div className="ty-error-strip" role="alert">
            <WarningCircle size={17} weight="fill" />
            <span className="ty-error-text">{loadError}</span>
            <button type="button" className="ty-error-retry" onClick={retryCurrent}>
              <ArrowCounterClockwise size={14} weight="bold" /> 重试
            </button>
            <button
              type="button"
              className="ty-error-next"
              onClick={() => goNext(false)}
              aria-label="换一首歌"
            >
              <SkipForward size={15} weight="fill" />
            </button>
          </div>
        ) : null}

        {/* Primary controls */}
        <div className="ty-controls">
          <button
            type="button"
            className={`ty-ctl ty-shuffle${playMode !== "normal" ? " is-on" : ""}`}
            aria-label={`${PLAY_MODE_LABELS[playMode]}，点击切换播放模式`}
            onClick={() => {
              const nextMode = PLAY_MODE_ORDER[(PLAY_MODE_ORDER.indexOf(playMode) + 1) % PLAY_MODE_ORDER.length];
              setPlayMode(nextMode);
              showToast(PLAY_MODE_LABELS[nextMode], undefined, undefined, true);
            }}
          >
            {playMode === "normal" ? (
              <ListNumbers size={27} weight="regular" />
            ) : playMode === "shuffle" ? (
              <Shuffle size={27} weight="regular" />
            ) : playMode === "repeat-one" ? (
              <RepeatOnce size={27} weight="regular" />
            ) : (
              <Repeat size={27} weight="regular" />
            )}
            {playMode !== "normal" ? <span className="ty-dot-mark" /> : null}
          </button>
          <button type="button" className="ty-ctl ty-skip" aria-label="上一首" onClick={goPrev}>
            <SkipBack size={31} weight="fill" />
          </button>
          <button
            type="button"
            className="ty-play"
            aria-label={playing ? "暂停" : "播放"}
            onClick={togglePlay}
            data-testid="play-toggle"
          >
            {playing ? <Pause size={34} weight="fill" /> : <Play size={33} weight="fill" className="ty-play-glyph" />}
          </button>
          <button type="button" className="ty-ctl ty-skip" aria-label="下一首" onClick={() => goNext(false)}>
            <SkipForward size={31} weight="fill" />
          </button>
          <button type="button" className="ty-ctl ty-queue" aria-label="播放队列" onClick={() => openSheet("queue")}>
            <Queue size={27} weight="regular" />
          </button>
        </div>

        {/* Secondary controls */}
        <div className="ty-secondary">
          <button type="button" className="ty-secondary-btn" onClick={() => openSheet("timer")}>
            <span className="ty-secondary-icon">
              <Timer size={27} weight="regular" />
              {timerMin ? <span className="ty-secondary-badge">{timerRemain !== null ? formatTime(timerRemain) : `${timerMin}m`}</span> : null}
            </span>
            <span className="ty-secondary-label">定时</span>
          </button>
          <button type="button" className="ty-secondary-btn" onClick={() => openSheet("speed")}>
            <span className="ty-secondary-value">{Number.isInteger(rate) ? rate.toFixed(1) : rate}x</span>
            <span className="ty-secondary-label">倍速</span>
          </button>
          <button
            type="button"
            className="ty-secondary-btn"
            onClick={() => openSheet("output")}
            aria-label="音频输出与蓝牙设备"
          >
            <span className="ty-secondary-icon">
              <SpeakerHigh size={27} weight="regular" />
              <span className="ty-secondary-bt-badge" aria-hidden="true">
                <Bluetooth size={10} weight="bold" />
              </span>
            </span>
            <span className="ty-secondary-label">输出/蓝牙</span>
          </button>
        </div>

        {/* Hidden local file picker */}
        <input
          ref={fileInputRef}
          type="file"
          accept="audio/*,video/*,.m4a,.flac,.wav,.ogg,.opus,.mp3,.mp4,.mov,.mkv,.webm"
          multiple
          hidden
          onChange={(e) => {
            handleLocalFiles(e.target.files);
            e.target.value = "";
          }}
        />

        {/* Toast */}
        {toast ? (
          <div className={`ty-toast${toast.modeHint ? " ty-mode-hint" : ""}`} key={toast.id} role="status">
            <span className="ty-toast-title">{toast.title}</span>
            {toast.description ? <span className="ty-toast-desc">{toast.description}</span> : null}
            {toast.actions?.map((a) => (
              <button
                key={a.label}
                type="button"
                className="ty-toast-action"
                onClick={() => {
                  a.onClick();
                  setToast(null);
                }}
              >
                {a.label}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {/* ============================== Sheets ============================== */}

      {/* Library */}
      <BottomSheet open={sheet === "library"} onOpenChange={closeSheetOnChange("library")} title="媒体库" description="内置演示、本地文件、百度网盘与 HTTP 直链">
        <button type="button" className="sheet-close" aria-label="关闭媒体库" onClick={() => { keyboard.hide(); setSheet(null); }}><X size={18}/></button>
              <div className="ty-sheet-search">
          <MagnifyingGlass size={17} />
          <KeyboardInput
            value={libraryQuery}
            onChange={(e) => setLibraryQuery(e.target.value)}
            placeholder="搜索歌曲或艺人"
            aria-label="搜索媒体库"
          />
        </div>
        <div className="ty-filter-row">
          <button type="button" className={`ty-chip${filter === "all" ? " is-active" : ""}`} onClick={() => setFilter("all")}>
            全部 {tracks.length}
          </button>
          <button type="button" className={`ty-chip${filter === "fav" ? " is-active" : ""}`} onClick={() => setFilter("fav")}>
            <Heart size={13} weight="fill" /> 收藏 {favorites.size}
          </button>
          <button type="button" className="ty-chip ty-chip-add" onClick={() => setSheet("add")}>
            <Plus size={14} weight="bold" /> 添加资源
          </button>
        </div>

        <button
          type="button"
          className="ty-playlist-entry"
          data-testid="playlists-entry"
          onClick={() => {
            keyboard.hide();
            setPlaylistNameError("");
            setEditingPlaylistId(null);
            setConfirmDeleteId(null);
            setSheet("playlists");
          }}
        >
          <span className="ty-playlist-entry-icon">
            <PlaylistIcon size={21} weight="bold" />
          </span>
          <span className="ty-playlist-entry-text">
            <strong>我的歌单</strong>
            <small>
              {playlists.length > 0
                ? `${playlists.length} 个歌单 · ${totalPlaylistTracks} 首`
                : "创建歌单，按自己的顺序播放"}
            </small>
          </span>
          <CaretRight size={17} weight="bold" />
        </button>

        <div className="ty-source-grid">
          <button type="button" className="ty-source-card" onClick={() => { setAddTab("local"); setSheet("add"); }}>
            <span className="ty-source-icon ty-source-local"><FolderOpen size={22} weight="fill" /></span>
            <span className="ty-source-name">本地文件</span>
            <span className="ty-source-desc">多选音视频</span>
          </button>
          <button type="button" className="ty-source-card" onClick={() => { setAddTab("baidu"); setSheet("add"); }}>
            <span className="ty-source-icon ty-source-baidu"><Cloud size={22} weight="fill" /></span>
            <span className="ty-source-name">百度网盘</span>
            <span className="ty-source-desc">
              {baiduStatus?.connected ? "已连接 · 浏览目录" : "连接网盘账号"}
            </span>
          </button>
          <button type="button" className="ty-source-card" onClick={() => { setAddTab("link"); setSheet("add"); }}>
            <span className="ty-source-icon ty-source-http"><LinkSimple size={22} weight="bold" /></span>
            <span className="ty-source-name">HTTP 链接</span>
            <span className="ty-source-desc">音视频直链</span>
          </button>
        </div>

        <div className="ty-list-shell">
          <MobileScroll className="ty-sheet-scroll">
            <ul className="ty-track-list">
              {visibleTracks.map((t, i) => {
                const active = t.id === current?.id;
                return (
                  <li key={t.id}>
                    <div className={`ty-track-row${active ? " is-active" : ""}`}>
                      <button type="button" className="ty-track-main" onClick={() => { playFromLibrary(t.id); setSheet(null); }}>
                        <span className="ty-track-index">
                          {active && playing ? <Pause size={13} weight="fill" /> : active ? <WaveformIcon size={14} weight="bold" /> : <CaretRight size={14} weight="fill" />}
                        </span>
                        <TrackThumb track={t} />
                        <span className="ty-track-meta">
                          <span className="ty-track-title">{t.title}</span>
                          <span className="ty-track-sub">
                            {t.artist} · {t.sourceLabel}
                            {t.video ? " · 视频" : ""}
                          </span>
                        </span>
                        <span className="ty-track-time">{formatTime(t.duration)}</span>
                      </button>
                      <button
                        type="button"
                        className={`ty-row-fav${favorites.has(t.id) ? " is-fav" : ""}`}
                        aria-label={favorites.has(t.id) ? "取消收藏" : "收藏"}
                        onClick={() => toggleFavorite(t.id)}
                      >
                        <Heart size={18} weight={favorites.has(t.id) ? "fill" : "regular"} />
                      </button>
                      {t.kind !== "demo" ? (
                        <button type="button" className="ty-row-del" aria-label={`移除 ${t.title}`} onClick={() => removeTrack(t.id)}>
                          <Trash size={17} />
                        </button>
                      ) : null}
                    </div>
                  </li>
                );
              })}
              {visibleTracks.length === 0 ? (
                <li className="ty-empty">
                  <MusicNotes size={26} />
                  <span>{filter === "fav" ? "还没有收藏的作品" : "没有匹配的作品"}</span>
                </li>
              ) : null}
            </ul>
          </MobileScroll>
        </div>
        <p className="ty-sheet-note">
          <Info size={13} /> 三首内置演示为本地样例与示意波形；本机文件只在当前页面播放，刷新后需重新选择。
        </p>
      </BottomSheet>

      {/* Add resource */}
      <BottomSheet open={sheet === "add"} onOpenChange={closeSheetOnChange("add")} title="添加音视频" description="视频默认只听，可随时切换画面">
        <div className="ty-tabs">
          {([
            ["local", "本地文件", UploadSimple],
            ["baidu", "百度网盘", Cloud],
            ["link", "HTTP 链接", LinkSimple],
          ] as const).map(([key, label, Icon]) => (
            <button
              key={key}
              type="button"
              className={`ty-tab${addTab === key ? " is-active" : ""}`}
              onClick={() => {
                keyboard.hide();
                setAddTab(key);
                setLinkError("");
              }}
            >
              <Icon size={16} weight="bold" /> {label}
            </button>
          ))}
        </div>

        {addTab === "local" ? (
          <div className="ty-add-panel">
            <button type="button" className="ty-dropzone" onClick={() => fileInputRef.current?.click()}>
              <span className="ty-drop-icon"><UploadSimple size={26} weight="bold" /></span>
              <span className="ty-drop-title">选择本地音视频文件</span>
              <span className="ty-drop-desc">支持多选 · MP3 / M4A / WAV / FLAC / MP4 等</span>
            </button>
            <p className="ty-add-hint">
              <HardDrive size={14} /> 文件只在本机播放，刷新后需重新选择。
            </p>
          </div>
        ) : null}

        {addTab === "baidu" && isNativeApp ? (
          <p className="ty-add-hint">移动端暂不支持本机网盘服务，可使用本地文件或 HTTPS 直链。</p>
        ) : addTab === "baidu" ? (
          <div className="ty-add-panel ty-baidu-panel">
            {baiduAuthMessage ? (
              <div className="ty-baidu-alert" role="alert">
                <WarningCircle size={17} weight="fill" />
                <span>{baiduAuthMessage}</span>
              </div>
            ) : null}

            {/* ---- Not connected: setup / connect ---- */}
            {!baiduConnected ? (
              <>
                {baiduServiceUnavailable ? (
                  <div className="ty-baidu-setup">
                    <span className="ty-baidu-setup-icon"><Cloud size={24} weight="fill" /></span>
                    <strong>本机网盘服务未运行</strong>
                    <p>
                      真实百度网盘需要先启动本机配套服务：在 <code>player</code> 目录执行
                      <code className="ty-code-block">npm run dev:baidu</code>
                      ，并在 <code>player/.env</code> 配置 <code>BAIDU_APP_KEY</code> 与
                      <code> BAIDU_SECRET_KEY</code>（固定端口 127.0.0.1:8787）。
                    </p>
                    <button type="button" className="ty-soft-block ty-baidu-retry" onClick={() => void refreshBaiduStatus()}>
                      <ArrowCounterClockwise size={15} weight="bold" /> 重试连接状态
                    </button>
                    <p className="ty-add-hint">
                      <Info size={14} /> 未配置服务也不影响播放下面的内置演示与本地 / HTTP 音乐。
                    </p>
                  </div>
                ) : !baiduConfigured ? (
                  <div className="ty-baidu-setup">
                    <span className="ty-baidu-setup-icon"><Cloud size={24} weight="fill" /></span>
                    <strong>尚未配置百度网盘应用</strong>
                    <p>
                      请在 <code>player/.env</code> 填写 <code>BAIDU_APP_KEY</code>、
                      <code> BAIDU_SECRET_KEY</code>，然后运行 <code>npm run dev:baidu</code>
                      启动本机服务。配置完成后即可授权连接。
                    </p>
                    <button type="button" className="ty-soft-block ty-baidu-retry" onClick={() => void refreshBaiduStatus()}>
                      <ArrowCounterClockwise size={15} weight="bold" /> 重新检测
                    </button>
                  </div>
                ) : (
                  <div className="ty-baidu-connect-card">
                    <div className="ty-baidu-connect-head">
                      <span className="ty-source-icon ty-source-baidu"><Cloud size={22} weight="fill" /></span>
                      <div>
                        <strong>连接百度网盘</strong>
                        <p>授权后可浏览网盘文件夹，直接播放音视频。</p>
                      </div>
                    </div>
                    {baiduStatus?.error ? (
                      <p className="ty-field-error"><WarningCircle size={14} /> {baiduStatus.error}</p>
                    ) : null}
                    {baiduConnecting ? (
                      <div className="ty-baidu-waiting">
                        <SpinnerGap size={18} className="ty-spin" />
                        <span>等待授权完成…可在新标签页继续，完成后自动连接。</span>
                        <button type="button" className="ty-text-btn" onClick={cancelBaiduConnecting}>取消</button>
                      </div>
                    ) : (
                      <button type="button" className="ty-primary-block" onClick={startBaiduLogin}>
                        <Cloud size={18} weight="fill" /> 连接百度网盘
                      </button>
                    )}
                    <button type="button" className="ty-baidu-status-refresh" onClick={() => void refreshBaiduStatus()}>
                      <ArrowCounterClockwise size={13} weight="bold" /> 复查连接状态
                    </button>
                  </div>
                )}

                {/* Built-in demo stays available and clearly labelled. */}
                <div className="ty-demo-banner">
                  <MusicNotes size={18} weight="fill" />
                  <div>
                    <strong>内置演示曲目</strong>
                    <p>无需连接服务，三首本地样例与示意波形可直接试听。</p>
                  </div>
                </div>
                <ul className="ty-sample-list">
                  {DEMO_TRACKS.map((t) => (
                    <li key={t.id}>
                      <button type="button" className="ty-sample-row" onClick={() => addBaiduSample(t)}>
                        <TrackThumb track={t} size={42} />
                        <span className="ty-track-meta">
                          <span className="ty-track-title">{t.title}</span>
                          <span className="ty-track-sub">{t.artist} · {formatTime(t.duration)} · 内置演示</span>
                        </span>
                        <span className="ty-add-mini"><Play size={15} weight="fill" /></span>
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              /* ---- Connected: roots / folder browser ---- */
              <>
                <div className="ty-baidu-connected-bar">
                  <span className="ty-baidu-connected-state">
                    <CloudCheck size={17} weight="fill" /> 已连接百度网盘
                  </span>
                  <button type="button" className="ty-baidu-logout" onClick={() => void disconnectBaidu()}>
                    <SignOut size={14} weight="bold" /> 断开
                  </button>
                </div>

                {baiduRoots.length > 1 && baiduPathStack.length === 0 ? (
                  <div className="ty-baidu-roots">
                    <p className="ty-baidu-section-title">选择授权目录（{baiduRoots.length}）</p>
                    {baiduRoots.map((root) => (
                      <button key={root} type="button" className="ty-folder-row" onClick={() => enterBaiduRoot(root)}>
                        <FolderSimple size={20} weight="fill" />
                        <span className="ty-folder-name">{root}</span>
                        <CaretRight size={17} weight="bold" />
                      </button>
                    ))}
                  </div>
                ) : (
                  <>
                    <div className="ty-baidu-breadcrumb">
                      {baiduPathStack.length > 1 ? (
                        <button type="button" className="ty-baidu-back" aria-label="返回上级目录" onClick={backBaiduDir}>
                          <CaretLeft size={17} weight="bold" />
                        </button>
                      ) : null}
                      <span className="ty-baidu-crumb" title={baiduCurrentPath}>
                        {baiduCurrentPath || baiduRoots[0] || "网盘"}
                      </span>
                      <button type="button" className="ty-baidu-refresh-dir" aria-label="刷新目录" onClick={() => baiduCurrentPath && void loadBaiduDir(baiduCurrentPath, 0)}>
                        <ArrowCounterClockwise size={15} weight="bold" />
                      </button>
                    </div>

                    <div className="ty-baidu-list-shell">
                      <MobileScroll className="ty-sheet-scroll">
                        {baiduCurrentNode?.error ? (
                          <div className="ty-baidu-dir-error" role="alert">
                            <WarningCircle size={18} weight="fill" />
                            <span>{baiduCurrentNode.error}</span>
                            <button type="button" className="ty-soft-block" onClick={() => baiduCurrentPath && void loadBaiduDir(baiduCurrentPath, 0)}>
                              <ArrowCounterClockwise size={14} weight="bold" /> 重试
                            </button>
                          </div>
                        ) : null}

                        {(!baiduCurrentNode || !baiduCurrentNode.loaded) && !baiduCurrentNode?.error ? (
                          <div className="ty-baidu-loading">
                            <SpinnerGap size={22} className="ty-spin" /> 正在读取网盘目录…
                          </div>
                        ) : null}

                        {baiduCurrentNode?.loaded && baiduCurrentNode.entries.length === 0 && !baiduCurrentNode.error ? (
                          <div className="ty-empty ty-baidu-empty">
                            <FolderOpen size={26} />
                            <span>这个文件夹里没有可播放的音视频</span>
                          </div>
                        ) : null}

                        <ul className="ty-baidu-entry-list">
                          {baiduCurrentNode?.entries.map((entry) =>
                            entry.isDir ? (
                              <li key={`d-${entry.id}`}>
                                <button type="button" className="ty-baidu-entry-row ty-baidu-dir-row" onClick={() => openBaiduDir(entry.path)}>
                                  <span className="ty-baidu-entry-icon ty-baidu-dir-icon"><FolderSimple size={20} weight="fill" /></span>
                                  <span className="ty-track-meta">
                                    <span className="ty-track-title">{entry.name}</span>
                                    <span className="ty-track-sub">文件夹</span>
                                  </span>
                                  <CaretRight size={16} weight="bold" className="ty-baidu-row-caret" />
                                </button>
                              </li>
                            ) : (
                              <li key={`f-${entry.id}`}>
                                <button type="button" className="ty-baidu-entry-row" onClick={() => selectBaiduEntry(entry)}>
                                  <span className="ty-baidu-entry-icon ty-baidu-file-icon">
                                    {entry.video ? <PlayRectangle size={18} weight="regular" /> : <MusicNotes size={18} weight="fill" />}
                                  </span>
                                  <span className="ty-track-meta">
                                    <span className="ty-track-title">{entry.name}</span>
                                    <span className="ty-track-sub">
                                      {formatSize(entry.size)}
                                      {entry.video ? " · 视频" : " · 音频"}
                                    </span>
                                  </span>
                                  <span className="ty-add-mini"><Play size={15} weight="fill" /></span>
                                </button>
                              </li>
                            ),
                          )}
                        </ul>

                        {baiduCurrentNode?.loadingMore ? (
                          <div className="ty-baidu-loading ty-baidu-load-more">
                            <SpinnerGap size={18} className="ty-spin" /> 加载中…
                          </div>
                        ) : null}
                        {baiduCurrentNode?.loaded && baiduCurrentNode.nextStart !== null && !baiduCurrentNode.error ? (
                          <button
                            type="button"
                            className="ty-baidu-more-btn"
                            disabled={baiduCurrentNode.loadingMore}
                            onClick={loadMoreBaidu}
                          >
                            {baiduCurrentNode.loadingMore ? "加载中…" : "加载更多"}
                          </button>
                        ) : null}
                      </MobileScroll>
                    </div>
                  </>
                )}
              </>
            )}
          </div>
        ) : null}

        {addTab === "link" ? (
          <form
            className="ty-add-panel"
            onSubmit={(e) => {
              e.preventDefault();
              submitLink();
            }}
          >
            <label className="ty-field">
              <span className="ty-field-label">音视频直链</span>
              <KeyboardInput
                value={linkUrl}
                onChange={(e) => {
                  setLinkUrl(e.target.value);
                  setLinkError("");
                }}
                placeholder="https://example.com/song.mp3"
                inputMode="url"
                autoCapitalize="off"
                autoCorrect="off"
                aria-label="音视频直链"
              />
            </label>
            <label className="ty-field">
              <span className="ty-field-label">名称（可选）</span>
              <KeyboardInput
                value={linkTitle}
                onChange={(e) => setLinkTitle(e.target.value)}
                placeholder="例如：夏夜 Live"
                aria-label="资源名称"
              />
            </label>
            {linkError ? (
              <p className="ty-field-error"><WarningCircle size={14} /> {linkError}</p>
            ) : (
              <p className="ty-add-hint"><LinkSimple size={14} /> {isNativeApp ? "请使用可直接访问的 HTTPS 音视频地址。" : "仅支持可直接访问的 HTTP(S) 音视频地址，不支持网盘分享页。"}</p>
            )}
            <button type="submit" className="ty-primary-block">
              <Plus size={17} weight="bold" /> 添加并播放
            </button>
          </form>
        ) : null}
      </BottomSheet>

      {/* More */}
      <BottomSheet open={sheet === "more"} onOpenChange={closeSheetOnChange("more")} title="更多">
        <div className="ty-action-list">
          <button type="button" className="ty-action-row" onClick={() => setSheet("add")}>
            <span className="ty-action-icon"><Plus size={20} weight="bold" /></span>
            <span className="ty-action-text"><strong>添加资源</strong><small>{isNativeApp ? "仅支持 HTTPS 音视频直链，请使用 https:// 地址。" : "本地文件、百度网盘或 HTTP 直链"}</small></span>
            <CaretRight size={17} />
          </button>
          <button type="button" className="ty-action-row" onClick={() => setSheet("details")}>
            <span className="ty-action-icon"><Info size={20} /></span>
            <span className="ty-action-text"><strong>曲目详情</strong><small>来源、时长与演示标识</small></span>
            <CaretRight size={17} />
          </button>
          <button type="button" className="ty-action-row" onClick={() => setSheet("queue")}>
            <span className="ty-action-icon"><ListChecks size={20} /></span>
            <span className="ty-action-text"><strong>播放队列</strong><small>{queueTracks.length} 首作品</small></span>
            <CaretRight size={17} />
          </button>
          <button type="button" className="ty-action-row" onClick={() => setSheet("library")}>
            <span className="ty-action-icon"><Queue size={20} /></span>
            <span className="ty-action-text"><strong>媒体库与收藏</strong><small>搜索、过滤、切歌</small></span>
            <CaretRight size={17} />
          </button>
        </div>
      </BottomSheet>

      {/* My playlists */}
      <BottomSheet
        open={sheet === "playlists"}
        onOpenChange={(open) => {
          if (!open) {
            keyboard.hide();
            setEditingPlaylistId(null);
            setConfirmDeleteId(null);
            setPlaylistNameError("");
          }
          setSheet(open ? "playlists" : null);
        }}
        title="我的歌单"
        description="把媒体库中的歌曲按自己的顺序收进歌单"
      >
        <button
          type="button"
          className="sheet-close"
          aria-label="关闭我的歌单"
          onClick={() => {
            keyboard.hide();
            setSheet(null);
          }}
        >
          <X size={18} />
        </button>

        {confirmDeletePlaylist ? (
          <div
            className="ty-playlist-confirm ty-playlist-confirm-bar"
            role="alertdialog"
            aria-label={`确认删除歌单 ${confirmDeletePlaylist.name}`}
          >
            <span>删除「{confirmDeletePlaylist.name}」？歌曲、媒体库与收藏都会保留。</span>
            <div className="ty-playlist-confirm-actions">
              <button
                type="button"
                className="ty-playlist-cancel"
                onClick={() => setConfirmDeleteId(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="ty-playlist-danger"
                aria-label={`确认删除歌单 ${confirmDeletePlaylist.name}`}
                onClick={() => deletePlaylist(confirmDeletePlaylist.id)}
              >
                确认删除
              </button>
            </div>
          </div>
        ) : editingPlaylistId ? (
          <form
            className="ty-playlist-rename ty-playlist-rename-bar"
            onSubmit={(event) => {
              event.preventDefault();
              commitRenamePlaylist();
            }}
          >
            <KeyboardInput
              value={renameDraft}
              onChange={(event) => {
                setRenameDraft(event.target.value);
                if (playlistNameError) setPlaylistNameError("");
              }}
              aria-label="歌单名称"
              maxLength={MAX_PLAYLIST_NAME}
            />
            <button type="submit" className="ty-playlist-rename-save" aria-label="保存名称">
              <Check size={16} weight="bold" /> 保存
            </button>
            <button
              type="button"
              className="ty-playlist-row-action"
              aria-label="取消重命名"
              onClick={cancelRenamePlaylist}
            >
              <X size={17} />
            </button>
          </form>
        ) : (
          <form
            className="ty-playlist-create"
            onSubmit={(event) => {
              event.preventDefault();
              createPlaylist();
            }}
          >
            <KeyboardInput
              value={newPlaylistName}
              onChange={(event) => {
                setNewPlaylistName(event.target.value);
                if (playlistNameError) setPlaylistNameError("");
              }}
              placeholder="输入歌单名称"
              aria-label="新歌单名称"
              maxLength={MAX_PLAYLIST_NAME}
              data-testid="playlist-name-input"
            />
            <button type="submit" className="ty-playlist-create-btn" aria-label="新建歌单">
              <Plus size={16} weight="bold" />
              <span>新建</span>
            </button>
          </form>
        )}
        {playlistNameError ? (
          <p className="ty-field-error" role="alert">
            <WarningCircle size={14} /> {playlistNameError}
          </p>
        ) : null}

        <div
          className="ty-list-shell ty-playlist-shell"
          style={{
            height:
              playlists.length === 0
                ? 120
                : Math.min(290, playlists.length * 58 + 10),
          }}
        >
          <MobileScroll className="ty-sheet-scroll">
            <ul className="ty-playlist-list">
              {playlists.map((playlist) => {
                return (
                  <li key={playlist.id} data-playlist-id={playlist.id}>
                    <div className="ty-playlist-row">
                      <button
                        type="button"
                        className="ty-playlist-open"
                        aria-label={`打开歌单 ${playlist.name}`}
                        onClick={() => openPlaylistDetail(playlist.id)}
                      >
                        <span className="ty-playlist-icon">
                          <PlaylistIcon size={19} weight="bold" />
                        </span>
                        <span className="ty-playlist-meta">
                          <span className="ty-playlist-name">{playlist.name}</span>
                          <span className="ty-playlist-count">{playlist.trackIds.length} 首</span>
                        </span>
                        <CaretRight size={17} weight="bold" />
                      </button>
                      <button
                        type="button"
                        className="ty-playlist-row-action"
                        aria-label={`重命名歌单 ${playlist.name}`}
                        onClick={() => beginRenamePlaylist(playlist)}
                      >
                        <PencilSimple size={17} />
                      </button>
                      <button
                        type="button"
                        className="ty-playlist-row-action is-danger"
                        aria-label={`删除歌单 ${playlist.name}`}
                        onClick={() => {
                          setConfirmDeleteId(confirmDeleteId === playlist.id ? null : playlist.id);
                          setEditingPlaylistId(null);
                          setPlaylistNameError("");
                          keyboard.hide();
                        }}
                      >
                        <Trash size={17} />
                      </button>
                    </div>
                  </li>
                );
              })}
              {playlists.length === 0 ? (
                <li className="ty-empty">
                  <PlaylistIcon size={28} />
                  <span>还没有歌单，先新建一个</span>
                </li>
              ) : null}
            </ul>
          </MobileScroll>
        </div>
        <p className="ty-sheet-note">
          <Info size={13} /> 歌单保存在本机：内置演示与可恢复的直链刷新后保留；本地文件、百度网盘等仅本次有效。
        </p>
      </BottomSheet>

      {/* Playlist detail */}
      <BottomSheet
        open={sheet === "playlist"}
        onOpenChange={(open) => {
          if (!open) {
            keyboard.hide();
            setPickIds([]);
          }
          setSheet(open ? "playlist" : null);
        }}
        title={activePlaylist?.name ?? "歌单"}
        description={activePlaylist ? `${activePlaylistTracks.length} 首 · 按歌单顺序播放` : undefined}
        snap={0.82}
      >
        <div className="ty-playlist-nav">
          <button
            type="button"
            className="ty-playlist-back"
            aria-label="返回我的歌单"
            onClick={backToPlaylists}
          >
            <CaretLeft size={17} weight="bold" /> 我的歌单
          </button>
          <button
            type="button"
            className="ty-playlist-row-action"
            aria-label="关闭歌单"
            onClick={() => {
              keyboard.hide();
              setSheet(null);
            }}
          >
            <X size={17} />
          </button>
        </div>

        {!activePlaylist ? (
          <div className="ty-empty">
            <MusicNotes size={26} />
            <span>歌单不存在或已被删除</span>
          </div>
        ) : (
          <>
            <div className="ty-playlist-actions">
              <button
                type="button"
                className="ty-primary-block ty-playlist-play"
                data-testid="playlist-play-all"
                aria-label={`播放歌单 ${activePlaylist.name}`}
                disabled={activePlaylistTracks.length === 0}
                onClick={() => playPlaylist(activePlaylist.id)}
              >
                <Play size={17} weight="fill" /> 播放全部
              </button>
              <button
                type="button"
                className="ty-soft-block ty-playlist-add-btn"
                aria-label="添加曲目"
                onClick={openPlaylistPicker}
              >
                <Plus size={16} weight="bold" /> 添加曲目
              </button>
            </div>

            {queue?.playlistId === activePlaylist.id ? (
              <div className="ty-queue-source">
                <span className="ty-queue-source-label">
                  {queueFollowsPlaylist(activePlaylist)
                    ? `正在播放此歌单 · ${queueTracks.length} 首`
                    : `当前队列 · ${queueTracks.length} 首`}
                </span>
                <button
                  type="button"
                  className="ty-queue-source-back"
                  aria-label="返回全库播放"
                  onClick={returnToFullLibrary}
                >
                  <ArrowUUpLeft size={14} weight="bold" /> 返回全库
                </button>
              </div>
            ) : null}

            <div
              className="ty-list-shell ty-playlist-member-shell"
              style={{
                height:
                  activePlaylistTracks.length === 0
                    ? 150
                    : Math.min(320, activePlaylistTracks.length * 56 + 10),
              }}
            >
              <MobileScroll className="ty-sheet-scroll">
                <ul className="ty-playlist-members">
                  {activePlaylistTracks.map((track, index) => {
                    const active = track.id === current?.id;
                    return (
                      <li
                        key={track.id}
                        className={`ty-playlist-member${active ? " is-active" : ""}`}
                        data-track-id={track.id}
                      >
                        <button
                          type="button"
                          className="ty-playlist-member-main"
                          aria-label={`从歌单播放 ${track.title}`}
                          onClick={() => playPlaylist(activePlaylist.id, track.id)}
                        >
                          <span className="ty-queue-index">
                            {active && playing ? (
                              <Pause size={13} weight="fill" />
                            ) : (
                              String(index + 1).padStart(2, "0")
                            )}
                          </span>
                          <TrackThumb track={track} size={42} />
                          <span className="ty-track-meta">
                            <span className="ty-track-title">{track.title}</span>
                            <span className="ty-track-sub">
                              {track.artist} · {track.video ? "视频" : "音频"}
                            </span>
                          </span>
                        </button>
                        <div className="ty-playlist-member-tools">
                          <button
                            type="button"
                            aria-label={`上移 ${track.title}`}
                            disabled={index === 0}
                            onClick={() => movePlaylistTrack(track.id, -1)}
                          >
                            <CaretUp size={15} weight="bold" />
                          </button>
                          <button
                            type="button"
                            aria-label={`下移 ${track.title}`}
                            disabled={index === activePlaylistTracks.length - 1}
                            onClick={() => movePlaylistTrack(track.id, 1)}
                          >
                            <CaretDown size={15} weight="bold" />
                          </button>
                          <button
                            type="button"
                            className="is-danger"
                            aria-label={`从歌单移除 ${track.title}`}
                            onClick={() => removePlaylistTrack(track.id)}
                          >
                            <Trash size={15} />
                          </button>
                        </div>
                      </li>
                    );
                  })}
                  {activePlaylistTracks.length === 0 ? (
                    <li className="ty-empty">
                      <MusicNotes size={26} />
                      <span>歌单还是空的</span>
                      <button
                        type="button"
                        className="ty-soft-block ty-playlist-empty-add"
                        aria-label="从媒体库添加"
                        onClick={openPlaylistPicker}
                      >
                        <Plus size={15} weight="bold" /> 从媒体库添加
                      </button>
                    </li>
                  ) : null}
                </ul>
              </MobileScroll>
            </div>
            <p className="ty-sheet-note">
              <Info size={13} /> 点按曲目会从所选位置开始播放此歌单；编辑歌单不会打断当前播放。移除成员只影响歌单，不删除媒体库文件与收藏。
            </p>
          </>
        )}
      </BottomSheet>

      {/* Add tracks to playlist */}
      <BottomSheet
        open={sheet === "playlist-add"}
        onOpenChange={(open) => {
          if (!open) {
            keyboard.hide();
            setPickIds([]);
          }
          setSheet(open ? "playlist-add" : null);
        }}
        title="添加到歌单"
        description={activePlaylist ? `${activePlaylist.name} · 从媒体库多选` : undefined}
      >
        <div className="ty-playlist-nav">
          <button
            type="button"
            className="ty-playlist-back"
            aria-label="返回歌单详情"
            onClick={() => {
              keyboard.hide();
              setPickIds([]);
              setSheet("playlist");
            }}
          >
            <CaretLeft size={17} weight="bold" /> 返回歌单
          </button>
          <span className="ty-playlist-pick-count">{pickIds.length} 首已选</span>
        </div>

        <div
          className="ty-list-shell ty-playlist-pick-shell"
          style={{ height: Math.min(360, Math.max(120, tracks.length * 54 + 10)) }}
        >
          <MobileScroll className="ty-sheet-scroll">
            <ul className="ty-pick-list">
              {tracks.map((track) => {
                const existing = activePlaylist?.trackIds.includes(track.id) ?? false;
                const checked = pickIds.includes(track.id);
                const sessionOnly = isSessionOnlyTrack(track);
                return (
                  <li key={track.id}>
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={existing || checked}
                      aria-label={existing ? `已在歌单：${track.title}` : `选择 ${track.title}`}
                      disabled={existing}
                      className={`ty-pick-row${existing ? " is-existing" : ""}${checked ? " is-checked" : ""}`}
                      onClick={() => {
                        if (!existing) togglePick(track.id);
                      }}
                    >
                      <span className="ty-pick-box">
                        {existing || checked ? <Check size={13} weight="bold" /> : null}
                      </span>
                      <TrackThumb track={track} size={40} />
                      <span className="ty-track-meta">
                        <span className="ty-track-title">{track.title}</span>
                        <span className="ty-track-sub">
                          {track.artist} · {track.sourceLabel}
                        </span>
                      </span>
                      {existing ? (
                        <span className="ty-pick-tag">已在歌单</span>
                      ) : sessionOnly ? (
                        <span className="ty-pick-tag is-session" title="刷新后会从歌单移除">
                          仅本次
                        </span>
                      ) : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          </MobileScroll>
        </div>

        <button
          type="button"
          className="ty-primary-block"
          data-testid="playlist-add-confirm"
          disabled={pickIds.length === 0}
          onClick={addPickedToPlaylist}
        >
          <Plus size={17} weight="bold" /> 添加 {pickIds.length} 首
        </button>
        <p className="ty-sheet-note">
          <Info size={13} /> 已在歌单中的曲目不会重复添加；标记“仅本次”的曲目刷新后会从歌单移除。
        </p>
      </BottomSheet>

      {/* Details */}
      <BottomSheet open={sheet === "details"} onOpenChange={closeSheetOnChange("details")} title="曲目详情">
        <div className="ty-detail-head">
          <TrackThumb track={current} size={72} />
          <div className="ty-detail-meta">
            <strong>{current.title}</strong>
            <span>{current.artist}</span>
            <SourceBadge kind={current.kind} demo={current.demo} />
          </div>
        </div>
        <dl className="ty-detail-grid">
          <div><dt>时长</dt><dd>{formatTime(displayedDuration)}</dd></div>
          <div><dt>类型</dt><dd>{current.video ? "音乐视频" : "音频"}</dd></div>
          <div><dt>来源</dt><dd>{current.sourceLabel}</dd></div>
          <div><dt>波形</dt><dd>示意波形</dd></div>
        </dl>
        {current.demo ? (
          <div className="ty-demo-banner ty-detail-demo">
            <Info size={17} />
            <div><strong>内置演示内容</strong><p>当前播放的是内置演示样例（本地素材与示意波形），不是网盘文件。</p></div>
          </div>
        ) : null}
        {current.kind === "baidu" ? (
          <div className="ty-demo-banner ty-detail-demo ty-baidu-detail">
            <Cloud size={17} weight="fill" />
            <div>
              <strong>百度网盘 · 真实曲目</strong>
              <p className="ty-baidu-detail-path">{current.baiduPath ?? current.sourceLabel}</p>
              {current.sizeLabel ? <p>文件大小：{current.sizeLabel}。</p> : null}
            </div>
          </div>
        ) : null}
        {current.sizeLabel && current.kind !== "baidu" ? <p className="ty-sheet-note">文件大小：{current.sizeLabel}。文件只在本机播放，刷新后需重新选择。</p> : null}
        <div className="ty-detail-actions">
          <button type="button" className="ty-soft-block" onClick={retryCurrent}><ArrowCounterClockwise size={16} /> 重新加载</button>
          <button type="button" className="ty-soft-block" onClick={() => toggleFavorite(current.id)}>
            <Heart size={16} weight={favorites.has(current.id) ? "fill" : "regular"} /> {favorites.has(current.id) ? "取消收藏" : "加入收藏"}
          </button>
        </div>
      </BottomSheet>

      {/* Timer */}
      <BottomSheet open={sheet === "timer"} onOpenChange={closeSheetOnChange("timer")} title="定时关闭" description={timerRemain !== null ? `剩余 ${formatTime(timerRemain)}` : "到时间后自动暂停播放"}>
        <div className="ty-option-grid">
          {TIMER_OPTIONS.map((m) => (
            <button
              key={m}
              type="button"
              className={`ty-option-card${timerMin === m ? " is-active" : ""}`}
              onClick={() => startTimer(m)}
            >
              <ClockCountdown size={22} />
              <strong>{m} 分钟</strong>
              {timerMin === m ? <Check size={15} weight="bold" className="ty-option-check" /> : null}
            </button>
          ))}
        </div>
        {timerMin ? (
          <button type="button" className="ty-danger-block" onClick={() => { stopTimer(); setSheet(null); }}>
            <X size={16} weight="bold" /> 取消定时
          </button>
        ) : null}
      </BottomSheet>

      {/* Speed */}
      <BottomSheet open={sheet === "speed"} onOpenChange={closeSheetOnChange("speed")} title="播放倍速" description="切换后保持当前进度与播放状态">
        <div className="ty-speed-list">
          {SPEEDS.map((s) => (
            <button
              key={s}
              type="button"
              className={`ty-speed-row${rate === s ? " is-active" : ""}`}
              onClick={() => {
                setRate(s);
                setSheet(null);
                showToast(`倍速已设为 ${s.toFixed(2)}x`);
              }}
            >
              <Gauge size={19} />
              <span>{s === 1 ? "1.0x（标准）" : `${s.toFixed(2)}x`}</span>
              {rate === s ? <Check size={18} weight="bold" /> : null}
            </button>
          ))}
        </div>
      </BottomSheet>

      {/* Output */}
      <BottomSheet
        open={sheet === "output"}
        onOpenChange={closeSheetOnChange("output")}
        title="音频输出"
        description="先在系统设置配对蓝牙耳机或音箱；返回后自动刷新"
        snap={0.82}
      >
        <div className="ty-volume-row">
          <button
            type="button"
            className="ty-volume-mute"
            aria-label={muted ? "取消静音" : "静音"}
            onClick={() => setMuted((m) => !m)}
          >
            <SpeakerHigh size={22} weight={muted || volume === 0 ? "fill" : "regular"} />
          </button>
          <input
            className="ty-volume-range"
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={muted ? 0 : volume}
            aria-label="音量"
            onChange={(e) => {
              const v = Number(e.target.value);
              setVolume(v);
              if (v > 0) setMuted(false);
            }}
          />
          <span className="ty-volume-value">{muted ? "静音" : `${Math.round(volume * 100)}%`}</span>
        </div>

        <div className="ty-output-toolbar">
          <button
            type="button"
            className="ty-soft-block ty-output-pick"
            onClick={() => void pickOutputDevice()}
            disabled={outputBusy || !outputPickerSupported}
            aria-describedby="ty-output-pick-hint"
          >
            {outputBusy ? <SpinnerGap size={16} className="ty-spin" /> : <SpeakerHigh size={16} weight="bold" />}
            {outputBusy ? "切换中…" : outputPickerSupported ? "选择音频设备" : "使用系统选择器"}
          </button>
          <button
            type="button"
            className="ty-icon-refresh"
            aria-label="刷新音频输出设备"
            title="刷新设备列表"
            onClick={() => void loadOutputs()}
            disabled={outputBusy}
          >
            <ArrowCounterClockwise size={17} weight="bold" />
          </button>
        </div>
        {!outputPickerSupported ? (
          <p className="ty-output-inline-hint" id="ty-output-pick-hint">
            当前浏览器不支持页内设备选择器，可直接点按下方设备切换。
          </p>
        ) : null}

        <div className="ty-list-shell ty-output-list-shell" role="listbox" aria-label="音频输出设备">
          <MobileScroll className="ty-sheet-scroll">
            <div className="ty-output-rows">
              <button
                type="button"
                role="option"
                aria-selected={outputId === ""}
                className={`ty-speed-row${outputId === "" ? " is-active" : ""}`}
                onClick={() => void chooseOutput("")}
                disabled={outputBusy}
              >
                <SpeakerHigh size={19} />
                <span>系统默认输出</span>
                {outputId === "" ? <Check size={18} weight="bold" /> : null}
              </button>
              {audioOutputs.map((d, i) => (
                <button
                  key={d.deviceId || `out-${i}`}
                  type="button"
                  role="option"
                  aria-selected={outputId === d.deviceId}
                  className={`ty-speed-row${outputId === d.deviceId ? " is-active" : ""}`}
                  onClick={() => void chooseOutput(d.deviceId)}
                  disabled={outputBusy}
                  title={d.label || `输出设备 ${i + 1}`}
                >
                  <HardDrive size={18} />
                  <span>{d.label || `输出设备 ${i + 1}`}</span>
                  {outputId === d.deviceId ? <Check size={18} weight="bold" /> : null}
                </button>
              ))}
              {audioOutputs.length === 0 ? (
                <p className="ty-output-empty">未枚举到已授权输出设备；请确认蓝牙耳机已在系统中连接。</p>
              ) : null}
            </div>
          </MobileScroll>
        </div>
        {outputHint ? (
          <p className="ty-sheet-note" role="status"><Info size={13} /> {outputHint}</p>
        ) : null}

        <section className="ty-ble-card" aria-labelledby="ty-ble-title">
          <div className="ty-ble-head">
            <span className="ty-ble-icon"><Bluetooth size={19} weight="bold" /></span>
            <div className="ty-ble-heading">
              <h4 id="ty-ble-title">附近蓝牙设备（BLE）</h4>
              <p>仅连接低功耗设备，不能切换音乐输出。</p>
            </div>
          </div>

          {bleStatus === "connected" && bleDeviceName ? (
            <div className="ty-ble-state is-connected" role="status">
              <span className="ty-ble-dot" />
              <span className="ty-ble-name" title={bleDeviceName}>{bleDeviceName}</span>
              <span className="ty-ble-tag">已连接</span>
            </div>
          ) : null}
          {bleStatus === "connecting" ? (
            <div className="ty-ble-state" role="status">
              <SpinnerGap size={15} className="ty-spin" />
              <span>{bleDeviceName ? `正在连接 ${bleDeviceName}…` : "正在选择并连接设备…"}</span>
            </div>
          ) : null}
          {bleStatus === "disconnected" && bleDeviceName ? (
            <div className="ty-ble-state is-disconnected" role="status">
              <Bluetooth size={15} />
              <span className="ty-ble-name" title={bleDeviceName}>{bleDeviceName}</span>
              <span className="ty-ble-tag">已断开</span>
            </div>
          ) : null}
          {bleMessage ? (
            <p className="ty-ble-message" role="alert"><WarningCircle size={13} /> {bleMessage}</p>
          ) : null}

          <div className="ty-ble-actions">
            <button
              type="button"
              className="ty-soft-block ty-ble-connect"
              onClick={() => void connectBleDevice()}
              disabled={bleStatus === "connecting"}
            >
              {bleStatus === "connecting" ? <SpinnerGap size={16} className="ty-spin" /> : <Bluetooth size={16} weight="bold" />}
              {bleDeviceName && bleStatus !== "connected" ? "选择其他设备" : "发现并连接设备"}
            </button>
            {bleStatus === "disconnected" || bleStatus === "error" ? (
              <button
                type="button"
                className="ty-ble-retry"
                onClick={() => void retryBleConnection()}
                disabled={!bleDeviceRef.current}
              >
                <ArrowCounterClockwise size={14} weight="bold" /> 重试
              </button>
            ) : null}
            {bleStatus === "connected" ? (
              <button type="button" className="ty-ble-retry" onClick={disconnectBleDevice}>
                <SignOut size={14} weight="bold" /> 断开
              </button>
            ) : null}
          </div>
          {!bleSupported ? (
            <p className="ty-ble-help">
              请在系统设置 → 蓝牙中配对设备；iOS 可在「设置 → 蓝牙」、Android 可在「设置 → 已连接的设备」查看。
              网页 BLE 需 Chrome/Edge 与 HTTPS 或 localhost。
            </p>
          ) : (
            <p className="ty-ble-help">
              提示：音乐请优先在系统设置中配对并连接蓝牙耳机或音箱，返回本面板会自动刷新输出列表。
            </p>
          )}
        </section>
      </BottomSheet>

      {/* Queue */}
      <BottomSheet open={sheet === "queue"} onOpenChange={closeSheetOnChange("queue")} title="播放队列" description={`${queueTracks.length} 首 · ${PLAY_MODE_LABELS[playMode]}`}>
        {queue ? (
          <div className="ty-queue-source">
            <span className="ty-queue-source-label">
              来源：<strong title={queueSourceLabel}>{queueSourceLabel}</strong>
            </span>
            <button
              type="button"
              className="ty-queue-source-back"
              aria-label="返回全库播放"
              onClick={returnToFullLibrary}
            >
              <ArrowUUpLeft size={14} weight="bold" /> 返回全库
            </button>
          </div>
        ) : null}
        <div className="ty-list-shell ty-queue-shell">
          <MobileScroll className="ty-sheet-scroll">
            <ol className="ty-queue-list">
              {queueTracks.map((t, i) => {
                const active = t.id === current?.id;
                return (
                  <li key={t.id}>
                    <button type="button" className={`ty-queue-row${active ? " is-active" : ""}`} onClick={() => { playTrack(t.id); setSheet(null); }}>
                      <span className="ty-queue-index">{active && playing ? <Pause size={13} weight="fill" /> : String(i + 1).padStart(2, "0")}</span>
                      <TrackThumb track={t} size={44} />
                      <span className="ty-track-meta">
                        <span className="ty-track-title">{t.title}</span>
                        <span className="ty-track-sub">{t.artist} · {t.video ? "视频" : "音频"}</span>
                      </span>
                      <span className="ty-track-time">{formatTime(t.duration)}</span>
                    </button>
                  </li>
                );
              })}
            </ol>
          </MobileScroll>
        </div>
      </BottomSheet>
    </div>
  );
}

