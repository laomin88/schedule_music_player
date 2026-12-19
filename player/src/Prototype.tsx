import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import { ackShare, importShare, listImports, removeImport, watchShares, type Item } from "./share/client";
import { extractShareUrl } from "./share/resolver";
import type { Pending, Phase } from "./share/contracts";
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
  SpeakerSlash,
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
  CaretUp,
  PencilSimple,
  ArrowUUpLeft,
  Playlist as PlaylistIcon,
  FolderSimple,
  MagnifyingGlass,
  SpinnerGap,
  SignOut,
  CloudCheck,
  Bluetooth,
  CloudArrowDown,
  DownloadSimple,
} from "@phosphor-icons/react";
import {
  deleteSyncFolderFile,
  isSyncFolderStorageAvailable,
  isSyncMediaFile,
  isSyncVideoFile,
  loadSyncFolderFiles,
  saveSyncFolderFiles,
  type SyncFolderRecord,
} from "./baiduOffline";
import {
  BottomSheet,
  KeyboardInput,
  MobileScroll,
  useKeyboard,
  useMobileDevice,
} from "./mobile";
import {
  REPEAT_OPTIONS,
  SCHEDULE_ACTIONS,
  SCHEDULE_ACTION_LABELS,
  WEEKDAY_LABELS,
  buildDateOptions,
  collectDue,
  createScheduleId,
  dateAtLocal,
  draftToSchedule,
  isPlayAction,
  loadScheduleStore,
  localDateKey,
  makeDefaultDraft,
  nextOccurrence,
  pad2,
  repeatLabel,
  saveScheduleStore,
  scheduleActionOf,
  scheduleToDraft,
  validateDraft,
  type PlaySchedule,
  type ScheduleAction,
  type ScheduleDraft,
  type ScheduleStore,
} from "./schedule";
import {
  MAX_PLAYLIST_NAME,
  createPlaylistId,
  isPersistablePlaylistTrack,
  loadPlaylistStore,
  normalizePlaylistName,
  savePlaylistStore,
  validatePlaylistName,
  type Playlist,
  type PlaylistItem,
  type PlaylistStore,
} from "./playlists";

/* ---------------------------------- types --------------------------------- */
const onNas = document.documentElement.hasAttribute("data-fnos");
const art = (name: string) => (onNas ? "/app/tingyu/assets/" : "/assets/player/") + name;
const sample = (id: string, file: string) => onNas ? "/app/tingyu/media/demo-" + id : "/assets/player/" + file;
const isNativeApp = document.documentElement.hasAttribute("data-native");
type NearbyDevice = { id: string; name: string; state: "nearby" | "pairing" | "paired" | "connected" };
const deviceLabels = { nearby: "附近设备", pairing: "配对中…", paired: "已配对", connected: "音频已连接" };
type BluetoothState = { devices: NearbyDevice[]; scanning: boolean; canSwitch: boolean; message: string };
type AudioRoute = { output: string };
type RouteVideo = HTMLVideoElement & { webkitShowPlaybackTargetPicker?: () => void };
interface BluetoothAudio {
  search(): Promise<{ message?: string } | void>;
  addListener(event: "devicesChanged", receive: (state: BluetoothState) => void): Promise<PluginListenerHandle>;
  addListener(event: "routeChanged", receive: (route: AudioRoute) => void): Promise<PluginListenerHandle>;
  current(): Promise<AudioRoute>;
  watch(): Promise<void>;
  close(): Promise<void>;
  stopSearch(): Promise<void>;
  pair(options: { id: string }): Promise<void>;
  switchOutput(): Promise<void>;
}

const nativeBluetooth = isNativeApp && Capacitor.isPluginAvailable("BluetoothAudio")
  ? registerPlugin<BluetoothAudio>("BluetoothAudio")
  : null;
const isIOSApp = isNativeApp && Capacitor.getPlatform() === "ios";
const isAndroidApp = isNativeApp && Capacitor.getPlatform() === "android";
const usesSystemVolume = isIOSApp || isAndroidApp;

const shareLabels = { douyin: "抖音", xiaohongshu: "小红书", file: "系统分享" };
const phaseLabels = { resolving: "正在解析作品…", downloading: "正在下载到本机…", saving: "正在保存…" };
type ShareJob = Pending & { title?: string };
type SourceKind = Item["platform"] | "demo" | "local" | "baidu" | "http" | "nas";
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
  | "playlists"
  | "my-playlists"
  | "playlist"
  | "playlist-add"
  | "details"
  | "more"
  | null;

type TimerAction = "play" | "pause";

/** 蓝牙 GATT 连接的唯一状态机。 */
type BleStatus = "idle" | "choosing" | "connecting" | "connected" | "disconnected" | "error";

interface PlayLimitState {
  deadline: number;
  scheduleId: string;
  minutes: number;
}

/** 播放歌单时复制的有序 ID 快照；null 表示按整个媒体库播放。 */
interface QueueSnapshot {
  playlistId: string;
  trackIds: string[];
}

interface PlaylistEditorState {
  /** null while creating a new playlist. */
  id: string | null;
  name: string;
  items: PlaylistItem[];
  confirmDelete: boolean;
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
  /** 按需缓存（B）：bdpan 文件 id 与该服务会话，独立于旧 OAuth 会话。 */
  bdpanId?: string;
  bdpanSessionId?: string;
  bdpanPath?: string;
  /** 导入同步文件夹（C）：相对路径，同时作为 IndexedDB 副本的键。 */
  syncPath?: string;
  /** 上次导入的时间与大小，用于判断再次选择时内容是否变化。 */
  syncModified?: number;
  syncSize?: number;
}

/** Session-only members are shown with a “仅本次” tag in the picker. */
function isSessionOnlyTrack(track: Track): boolean {
  return !isPersistablePlaylistTrack(track, isNativeApp);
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
 * Same-origin only. The development preview page is browsed at
 * 127.0.0.1:5181 and the Baidu Node service is fixed at 127.0.0.1:8787;
 * /api/baidu is same-origin from the page (preview proxy or dev:baidu serves
 * both). Plain static hosting has no API, so fetch fails or receives the SPA
 * HTML fallback — both surface as an explicit unavailable state.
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

/** Max wait for the popup OAuth flow before polling stops and asks to retry. */
const BAIDU_LOGIN_TIMEOUT_MS = 180_000;

/** Human-readable Chinese message for every Baidu request failure. */
function baiduErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    const e = err as Error & { status?: number; unavailable?: boolean };
    if (e.unavailable) {
      return "本机网盘服务不可用。请在 player 目录运行 npm run dev:baidu（固定 127.0.0.1:8787）后重试。";
    }
    if (e.status === 401) return "网盘授权已过期，请重新连接百度网盘。";
    if (typeof e.status === "number") return e.message || `网盘请求失败（${e.status}）`;
    return "网络异常，无法连接网盘服务（127.0.0.1:8787），请检查服务后重试。";
  }
  return "网络异常，请稍后重试。";
}

/* --------------------------- bdpan (个人按需缓存) -------------------------- */

const BDPAN_API_PREFIX = "/api/baidu/bdpan";
/** The only netdisk directory this personal flow is allowed to browse. */
const BDPAN_ROOT = "/apps/bdpan";

interface BdpanStatus {
  available: boolean;
  connected: boolean;
  sessionId?: string;
  error?: string;
}

interface BdpanEntry {
  id: string;
  path: string;
  name: string;
  isDir: boolean;
  video: boolean;
  size: number;
  cached?: boolean;
}

interface BdpanListResult {
  items: BdpanEntry[];
  nextStart: null;
  error?: string;
}

type BdpanPhase = "probing" | "ready" | "unavailable" | "disconnected" | "error";

async function bdpanRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(BDPAN_API_PREFIX + path, init);
  const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok) {
    const err = new Error(data?.error || `请求失败（${res.status}）`) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  if (!data || typeof data !== "object") {
    const err = new Error("本机百度网盘服务不可用") as Error & { unavailable?: boolean };
    err.unavailable = true;
    throw err;
  }
  return data as T;
}

function bdpanErrorMessage(err: unknown): { message: string; unavailable: boolean } {
  if (err instanceof Error) {
    const e = err as Error & { status?: number; unavailable?: boolean };
    if (e.unavailable) {
      return {
        message: "无法连接本机百度网盘服务，请确认已安装官方 bdpan 3.9 或更高版本并保持本机服务运行。",
        unavailable: true,
      };
    }
    if (e.status === 401) {
      return { message: "百度网盘登录已失效，请重新登录后再试。", unavailable: false };
    }
    if (typeof e.status === "number") {
      return { message: e.message || `网盘请求失败（${e.status}）`, unavailable: false };
    }
    return {
      message: "网络异常，无法连接本机百度网盘服务（127.0.0.1:8787）。",
      unavailable: true,
    };
  }
  return { message: "网络异常，请稍后重试。", unavailable: false };
}

function bdpanTrackKey(sessionId: string, id: string): string {
  return `bdpan:${sessionId}:${id}`;
}

function bdpanParentDir(path: string): string {
  const clean = path.replace(/\/+$/, "");
  if (!clean || clean === BDPAN_ROOT) return BDPAN_ROOT;
  const idx = clean.lastIndexOf("/");
  const parent = idx <= 0 ? BDPAN_ROOT : clean.slice(0, idx);
  return parent.startsWith(BDPAN_ROOT) ? parent : BDPAN_ROOT;
}

/** Display artist for an imported file: its subfolder name, else 离线音乐. */
function syncFolderArtist(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts.length >= 3 ? parts[parts.length - 2] : "离线音乐";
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
    src: sample("evening", "evening.mp4"),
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
    src: sample("tide", "tide.m4a"),
    duration: 161,
    peaks: TIDE_PEAKS,
    cover: art("tide.png"),
    demo: true,
  },
  {
    id: "demo-garden",
    title: "林间来信",
    artist: "小满",
    sourceLabel: "内置演示",
    kind: "demo",
    src: sample("garden", "garden.m4a"),
    duration: 185,
    peaks: GARDEN_PEAKS,
    cover: art("garden.png"),
    demo: true,
  },
];

/** Restored HTTP direct links become normal library tracks with a synthetic waveform. */
function initialTracksFromPlaylistBoot(
  boot: ReturnType<typeof loadPlaylistStore>,
): Track[] {
  const known = new Set(DEMO_TRACKS.map((track) => track.id));
  const extra: Track[] = [];
  boot.tracks.forEach((saved) => {
    if (known.has(saved.id)) return;
    known.add(saved.id);
    extra.push({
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
  return [...DEMO_TRACKS, ...extra];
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

function shareTrack(item: Item): Track {
  return {
    id: item.key, kind: item.platform, title: item.title,
    artist: item.author || "已下载", sourceLabel: shareLabels[item.platform],
    duration: item.duration, video: item.video, src: item.src,
    blobUrl: item.src.startsWith("blob:") ? item.src : undefined,
    sizeLabel: formatSize(item.bytes), peaks: makePeaks(item.bytes),
  };
}

function SourceBadge({ kind, demo, label }: { kind: SourceKind; demo?: boolean; label?: string }) {
  if (kind === "nas") return <span className="ty-badge ty-badge-local"><HardDrive size={11}/> NAS</span>;
  if (label === "网盘缓存")
    return (
      <span className="ty-badge ty-badge-baidu">
        <Cloud size={11} weight="fill" /> 网盘缓存
      </span>
    );
  if (label === "同步文件夹")
    return (
      <span className="ty-badge ty-badge-local">
        <FolderOpen size={11} weight="fill" /> 同步文件夹
      </span>
    );
  if (kind === "douyin" || kind === "xiaohongshu" || kind === "file")
    return <span className="ty-badge ty-badge-http"><HardDrive size={11} /> {shareLabels[kind]}</span>;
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
        src={art("disc.png")}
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
          src={art("disc.png")}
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

function NativeBluetoothPanel({ api, media }: { api: BluetoothAudio; media: RouteVideo | null }) {
  const ios = Capacitor.getPlatform() === "ios";
  const [status, setStatus] = useState<BluetoothState>({ devices: [], scanning: false, canSwitch: false, message: "" });
  const [output, setOutput] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [searched, setSearched] = useState(false);
  const pairing = status.devices.some(d => d.state === "pairing");
  const showPicker = ios ? typeof media?.webkitShowPlaybackTargetPicker === "function" : status.canSwitch;

  useEffect(() => {
    let disposed = false;
    const listener = ios
      ? api.addListener("routeChanged", route => { setOutput(route.output); setNotice(""); })
      : api.addListener("devicesChanged", setStatus);
    listener.then(async () => {
      if (disposed) return;
      if (ios) setOutput((await api.current()).output);
      else await api.watch();
    }).catch(() => setNotice("暂时无法读取蓝牙状态，请重新打开面板。"));
    return () => {
      disposed = true;
      void listener.then(handle => handle.remove()).catch(() => {});
      if (!ios) void api.close().catch(() => {});
    };
  }, [api, ios]);

  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setNotice("");
    try { await action(); }
    catch (error) { setNotice(error instanceof Error ? error.message : "连接未完成，请重试。"); }
    finally { setBusy(false); }
  }

  function search() {
    void perform(async () => {
      if (status.scanning) return api.stopSearch();
      const result = await api.search();
      if (result?.message) setNotice(result.message);
      setSearched(true);
    });
  }

  function guidance() {
    if (notice || status.message) return notice || status.message;
    if (ios) return "可搜索支持 iAP 的配件。其他耳机首次配对需在 iOS 蓝牙设置中完成。";
    if (pairing) return "请在系统配对弹窗中确认。";
    if (status.scanning) return "正在搜索附近的设备…";
    if (status.devices.some(d => d.state === "nearby")) return "点选要连接的耳机或音箱，在弹窗中确认配对。";
    if (status.devices.some(d => d.state === "connected")) return "已连接蓝牙音频，可继续播放或切换输出。";
    if (status.devices.length) return "已配对的设备可在音频输出中选择。";
    return searched ? "没有找到设备，请确认设备处于配对模式并靠近手机。" : "让耳机或音箱进入配对模式，再开始搜索。";
  }

  return (
    <section className="ty-pair-card" aria-labelledby="ty-native-bt">
      <div className="ty-pair-head">
        <span className="ty-pair-icon"><Bluetooth size={21} weight="bold" /></span>
        <h4 id="ty-native-bt">蓝牙耳机与音箱</h4>
      </div>
      {output && <p className="ty-pair-help" role="status">当前输出 · {output}</p>}
      <p className="ty-pair-help" role="status">{guidance()}</p>
      <button type="button" className="ty-primary-block" disabled={busy || pairing} onClick={search}>
        {busy || status.scanning ? <SpinnerGap size={18} className="ty-spin" /> : <MagnifyingGlass size={18} weight="bold" />}
        {status.scanning ? "停止搜索" : ios ? "搜索兼容配件" : searched ? "重新搜索" : "搜索附近设备"}
      </button>
      {status.devices.length > 0 && (
        <ul className="ty-nearby-list" aria-label="蓝牙设备">
          {status.devices.map(d => (
            <li key={d.id}>
              <span><strong>{d.name}</strong><small>{d.id.slice(-5)} · {deviceLabels[d.state]}</small></span>
              {d.state === "nearby" && (
                <button type="button" className="ty-soft-block" disabled={busy || pairing}
                  onClick={() => void perform(() => api.pair({ id: d.id }))}>配对并连接</button>
              )}
              {d.state === "pairing" && <SpinnerGap size={18} className="ty-spin" />}
              {d.state === "connected" && <Check size={18} weight="bold" />}
            </li>
          ))}
        </ul>
      )}
      {showPicker ? (
        <button type="button" className="ty-soft-block ty-route-picker" disabled={busy || pairing}
          onClick={() => void perform(async () => {
            if (ios) media?.webkitShowPlaybackTargetPicker?.();
            else await api.switchOutput();
          })}>
          <SpeakerHigh size={17} weight="bold" /> 选择音频输出
        </button>
      ) : ios || status.devices.some(d => d.state === "paired") ? (
        <p className="ty-pair-help">{ios ? "可在控制中心切换音频输出。" : "如未自动连接，在通知栏的媒体输出中选择设备。"}</p>
      ) : null}
    </section>
  );
}

function BluetoothAudioGuide({ canChooseOutput }: { canChooseOutput: boolean }) {
  return (
    <section className="ty-pair-card" aria-labelledby="ty-pair-title">
      <div className="ty-pair-head">
        <span className="ty-pair-icon"><Bluetooth size={21} weight="bold" /></span>
        <h4 id="ty-pair-title">连接蓝牙耳机或音箱</h4>
      </div>
      <ol className="ty-pair-steps">
        <li>让设备进入配对模式，在系统蓝牙设置中连接。</li>
        <li>{canChooseOutput ? "返回后，点选上方的设备或使用系统默认输出。" : "在系统声音设置中，将它选为输出设备。"}</li>
      </ol>
    </section>
  );
}

type AndroidVolume = { index: number; min: number; max: number; fixed: boolean };
const systemVolume = registerPlugin<{
  show(frame: { x: number; y: number; width: number; height: number; viewport: number }): Promise<void>;
  hide(): Promise<void>;
  addListener(event: "volumeChanged", receive: (state: AndroidVolume | { unavailable: true }) => void): Promise<PluginListenerHandle>;
  watch(): Promise<void>;
  setVolume(options: { index: number }): Promise<void>;
}>("SystemVolume");

function VolumeRange({ value, min, max, muted = false, onChange }: {
  value: number; min: number; max: number; muted?: boolean; onChange: (value: number) => void;
}) {
  const percent = muted ? 0 : Math.round((value - min) * 100 / (max - min));
  return (
    <>
      <input
        className="ty-volume-range"
        type="range"
        min={min}
        max={max}
        step={isAndroidApp ? 1 : 0.01}
        value={muted ? min : value}
        style={{ "--vol": `${percent}%` } as CSSProperties}
        aria-label={isAndroidApp ? "系统媒体音量" : "播放器音量"}
        aria-valuetext={`${percent}%`}
        onChange={e => onChange(e.currentTarget.valueAsNumber)}
      />
      <span className="ty-volume-value">{muted ? "静音" : `${percent}%`}</span>
    </>
  );
}

function PlayerVolumeSlider({ media, muted, unmute }: {
  media: HTMLMediaElement; muted: boolean; unmute: () => void;
}) {
  const [volume, setVolume] = useState(media.volume);
  useEffect(() => {
    const sync = () => setVolume(media.volume);
    media.addEventListener("volumechange", sync);
    return () => media.removeEventListener("volumechange", sync);
  }, [media]);

  return <VolumeRange min={0} max={1} value={volume} muted={muted} onChange={value => {
    media.volume = value;
    setVolume(media.volume);
    if (value > 0) unmute();
  }} />;
}

function AndroidVolumeSlider() {
  const [level, setLevel] = useState<AndroidVolume | string>("正在读取系统音量…");
  const fallback = "请用侧边按键调节系统音量";

  useEffect(() => {
    let disposed = false;
    const listener = systemVolume.addListener("volumeChanged", state => {
      if (disposed) return;
      setLevel("unavailable" in state || state.max <= state.min || state.fixed
        ? "请在系统或输出设备上调节音量" : state);
    });
    void listener.then(() => {
      if (!disposed) return systemVolume.watch();
    }).catch(() => setLevel(fallback));
    return () => {
      disposed = true;
      void listener.then(handle => handle.remove()).catch(() => {});
      void systemVolume.hide().catch(() => {});
    };
  }, []);

  if (typeof level === "string") return <div className="ty-system-volume">{level}</div>;
  return <VolumeRange min={level.min} max={level.max} value={level.index} onChange={index => {
    setLevel({ ...level, index });
    void systemVolume.setVolume({ index }).catch(() => setLevel(fallback));
  }} />;
}

function IOSVolumeSlider() {
  const slot = useRef<HTMLDivElement>(null);
  const [hint, setHint] = useState("");

  useEffect(() => {
    const el = slot.current;
    const sheet = el?.closest(".bottom-sheet");
    if (!el || !sheet) return;
    let disposed = false;
    const position = () => {
      if (disposed) return;
      const { x, y, width, height } = el.getBoundingClientRect();
      const viewport = window.visualViewport;
      void systemVolume.show({
        x: x - (viewport?.offsetLeft ?? 0),
        y: y - (viewport?.offsetTop ?? 0),
        width, height, viewport: viewport?.width ?? window.innerWidth,
      }).then(() => setHint(""), (error) => {
        setHint(error.code === "UNAVAILABLE" ? "请在真机上调节系统音量" : "请用侧边按键调节系统音量");
      });
    };
    const observer = new ResizeObserver(position);
    // Wait for the sheet's slide-in transform before positioning the UIKit view.
    void Promise.allSettled(sheet.getAnimations().map((a) => a.finished)).then(() => {
      if (disposed) return;
      observer.observe(el);
      observer.observe(sheet);
      window.addEventListener("resize", position);
      window.visualViewport?.addEventListener("resize", position);
      window.visualViewport?.addEventListener("scroll", position);
    });
    return () => {
      disposed = true;
      observer.disconnect();
      window.removeEventListener("resize", position);
      window.visualViewport?.removeEventListener("resize", position);
      window.visualViewport?.removeEventListener("scroll", position);
      void systemVolume.hide().catch(() => {});
    };
  }, []);

  return <div ref={slot} className="ty-system-volume">{hint}</div>;
}

/* ---------------------------------- app ----------------------------------- */

interface NasHost {
  background: boolean;
  catalog: {id: string; title: string; folder: string; video: boolean}[];
  refresh: () => Promise<void>;
  render: (player: {
    current: Track; tracks: Track[]; queue: Track[]; playlists: Playlist[];
    playing: boolean; time: number; rate: number; playMode: PlayMode;
    favorites: Set<string>; favorite: (id: string) => void;
    openLibrary: () => void; openPlaylists: () => void; add: () => void;
    play: (id: string, position?: number, speed?: number, ids?: string[], mode?: PlayMode) => void;
    playInQueue: (id: string) => void;
    pause: () => void;
  }) => React.ReactNode;
}

function nasTracks(catalog: NasHost["catalog"]): Track[] {
  return catalog.filter(t => /^[a-f0-9]{64}$/.test(t.id)).map(t => ({
    id: "nas-" + t.id, title: t.title, artist: t.folder, kind: "nas", sourceLabel: "NAS 曲库",
    src: "/app/tingyu/media/" + t.id, video: t.video, duration: 0, peaks: makePeaks(hashStringSeed(t.id)),
  }));
}

export default function Prototype({ fnos }: { fnos?: NasHost } = {}) {
  const { device } = useMobileDevice();
  const keyboard = useKeyboard();

  // Read playlists once, before the track list exists: restored HTTP direct
  // links must join the initial library, while unresolvable members stay as
  // explicit "re-add" placeholders. Nothing is played automatically.
  const playlistBootRef = useRef<ReturnType<typeof loadPlaylistStore> | null>(null);
  if (!playlistBootRef.current) playlistBootRef.current = loadPlaylistStore(isNativeApp);
  const playlistBoot = playlistBootRef.current;

  const [tracks, setTracks] = useState<Track[]>(() => [...initialTracksFromPlaylistBoot(playlistBoot), ...nasTracks(fnos?.catalog ?? [])]);
  const [currentId, setCurrentId] = useState<string>(DEMO_TRACKS[0].id);
  const [favorites, setFavorites] = useState<Set<string>>(() => {
    if (fnos) {
      try {
        const ids = JSON.parse(localStorage.getItem("ty-fnos-favorites") || "null");
        if (Array.isArray(ids)) return new Set(ids.filter(id => tracks.some(t => t.id === id)));
      } catch { /* Browser storage is optional. */ }
    }
    return new Set(["demo-evening"]);
  });
  useEffect(() => {
    if (!onNas) return;
    try {
      localStorage.setItem("ty-fnos-favorites", JSON.stringify([...favorites].filter(id => /^(demo-|nas-)/.test(id))));
    } catch { /* Private browsing. */ }
  }, [favorites]);
  const catalog = fnos?.catalog;
  const lastCatalog = useRef(catalog);
  useEffect(() => {
    if (!catalog || lastCatalog.current === catalog) return;
    lastCatalog.current = catalog;
    const entries = nasTracks(catalog);
    setTracks(prev => {
      const existing = new Map(prev.map(t => [t.id, t]));
      return [...prev.filter(t => t.kind !== "nas"), ...entries.map(t => existing.get(t.id) ?? t)];
    });
    if (currentId.startsWith("nas-") && !entries.some(t => t.id === currentId)) setCurrentId(DEMO_TRACKS[0].id);
  }, [catalog, currentId]);
  const background = fnos?.background ?? false;
  const handoff = useRef<{id: string; position: number} | null>(null);
  const [filter, setFilter] = useState<"all" | "fav">("all");

  const [mode, setMode] = useState<Mode>("listen");
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(INITIAL_TIME);
  const [duration, setDuration] = useState(DEMO_TRACKS[0].duration);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(1);
  const [playMode, setPlayMode] = useState<PlayMode>("normal");

  const [sheet, setSheet] = useState<SheetName>(null);
  const [addTab, setAddTab] = useState<"local" | "baidu" | "link">("local");
  const [linkUrl, setLinkUrl] = useState("");
  const [linkTitle, setLinkTitle] = useState("");
  const [linkError, setLinkError] = useState("");
  const [jobs, setJobs] = useState<ShareJob[]>([]);
  const [phase, setPhase] = useState<Phase | null>(null);
  const [shareError, setShareError] = useState("");
  const [retry, setRetry] = useState(0);
  const [restored, setRestored] = useState(false);
  const job = jobs[0];
  const [libraryQuery, setLibraryQuery] = useState("");

  // ---- Baidu netdisk connection & browser state ----
  const [baiduStatus, setBaiduStatus] = useState<BaiduStatus | null>(null);
  const [baiduStatusState, setBaiduStatusState] = useState<BaiduLoadState>("loading");
  const [baiduStatusError, setBaiduStatusError] = useState("");
  const [baiduAuthMessage, setBaiduAuthMessage] = useState("");
  const [baiduConnecting, setBaiduConnecting] = useState(false);
  const [baiduPathStack, setBaiduPathStack] = useState<string[]>([]);
  const [baiduNodes, setBaiduNodes] = useState<Record<string, BaiduNode>>({});
  // Epoch bumped by every session-breaking cleanup: stale status/list/HEAD
  // responses captured with the old epoch are discarded.
  const baiduEpochRef = useRef(0);
  // Monotonic token for directory navigation ordering inside one epoch.
  const baiduDirSeqRef = useRef(0);
  const baiduPollBusyRef = useRef(false);
  const baiduStatusRef = useRef<BaiduStatus | null>(null);
  const baiduLoginWindowRef = useRef<Window | null>(null);
  const baiduPollTimerRef = useRef<number | null>(null);
  const baiduLoginTimeoutRef = useRef<number | null>(null);
  const autoEnteredSessionRef = useRef<string | null>(null);

  const [scheduleStore, setScheduleStore] = useState<ScheduleStore>(() => loadScheduleStore());
  const scheduleStoreRef = useRef<ScheduleStore>(scheduleStore);
  const commitScheduleStore = useCallback((updater: (prev: ScheduleStore) => ScheduleStore) => {
    const next = updater(scheduleStoreRef.current);
    scheduleStoreRef.current = next;
    setScheduleStore(next);
  }, []);
  useEffect(() => {
    saveScheduleStore(scheduleStore);
  }, [scheduleStore]);

  // ---- playlists ----
  const [playlistStore, setPlaylistStore] = useState<PlaylistStore>(playlistBoot.store);
  const playlistStoreRef = useRef<PlaylistStore>(playlistStore);
  /** Last payload known to be on disk; unknown newer versions are never clobbered. */
  const playlistRawRef = useRef<string | null>(playlistBoot.raw);
  const commitPlaylistStore = useCallback((updater: (prev: PlaylistStore) => PlaylistStore) => {
    const next = updater(playlistStoreRef.current);
    playlistStoreRef.current = next;
    setPlaylistStore(next);
  }, []);
  const [activePlaylistId, setActivePlaylistId] = useState<string | null>(null);
  const activePlaylistIdRef = useRef<string | null>(null);
  const setActivePlaylist = useCallback((id: string | null) => {
    activePlaylistIdRef.current = id;
    setActivePlaylistId(id);
  }, []);

  /**
   * The playback queue is a snapshot taken when a playlist starts: editing or
   * deleting the playlist must not reorder, truncate or interrupt it.
   */
  const [queue, setQueue] = useState<QueueSnapshot | null>(null);
  const queueRef = useRef<QueueSnapshot | null>(queue);
  const applyQueue = useCallback(
    (snapshot: QueueSnapshot | null) => {
      queueRef.current = snapshot;
      setQueue(snapshot);
      setActivePlaylist(snapshot ? snapshot.playlistId : null);
    },
    [setActivePlaylist],
  );
  const [playlistEditor, setPlaylistEditor] = useState<PlaylistEditorState | null>(null);
  /** Opened from the schedule editor: choosing/creating returns to the draft. */
  const [playlistPickForSchedule, setPlaylistPickForSchedule] = useState(false);
  // ---- Library “my playlists” browser (independent from playback scope) ----
  const [newPlaylistName, setNewPlaylistName] = useState("");
  const [playlistNameError, setPlaylistNameError] = useState("");
  const [playlistRenameId, setPlaylistRenameId] = useState<string | null>(null);
  const [playlistRenameDraft, setPlaylistRenameDraft] = useState("");
  const [playlistConfirmDeleteId, setPlaylistConfirmDeleteId] = useState<string | null>(null);
  const [browsingPlaylistId, setBrowsingPlaylistId] = useState<string | null>(null);
  const [playlistPickIds, setPlaylistPickIds] = useState<string[]>([]);

  const [timerAction, setTimerAction] = useState<TimerAction>("play");
  const [now, setNow] = useState<number>(Date.now());
  const [editorId, setEditorId] = useState<string | "new" | null>(null);
  const [draft, setDraft] = useState<ScheduleDraft | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const [playLimit, setPlayLimitState] = useState<PlayLimitState | null>(null);
  const playLimitRef = useRef<PlayLimitState | null>(null);
  const setPlayLimit = useCallback((value: PlayLimitState | null) => {
    playLimitRef.current = value;
    setPlayLimitState(value);
  }, []);
  /** A scheduled run requested but not yet confirmed by actual playback. */
  const pendingPlayRef = useRef<{
    scheduleId: string;
    trackId: string;
    durationMinutes: number | null;
    title: string;
    note?: string;
  } | null>(null);

  // ---- B: personal on-demand cache (/api/baidu/bdpan) ----
  // Status is probed only after the user clicks 按需缓存, never on panel open.
  const [bdpanOpen, setBdpanOpen] = useState(false);
  const [bdpanPhase, setBdpanPhase] = useState<BdpanPhase>("probing");
  const [bdpanMessage, setBdpanMessage] = useState("");
  const [bdpanSessionId, setBdpanSessionId] = useState<string | undefined>(undefined);
  const [bdpanPath, setBdpanPath] = useState(BDPAN_ROOT);
  const [bdpanEntries, setBdpanEntries] = useState<BdpanEntry[]>([]);
  const [bdpanDirLoading, setBdpanDirLoading] = useState(false);
  const [bdpanDirError, setBdpanDirError] = useState("");
  const [bdpanBusyId, setBdpanBusyId] = useState<string | null>(null);
  const [bdpanCacheError, setBdpanCacheError] = useState("");
  const [bdpanFailedId, setBdpanFailedId] = useState<string | null>(null);
  const bdpanSessionRef = useRef<string | null>(null);
  const bdpanSeqRef = useRef(0);
  // Invalidates an in-flight cache POST when the user leaves the panel, goes
  // back, navigates directories or switches account, so a late response cannot
  // hijack playback.
  const bdpanCacheTokenRef = useRef(0);
  const bdpanUiRef = useRef({ sheet, addTab, open: bdpanOpen });
  bdpanUiRef.current = { sheet, addTab, open: bdpanOpen };

  // ---- C: imported sync folder (browser-persisted copies) ----
  const syncInputRef = useRef<HTMLInputElement | null>(null);
  // Paths the user removed this session: a late IndexedDB restore must not
  // bring them back.
  const removedSyncPathsRef = useRef<Set<string>>(new Set());
  const [syncDirSupported] = useState(
    () => typeof document !== "undefined" && "webkitdirectory" in HTMLInputElement.prototype,
  );
  const [syncStorageAvailable, setSyncStorageAvailable] = useState<boolean | null>(null);
  const [syncImportBusy, setSyncImportBusy] = useState(false);

  const [audioOutputs, setAudioOutputs] = useState<MediaDeviceInfo[]>([]);
  const [outputId, setOutputId] = useState<string>("");
  const [outputHint, setOutputHint] = useState("");
  const [outputEnvHint, setOutputEnvHint] = useState("");
  const [outputRefresh, setOutputRefresh] = useState<"idle" | "refreshing" | "done">("idle");
  const [outputBusy, setOutputBusy] = useState(false);
  const [outputLost, setOutputLost] = useState(false);
  const [bleStatus, setBleStatus] = useState<BleStatus>("idle");
  const [bleDeviceName, setBleDeviceName] = useState("");
  const [bleMessage, setBleMessage] = useState("");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastData | null>(null);

  const audioRef = useRef<HTMLVideoElement | null>(null);
  const outputBusyRef = useRef(false);
  const outputSeqRef = useRef(0);
  const outputSelectedAtRef = useRef(0);
  const bleDeviceRef = useRef<BluetoothDeviceLike | null>(null);
  const bleListenerRef = useRef<(() => void) | null>(null);
  const bleStatusRef = useRef<BleStatus>("idle");
  const bleRunRef = useRef(0);
  const mountedRef = useRef(true);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const objectUrlsRef = useRef<Set<string>>(new Set());
  const toastTimerRef = useRef<number | null>(null);
  const playIntentRef = useRef(false);
  const currentIdRef = useRef(currentId);
  currentIdRef.current = currentId;
  const tracksRefForError = useRef<Track[]>(tracks);
  tracksRefForError.current = tracks;
  const initialSeekPendingRef = useRef(true);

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

  const playlists = playlistStore.playlists;
  const activePlaylist = playlists.find((p) => p.id === activePlaylistId) ?? null;
  /** Playlist shown in the library browser; never used as playback scope. */
  const browsingPlaylist = playlists.find((p) => p.id === browsingPlaylistId) ?? null;
  const playlistConfirmTarget = playlistConfirmDeleteId
    ? playlists.find((p) => p.id === playlistConfirmDeleteId) ?? null
    : null;
  /** Effective queue: a playlist snapshot, or the whole library when null. */
  const queueTracks = useMemo(() => {
    if (!queue) return tracks;
    const byId = new Map(tracks.map((track) => [track.id, track]));
    const seen = new Set<string>();
    const scoped: Track[] = [];
    queue.trackIds.forEach((id) => {
      if (seen.has(id)) return;
      const track = byId.get(id);
      if (!track) return;
      seen.add(id);
      scoped.push(track);
    });
    return scoped;
  }, [queue, tracks]);
  const queuePlaylist = queue ? playlists.find((p) => p.id === queue.playlistId) ?? null : null;
  /** Whether the snapshot still equals the playlist's current effective order. */
  const queueFollowsPlaylist = useCallback(
    (playlist: Playlist | null) => {
      if (!playlist || !queue || queue.playlistId !== playlist.id) return false;
      const validIds = new Set(tracks.map((track) => track.id));
      const currentIds = playlist.items
        .map((item) => item.trackId)
        .filter((id) => Boolean(id) && validIds.has(id));
      return (
        currentIds.length === queue.trackIds.length &&
        currentIds.every((id, index) => id === queue.trackIds[index])
      );
    },
    [queue, tracks],
  );
  const queueSourceLabel = useMemo(() => {
    if (!queue) return "全部歌曲";
    return queueFollowsPlaylist(queuePlaylist)
      ? `歌单「${queuePlaylist?.name ?? ""}」`
      : "当前队列";
  }, [queue, queuePlaylist, queueFollowsPlaylist]);
  const queueInvalidCount = useMemo(() => {
    if (!queue) return 0;
    const existing = new Set(tracks.map((t) => t.id));
    return queue.trackIds.filter((id) => !existing.has(id)).length;
  }, [queue, tracks]);
  const hasCurrentTrack = current.id !== "__empty__";
  const queueTracksRef = useRef(queueTracks);
  queueTracksRef.current = queueTracks;
  const playlistsRef = useRef(playlists);
  playlistsRef.current = playlists;

  const showToast = useCallback(
    (title: string, description?: string, actions?: ToastData["actions"], modeHint = false) => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      setToast({ id: Date.now(), title, description, actions, modeHint });
      toastTimerRef.current = window.setTimeout(() => setToast(null), modeHint ? 1300 : 3600);
    },
    [],
  );

  // Tell the user when reloaded playlists lost references that cannot survive a
  // refresh (local files, network URLs). The entries stay visible for removal.
  useEffect(() => {
    const invalid = playlistBootRef.current?.invalidItems ?? 0;
    if (invalid > 0) {
      showToast("部分歌单条目需重新添加", `${invalid} 个本地或网络曲目在刷新后失效。`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Persist only after an actual playlist edit (state reference changed vs the
  // boot store). Loading, playback and track metadata updates never rewrite the
  // stored payload, so an unknown newer version stays untouched.
  useEffect(() => {
    if (playlistStore === playlistBoot.store) return;
    const result = savePlaylistStore(
      playlistStore,
      tracksRefForError.current,
      isNativeApp,
      playlistRawRef.current,
    );
    if (result.raw !== null) playlistRawRef.current = result.raw;
    if (result.warning) {
      showToast(result.warning, "本次修改仅保留在当前页面，未覆盖已更新的歌单数据。");
    }
  }, [playlistStore, playlistBoot.store, showToast]);

  // Media that really disappeared (removed import, expired Baidu session) is
  // dropped from playlists and the queue snapshot. Restored-but-unresolved
  // entries keep their empty trackId placeholders for an explicit re-add.
  useEffect(() => {
    const valid = new Set(tracks.map((track) => track.id));
    commitPlaylistStore((prev) => {
      let changed = false;
      const nextPlaylists = prev.playlists.map((playlist) => {
        const items = playlist.items.filter(
          (item) => !item.trackId || valid.has(item.trackId),
        );
        if (items.length === playlist.items.length) return playlist;
        changed = true;
        return { ...playlist, items };
      });
      return changed ? { ...prev, playlists: nextPlaylists } : prev;
    });
    const snapshot = queueRef.current;
    if (snapshot) {
      const trackIds = snapshot.trackIds.filter((id) => valid.has(id));
      if (trackIds.length !== snapshot.trackIds.length) {
        applyQueue(trackIds.length === 0 ? null : { ...snapshot, trackIds });
      }
    }
  }, [tracks, commitPlaylistStore, applyQueue]);

  const returnToFullLibrary = useCallback(() => {
    applyQueue(null);
    showToast("已返回全部歌曲", "当前播放进度保持不变。");
  }, [applyQueue, showToast]);

  const resolvePlaylistItems = useCallback((playlist: Playlist, list: Track[]): Track[] => {
    const byId = new Map(list.map((t) => [t.id, t]));
    const seen = new Set<string>();
    const resolved: Track[] = [];
    playlist.items.forEach((item) => {
      if (!item.trackId || seen.has(item.trackId)) return;
      const track = byId.get(item.trackId);
      if (!track) return;
      seen.add(item.trackId);
      resolved.push(track);
    });
    return resolved;
  }, []);

  const browsingPlaylistTracks = useMemo(
    () => (browsingPlaylist ? resolvePlaylistItems(browsingPlaylist, tracks) : []),
    [browsingPlaylist, resolvePlaylistItems, tracks],
  );

  /* --------------------------- baidu connection ---------------------------- */

  /**
   * Unified session-break cleanup. Directory 401, media HEAD 401, explicit
   * disconnect, account rotation and a confirmed-not-connected state all go
   * through here: invalidate in-flight requests, stop login polling, drop the
   * old directory tree and every baidu track/favorite, and — only when the
   * current track is baidu — stop it and return to a built-in demo. Other
   * sources keep their tracks, favorites and progress.
   */
  const resetBaiduSession = useCallback((authMessage = "") => {
    baiduEpochRef.current += 1;
    baiduPollBusyRef.current = false;
    if (baiduPollTimerRef.current !== null) {
      window.clearInterval(baiduPollTimerRef.current);
      baiduPollTimerRef.current = null;
    }
    if (baiduLoginTimeoutRef.current !== null) {
      window.clearTimeout(baiduLoginTimeoutRef.current);
      baiduLoginTimeoutRef.current = null;
    }
    setBaiduConnecting(false);

    // Clear old directories, pagination and the auto-entry marker.
    setBaiduPathStack([]);
    setBaiduNodes({});
    autoEnteredSessionRef.current = null;

    // Compute stale ids from the render-synced ref; never set other state
    // inside a state updater or trigger playback side effects there.
    const baiduIds = tracksRefForError.current
      .filter((t) => t.kind === "baidu")
      .map((t) => t.id);
    if (baiduIds.length > 0) {
      setFavorites((prev) => {
        if (!baiduIds.some((id) => prev.has(id))) return prev;
        const next = new Set(prev);
        baiduIds.forEach((id) => next.delete(id));
        return next;
      });
      setTracks((prev) =>
        prev.some((t) => t.kind === "baidu") ? prev.filter((t) => t.kind !== "baidu") : prev,
      );
    }

    // Stop a currently playing baidu track and fall back to the built-in demo
    // (or the next non-baidu track). Switching current id detaches the media
    // element through the shared playback effect; other sources are untouched.
    const currentTrack = tracksRefForError.current.find((t) => t.id === currentIdRef.current);
    if (currentTrack?.kind === "baidu") {
      playIntentRef.current = false;
      // The replaced baidu run no longer has a valid track, so drop its
      // request limit, pending intent and playlist scope. The independent
      // sleep timer, stored schedules and playlists themselves stay intact.
      pendingPlayRef.current = null;
      setPlayLimit(null);
      applyQueue(null);
      const fallback =
        tracksRefForError.current.find((t) => t.kind === "demo") ??
        tracksRefForError.current.find((t) => t.kind !== "baidu") ??
        null;
      setCurrentId(fallback ? fallback.id : "");
    }

    const disconnected: BaiduStatus | null = baiduStatusRef.current
      ? { ...baiduStatusRef.current, connected: false, sessionId: undefined, roots: [] }
      : null;
    baiduStatusRef.current = disconnected;
    setBaiduStatus(disconnected);
    setBaiduAuthMessage(authMessage);
    setBaiduStatusError("");
  }, [applyQueue, setPlayLimit]);

  const applyBaiduStatus = useCallback((status: BaiduStatus) => {
    const prev = baiduStatusRef.current;
    // A fresh auth success rotates sessionId; old media URLs then 401, so the
    // previous session's dirs/tracks/favorites are discarded (other sources
    // stay intact).
    if (
      status.connected &&
      status.sessionId &&
      prev?.connected &&
      prev.sessionId &&
      prev.sessionId !== status.sessionId
    ) {
      resetBaiduSession("");
    }
    // The service explicitly reports disconnected after we were connected:
    // the old session is gone, so invalidate its data and playback.
    if (!status.connected && (prev?.connected || Boolean(prev?.sessionId))) {
      resetBaiduSession(status.error || "网盘连接已断开，请重新连接。");
    }
    baiduStatusRef.current = status;
    setBaiduStatus(status);
    setBaiduStatusState("ok");
    setBaiduStatusError("");
    if (status.connected) setBaiduAuthMessage("");
    return status;
  }, [resetBaiduSession]);

  const refreshBaiduStatus = useCallback(
    async (options?: { silent?: boolean }): Promise<BaiduStatus | null> => {
      if (isNativeApp || onNas) return null;
      if (!options?.silent) setBaiduStatusState("loading");
      const epoch = baiduEpochRef.current;
      try {
        const status = await baiduRequest<BaiduStatus>("/status");
        if (epoch !== baiduEpochRef.current) return null;
        applyBaiduStatus(status);
        return status;
      } catch (err) {
        if (epoch !== baiduEpochRef.current) return null;
        const message = baiduErrorMessage(err);
        const unavailable = err instanceof Error && (err as Error & { unavailable?: boolean }).unavailable === true;
        setBaiduStatusState(unavailable ? "error" : "ok");
        setBaiduStatusError(message);
        return null;
      }
    },
    [applyBaiduStatus],
  );

  // Only probe /status when the Baidu panel itself is open (add sheet on the
  // baidu tab). Closing/reopening or switching back re-runs the probe.
  const baiduPanelActive = sheet === "add" && addTab === "baidu";
  useEffect(() => {
    if (!baiduPanelActive) return;
    void refreshBaiduStatus();
  }, [baiduPanelActive, refreshBaiduStatus]);

  // The Baidu panel has no text inputs; a focus steal during the library
  // exit animation can otherwise pop the simulated keyboard back up.
  useEffect(() => {
    if (baiduPanelActive && keyboard.visible) keyboard.hide();
  }, [baiduPanelActive, keyboard]);

  // Leaving the netdisk page always returns the personal panel to its entry
  // list; the next 按需缓存 click probes the service again.
  useEffect(() => {
    if (baiduPanelActive) return;
    setBdpanOpen(false);
    setBdpanDirError("");
    setBdpanCacheError("");
    setBdpanFailedId(null);
  }, [baiduPanelActive]);

  // Closing the sheet, returning to the entries or leaving the B sub-panel
  // makes any pending cache response obsolete.
  useEffect(() => {
    if (sheet === "add" && addTab === "baidu" && bdpanOpen) return;
    bdpanCacheTokenRef.current += 1;
    setBdpanBusyId(null);
  }, [sheet, addTab, bdpanOpen]);

  // Poll while the login popup is open, and re-check when the original window
  // regains focus (user returns from the consent page). A busy flag prevents
  // overlapping polls; success / status.error / timeout / cancel / unmount all
  // stop the loop.
  useEffect(() => {
    if (!baiduConnecting) return;
    let disposed = false;

    const tick = async () => {
      if (baiduPollBusyRef.current) return;
      baiduPollBusyRef.current = true;
      try {
        const status = await refreshBaiduStatus({ silent: true });
        if (disposed) return;
        if (status?.connected) {
          setBaiduConnecting(false);
          return;
        }
        if (status?.error) {
          setBaiduConnecting(false);
          setBaiduAuthMessage(status.error);
        }
      } finally {
        baiduPollBusyRef.current = false;
      }
    };

    baiduPollTimerRef.current = window.setInterval(() => {
      void tick();
    }, 2000);
    const onFocus = () => {
      void tick();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);

    baiduLoginTimeoutRef.current = window.setTimeout(() => {
      if (disposed) return;
      setBaiduConnecting(false);
      setBaiduAuthMessage("等待百度授权超时，请重新连接。");
    }, BAIDU_LOGIN_TIMEOUT_MS);

    return () => {
      disposed = true;
      baiduPollBusyRef.current = false;
      if (baiduPollTimerRef.current !== null) {
        window.clearInterval(baiduPollTimerRef.current);
        baiduPollTimerRef.current = null;
      }
      if (baiduLoginTimeoutRef.current !== null) {
        window.clearTimeout(baiduLoginTimeoutRef.current);
        baiduLoginTimeoutRef.current = null;
      }
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [baiduConnecting, refreshBaiduStatus]);

  // Release the popup and invalidate work on unmount.
  useEffect(() => {
    return () => {
      baiduEpochRef.current += 1;
      if (baiduPollTimerRef.current !== null) window.clearInterval(baiduPollTimerRef.current);
      if (baiduLoginTimeoutRef.current !== null) window.clearTimeout(baiduLoginTimeoutRef.current);
      try {
        baiduLoginWindowRef.current?.close();
      } catch {
        /* popup may already be gone */
      }
    };
  }, []);

  const startBaiduLogin = useCallback(() => {
    setBaiduAuthMessage("");
    // New tab with noopener; the callback page guides the user back here.
    // With noopener window.open returns null, so cancel only stops polling.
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
    // Only a successful logout (the service answers 204) is reported as done;
    // a network failure is called out explicitly, but local state is still
    // cleared because the user asked to disconnect.
    let serverLogoutOk = false;
    try {
      await baiduRequest("/logout", { method: "POST" });
      serverLogoutOk = true;
    } catch (err) {
      showToast(
        "断开请求未送达",
        err instanceof Error && err.message
          ? `无法连接本机网盘服务：${err.message}。本地网盘内容已清除。`
          : "无法连接本机网盘服务，本地网盘内容已清除。",
      );
    }
    resetBaiduSession("");
    if (serverLogoutOk) {
      showToast("已断开百度网盘", "网盘中的曲目已从媒体库移除。");
    }
  }, [resetBaiduSession, showToast]);

  /* --------------------------- baidu folder browser ------------------------ */

  const loadBaiduDir = useCallback(
    async (dir: string, start = 0, append = false) => {
      const epoch = baiduEpochRef.current;
      const seq = ++baiduDirSeqRef.current;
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
        // A cleanup (epoch) or a newer navigation (seq) supersedes this page.
        if (epoch !== baiduEpochRef.current || seq !== baiduDirSeqRef.current) return;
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
              // Keep nextStart even when this page contains zero visible media:
              // the empty page must still be able to load the next page.
              nextStart: result.nextStart,
              loadingMore: false,
              loaded: true,
              error: "",
            },
          };
        });
      } catch (err) {
        if (epoch !== baiduEpochRef.current || seq !== baiduDirSeqRef.current) return;
        const status = err instanceof Error ? (err as Error & { status?: number }).status : undefined;
        if (status === 401) {
          // Unified session break: invalidate in-flight work, clear old dirs
          // and baidu tracks, and fall back from a playing baidu track.
          resetBaiduSession("网盘授权已过期，请重新连接。");
          return;
        }
        const message = baiduErrorMessage(err);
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
    [resetBaiduSession],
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
      if (prev.length > 1) return prev.slice(0, -1);
      // At the root of a multi-root account, back returns to the root list.
      if (prev.length === 1 && (baiduStatusRef.current?.roots.length ?? 0) > 1) return [];
      return prev;
    });
  }, []);

  const loadMoreBaidu = useCallback(() => {
    const dir = baiduPathStack[baiduPathStack.length - 1];
    const node = dir ? baiduNodes[dir] : undefined;
    if (!dir || !node || node.loadingMore || node.nextStart === null) return;
    void loadBaiduDir(dir, node.nextStart, true);
  }, [baiduPathStack, baiduNodes, loadBaiduDir]);

  // After a fresh connection: a single authorized root enters directly; with
  // multiple roots the user picks one. autoEnteredSessionRef (declared with
  // the other baidu refs) tracks the session so a re-auth (new id) re-runs
  // this exactly once; resetBaiduSession clears it.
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
  // Expand only when the old OAuth panel has something to show: configured,
  // already connected, or an OAuth error. Unconfigured / no-API / not-yet-
  // probed stays collapsed so the personal entries stay first.
  const showOAuthDirect =
    baiduConnected ||
    baiduConfigured ||
    Boolean(baiduStatus?.error) ||
    Boolean(baiduAuthMessage);
  const bdpanAtRoot = bdpanPath === BDPAN_ROOT;
  const bdpanBusyEntry = bdpanBusyId
    ? bdpanEntries.find((entry) => entry.id === bdpanBusyId) ?? null
    : null;
  const bdpanFailedEntry = bdpanFailedId
    ? bdpanEntries.find((entry) => entry.id === bdpanFailedId) ?? null
    : null;
  const bdpanLoginExpired = /失效|过期/.test(bdpanMessage);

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
      if (handoff.current?.id === current.id) {
        el.currentTime = handoff.current.position;
        handoff.current = null;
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
    el.muted = muted;
  }, [muted]);

  // Cleanup object URLs on unmount.
  useEffect(() => {
    const urls = objectUrlsRef.current;
    return () => {
      urls.forEach((u) => URL.revokeObjectURL(u));
      urls.clear();
    };
  }, []);

  const handlePlay = useCallback(async (): Promise<boolean> => {
    const el = audioRef.current;
    if (background || !el || !current) return false;
    // Remember which run this attempt belongs to, so a late rejection from a
    // replaced track/task cannot clear or report against the new one.
    const pendingAtStart = pendingPlayRef.current;
    const trackIdAtStart = currentIdRef.current;
    setLoadError(null);
    try {
      await el.play();
      return true;
    } catch (err) {
      // Already superseded by a new task or track: leave its state untouched.
      if (
        currentIdRef.current !== trackIdAtStart ||
        pendingPlayRef.current !== pendingAtStart
      ) {
        return false;
      }
      const name = err instanceof DOMException ? err.name : "";
      const pending =
        pendingAtStart && pendingAtStart.trackId === currentIdRef.current
          ? pendingAtStart
          : null;
      // A late rejection from a replaced track must not clear the new intent.
      if (pending) pendingPlayRef.current = null;
      if (name === "NotAllowedError") {
        showToast("浏览器拦截了自动播放", "请再次点击播放按钮开始播放。");
      } else if (name === "NotSupportedError") {
        setLoadError("当前浏览器不支持该媒体格式，可换一个文件或链接。");
        if (pending) showToast("定时播放未能开始", "当前浏览器不支持该媒体格式。");
      } else {
        setLoadError("媒体暂时无法播放，请重试或更换来源。");
        if (pending) showToast("定时播放未能开始", "媒体暂时无法播放，请检查来源。");
      }
      return false;
    }
  }, [current, showToast, background]);
  // Keep addTracks stable across track changes: handlePlay depends on the
  // current track, so callers hold the latest implementation through a ref.
  const handlePlayRef = useRef(handlePlay);
  handlePlayRef.current = handlePlay;

  const togglePlay = useCallback(() => {
    const el = audioRef.current;
    if (!el) return;
    if (el.paused) {
      void handlePlay();
    } else {
      // A manual pause cancels the current run's limit and pending intent.
      if (playLimitRef.current) {
        setPlayLimit(null);
        showToast("已暂停，并取消本次播放限时");
      }
      pendingPlayRef.current = null;
      playIntentRef.current = false;
      el.pause();
    }
  }, [handlePlay, setPlayLimit, showToast]);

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

  /* ------------------------------ scheduling ------------------------------ */

  const schedules = scheduleStore.schedules;
  const sleep = scheduleStore.sleep;
  const trackIds = useMemo(() => new Set(tracks.map((t) => t.id)), [tracks]);
  const playlistIds = useMemo(() => new Set(playlists.map((p) => p.id)), [playlists]);
  const playlistById = useMemo(() => new Map(playlists.map((p) => [p.id, p])), [playlists]);

  /** Why a task cannot run as saved, or null when its target is usable. */
  const scheduleTargetIssue = useCallback(
    (schedule: PlaySchedule): string | null => {
      const action = scheduleActionOf(schedule);
      if (action === "play-track") {
        if (schedule.target.kind !== "track" || !schedule.target.trackId) {
          return "目标曲目需重选";
        }
        if (!trackIds.has(schedule.target.trackId)) return "目标曲目需重选";
      } else if (action === "play-playlist") {
        if (schedule.target.kind !== "playlist" || !schedule.target.playlistId) {
          return "播放歌单需重选";
        }
        const playlist = playlistById.get(schedule.target.playlistId);
        if (!playlist) return "歌单已删除，需重选";
        if (resolvePlaylistItems(playlist, tracks).length === 0) return "歌单暂无有效曲目";
      }
      return null;
    },
    [trackIds, playlistById, resolvePlaylistItems, tracks],
  );

  // A playlist that vanished between sessions disables its tasks but keeps them
  // editable, rather than silently executing a different action.
  useEffect(() => {
    let changed = false;
    const next = scheduleStoreRef.current.schedules.map((schedule) => {
      if (scheduleActionOf(schedule) !== "play-playlist") return schedule;
      if (schedule.target.kind !== "playlist" || !schedule.target.playlistId) return schedule;
      if (playlistIds.has(schedule.target.playlistId) || !schedule.enabled) return schedule;
      changed = true;
      return { ...schedule, enabled: false, updatedAt: Date.now() };
    });
    if (changed) {
      commitScheduleStore((prev) => ({ ...prev, schedules: next }));
      showToast("定时任务已停用", "关联歌单不存在，请编辑后重新选择歌单。");
    }
  }, [playlistIds, commitScheduleStore, showToast]);

  const formatWhen = useCallback((ms: number) => {
    const d = new Date(ms);
    const today = new Date(now);
    const startToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
    const startTarget = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const dayDiff = Math.round((startTarget - startToday) / 86_400_000);
    const dayLabel =
      dayDiff === 0
        ? "今天"
        : dayDiff === 1
          ? "明天"
          : dayDiff === 2
            ? "后天"
            : `${d.getMonth() + 1}月${d.getDate()}日 ${WEEKDAY_LABELS[d.getDay()]}`;
    return `${dayLabel} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }, [now]);

  const defaultOnceDate = (hour: number, minute: number, from: number) => {
    const todayAt = new Date(from);
    todayAt.setHours(hour, minute, 0, 0);
    return localDateKey(todayAt.getTime() > from ? from : from + 86_400_000);
  };

  const startNewSchedule = useCallback(() => {
    const base = hasCurrentTrack ? current : tracks[0] ?? null;
    setDraft(
      makeDefaultDraft(
        Date.now(),
        base ? { id: base.id, title: base.title, artist: base.artist } : null,
      ),
    );
    setEditorId("new");
    setConfirmDeleteId(null);
  }, [current, hasCurrentTrack, tracks]);

  const openTimer = () => {
    setNow(Date.now());
    setConfirmDeleteId(null);
    if (scheduleStoreRef.current.schedules.length === 0) {
      const base = tracks[0] ?? null;
      setDraft(
        makeDefaultDraft(
          Date.now(),
          base ? { id: base.id, title: base.title, artist: base.artist } : null,
        ),
      );
      setEditorId("new");
    } else {
      setDraft(null);
      setEditorId(null);
    }
  };

  const beginEditSchedule = (schedule: PlaySchedule) => {
    setDraft(scheduleToDraft(schedule));
    setEditorId(schedule.id);
    setConfirmDeleteId(null);
  };

  const cancelEditor = () => {
    setDraft(null);
    setEditorId(null);
    setConfirmDeleteId(null);
  };

  const updateDraft = (patch: Partial<ScheduleDraft>) => {
    setDraft((prev) => (prev ? { ...prev, ...patch } : prev));
  };

  const updateDraftAction = (action: ScheduleAction) => {
    setDraft((prev) => {
      if (!prev) return prev;
      const next: ScheduleDraft = { ...prev, action };
      if (action === "play-track" && (!prev.trackId || !trackIds.has(prev.trackId))) {
        const fallback = hasCurrentTrack ? current : tracks[0];
        next.trackId = fallback?.id ?? "";
        next.trackTitle = fallback ? `${fallback.title} · ${fallback.artist}` : "";
      }
      if (
        action === "play-playlist" &&
        (!prev.playlistId || !playlistIds.has(prev.playlistId))
      ) {
        const fallback = playlists[0];
        next.playlistId = fallback?.id ?? "";
        next.playlistName = fallback?.name ?? "";
      }
      // Fields that do not apply stay in the draft but are ignored on save.
      return next;
    });
  };

  const draftOwner = editorId && editorId !== "new" ? schedules.find((s) => s.id === editorId) ?? null : null;
  const playlistHasValidItems = (id: string) => {
    const playlist = playlistById.get(id);
    return Boolean(playlist && resolvePlaylistItems(playlist, tracks).length > 0);
  };
  const draftErrors = useMemo(() => {
    if (!draft) return [];
    return validateDraft(draft, now, {
      trackExists: draft.action !== "play-track" || trackIds.has(draft.trackId),
      playlistExists: draft.action !== "play-playlist" || playlistIds.has(draft.playlistId),
      playlistHasTracks:
        draft.action !== "play-playlist" ||
        !playlistIds.has(draft.playlistId) ||
        playlistHasValidItems(draft.playlistId),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, now, trackIds, playlistIds, playlistById, tracks]);
  const draftNextRun = useMemo(() => {
    if (!draft) return null;
    const preview = draftToSchedule(draft, {
      id: "preview",
      createdAt: now,
      enabled: true,
      updatedAt: now,
    });
    return nextOccurrence(preview, now);
  }, [draft, now]);

  const saveDraft = () => {
    if (!draft) return;
    const saveAt = Date.now();
    const errors = validateDraft(draft, saveAt, {
      trackExists: draft.action !== "play-track" || trackIds.has(draft.trackId),
      playlistExists: draft.action !== "play-playlist" || playlistIds.has(draft.playlistId),
      playlistHasTracks:
        draft.action !== "play-playlist" ||
        !playlistIds.has(draft.playlistId) ||
        playlistHasValidItems(draft.playlistId),
    });
    if (errors.length > 0) {
      showToast("任务还不能保存", errors[0]);
      return;
    }
    const existing = editorId && editorId !== "new" ? schedules.find((s) => s.id === editorId) ?? null : null;
    const id = existing?.id ?? createScheduleId();
    const track = draft.action === "play-track" ? tracks.find((t) => t.id === draft.trackId) : null;
    const targetTitle = track ? `${track.title} · ${track.artist}` : draft.trackTitle;
    const playlist =
      draft.action === "play-playlist" ? playlistById.get(draft.playlistId) : undefined;
    // A one-shot that already fired/expired is disabled. Saving it with a new
    // future date/time re-enables it without needing a separate toggle.
    const revivedOnce =
      Boolean(existing && !existing.enabled && existing.repeat === "once") &&
      draft.repeat === "once" &&
      (() => {
        const at = draft.date ? dateAtLocal(draft.date, draft.hour, draft.minute) : null;
        return Boolean(at && at.getTime() > saveAt);
      })();
    const schedule = draftToSchedule(
      {
        ...draft,
        trackTitle: targetTitle,
        playlistName: playlist?.name ?? draft.playlistName,
      },
      {
        id,
        createdAt: existing?.createdAt ?? saveAt,
        enabled: existing ? existing.enabled || revivedOnce : true,
        updatedAt: saveAt,
      },
    );
    commitScheduleStore((prev) => {
      // A new time/action must not be blocked by an older same-day `fired`
      // record. Pure toggles never take this path, so they stay deduped.
      const fired = { ...prev.fired };
      delete fired[id];
      return {
        ...prev,
        fired,
        schedules: existing
          ? prev.schedules.map((s) => (s.id === id ? schedule : s))
          : [...prev.schedules, schedule],
      };
    });
    setDraft(null);
    setEditorId(null);
    setConfirmDeleteId(null);
    const nextRun = nextOccurrence(schedule, saveAt);
    showToast(
      existing ? "定时任务已更新" : "定时任务已保存",
      nextRun
        ? `${formatWhen(nextRun)} · ${SCHEDULE_ACTION_LABELS[scheduleActionOf(schedule)]}`
        : repeatLabel(schedule),
    );
  };

  const toggleSchedule = (id: string) => {
    const schedule = scheduleStoreRef.current.schedules.find((s) => s.id === id);
    if (!schedule) return;
    if (!schedule.enabled) {
      const issue = scheduleTargetIssue(schedule);
      if (issue) {
        showToast("无法启用定时任务", `${issue}，请编辑后重新选择。`);
        return;
      }
      if (nextOccurrence({ ...schedule, enabled: true }, Date.now()) === null) {
        showToast("无法启用单次任务", "该任务已过期，请修改为未来的时间后再启用。");
        return;
      }
    }
    commitScheduleStore((prev) => ({
      ...prev,
      schedules: prev.schedules.map((s) =>
        s.id === id ? { ...s, enabled: !s.enabled, updatedAt: Date.now() } : s,
      ),
    }));
  };

  const deleteSchedule = (id: string) => {
    commitScheduleStore((prev) => {
      const fired = { ...prev.fired };
      delete fired[id];
      return { ...prev, schedules: prev.schedules.filter((s) => s.id !== id), fired };
    });
    setConfirmDeleteId(null);
    if (editorId === id) {
      setEditorId(null);
      setDraft(null);
    }
    showToast("定时任务已删除");
  };

  const startSleep = (minutes: number) => {
    const deadline = Date.now() + minutes * 60_000;
    commitScheduleStore((prev) => ({ ...prev, sleep: { deadline, presetMinutes: minutes } }));
    setNow(Date.now());
    setSheet(null);
    showToast(`已设置 ${minutes} 分钟后关闭播放`);
  };

  const cancelSleep = () => {
    commitScheduleStore((prev) => ({ ...prev, sleep: null }));
    showToast("已取消定时关闭");
  };

  const cancelPlayLimit = () => {
    setPlayLimit(null);
    pendingPlayRef.current = null;
    showToast("已取消本次播放限时");
  };

  const consumePendingPlay = useCallback(() => {
    const pending = pendingPlayRef.current;
    if (!pending) return;
    // A stale confirmation for a replaced track must not start a new limit.
    if (pending.trackId !== currentIdRef.current) return;
    pendingPlayRef.current = null;
    if (pending.durationMinutes !== null) {
      setPlayLimit({
        deadline: Date.now() + pending.durationMinutes * 60_000,
        scheduleId: pending.scheduleId,
        minutes: pending.durationMinutes,
      });
    } else {
      setPlayLimit(null);
    }
    showToast("定时播放已开始", `${pending.title}${pending.note ? ` · ${pending.note}` : ""}`);
  }, [setPlayLimit, showToast]);

  /** Assigned after the queue navigation callbacks exist. */
  const queueNavRef = useRef<{ next: () => void; prev: () => void }>({
    next: () => {},
    prev: () => {},
  });

  const fireSchedule = useCallback(
    async (schedule: PlaySchedule, note?: string) => {
      const el = audioRef.current;
      const list = tracksRefForError.current;
      const action = scheduleActionOf(schedule);

      if (action === "pause") {
        pendingPlayRef.current = null;
        playIntentRef.current = false;
        el?.pause();
        setPlayLimit(null);
        showToast("定时任务已执行", `已暂停播放${note ? ` · ${note}` : ""}`);
        return true;
      }

      if (action === "prev" || action === "next") {
        if (queueTracksRef.current.length === 0) {
          showToast("定时任务未执行", "当前队列没有可切换的曲目。");
          return false;
        }
        if (action === "prev") queueNavRef.current.prev();
        else queueNavRef.current.next();
        showToast(
          "定时任务已执行",
          `${action === "prev" ? "已切到上一首" : "已切到下一首"}${note ? ` · ${note}` : ""}`,
        );
        return true;
      }

      if (!el) return false;

      const startFromBeginning = async (track: Track, extraNote = note): Promise<boolean> => {
        // A scheduled target always starts from the beginning, even if it is
        // already the current track. The shared media element is reused.
        setMode("listen");
        if (track.id === currentIdRef.current) {
          try {
            el.currentTime = 0;
          } catch {
            /* metadata not ready yet */
          }
          const runPending = {
            scheduleId: schedule.id,
            trackId: track.id,
            durationMinutes: schedule.durationMinutes,
            title: track.title,
            note: extraNote,
          };
          pendingPlayRef.current = runPending;
          const ok = await handlePlay();
          // Only settle this run's own pending; a newer task may have replaced it.
          if (pendingPlayRef.current === runPending) {
            if (ok) consumePendingPlay();
            else pendingPlayRef.current = null;
          }
          return ok;
        }
        pendingPlayRef.current = {
          scheduleId: schedule.id,
          trackId: track.id,
          durationMinutes: schedule.durationMinutes,
          title: track.title,
          note: extraNote,
        };
        playIntentRef.current = true;
        setCurrentId(track.id);
        return true;
      };

      if (action === "play-track") {
        const target = schedule.target.kind === "track" ? schedule.target : null;
        const track = target ? list.find((t) => t.id === target.trackId) : undefined;
        if (!target || !track || !track.src) {
          showToast(
            track ? "任务曲目无法播放" : "任务曲目需要重选",
            track
              ? "该曲目缺少可播放的媒体来源。"
              : `「${target?.trackTitle || "指定曲目"}」已不在队列，本次未播放。`,
          );
          return false;
        }
        // Direct track playback leaves any playlist scope.
        applyQueue(null);
        return startFromBeginning(track);
      }

      if (action === "play-playlist") {
        const target = schedule.target.kind === "playlist" ? schedule.target : null;
        const playlist = target
          ? playlistsRef.current.find((p) => p.id === target.playlistId)
          : undefined;
        if (!target || !playlist) {
          showToast(
            "任务歌单需要重选",
            `「${target?.playlistName || "歌单"}」已不存在，本次未播放。`,
          );
          return false;
        }
        const scoped = resolvePlaylistItems(playlist, list);
        if (scoped.length === 0) {
          showToast(
            "任务歌单无可播放曲目",
            `「${playlist.name}」没有有效成员，本次未播放。`,
          );
          return false;
        }
        // Snapshot the members that are valid at fire time; later edits to the
        // playlist cannot change this scheduled run's queue.
        applyQueue({ playlistId: playlist.id, trackIds: scoped.map((track) => track.id) });
        const skipped = playlist.items.length - scoped.length;
        const playlistNote =
          skipped > 0
            ? `${skipped} 个失效条目已跳过${note ? ` · ${note}` : ""}`
            : note;
        return startFromBeginning(scoped[0], playlistNote);
      }

      // Target: whatever is current at fire time (keeps the playlist scope).
      const currentTrack = list.find((t) => t.id === currentIdRef.current);
      if (!currentTrack || !currentTrack.src) {
        showToast("队列为空，无法定时播放", "请先向媒体库添加曲目。");
        return false;
      }
      if (!el.paused) {
        // Keep the current progress; only attach/replace the run limit.
        playIntentRef.current = false;
        pendingPlayRef.current = null;
        if (schedule.durationMinutes !== null) {
          setPlayLimit({
            deadline: Date.now() + schedule.durationMinutes * 60_000,
            scheduleId: schedule.id,
            minutes: schedule.durationMinutes,
          });
        } else {
          setPlayLimit(null);
        }
        showToast("定时播放已生效", `${currentTrack.title}${note ? ` · ${note}` : ""}`);
        return true;
      }
      const runPending = {
        scheduleId: schedule.id,
        trackId: currentTrack.id,
        durationMinutes: schedule.durationMinutes,
        title: currentTrack.title,
        note,
      };
      pendingPlayRef.current = runPending;
      const ok = await handlePlay();
      // Only settle this run's own pending; a newer task may have replaced it.
      if (pendingPlayRef.current === runPending) {
        if (ok) consumePendingPlay();
        else pendingPlayRef.current = null;
      }
      return ok;
    },
    [
      applyQueue,
      consumePendingPlay,
      handlePlay,
      resolvePlaylistItems,
      setPlayLimit,
      showToast,
    ],
  );

  const firePlayScheduleRef = useRef(fireSchedule);
  firePlayScheduleRef.current = fireSchedule;
  const clockActiveRef = useRef(false);
  clockActiveRef.current =
    schedules.length > 0 || Boolean(sleep) || Boolean(playLimit) || sheet === "timer";

  // One unified 1s tick + visibility/pageshow catch-up. Every occurrence is
  // consumed before it fires, so overlapping ticks cannot double-trigger.
  useEffect(() => {
    const tick = () => {
      const nowMs = Date.now();
      if (clockActiveRef.current) setNow(nowMs);
      const store = scheduleStoreRef.current;

      // Sleep close expires first: same-instant close wins over playback.
      let closedNow = false;
      if (store.sleep && nowMs >= store.sleep.deadline) {
        closedNow = true;
        pendingPlayRef.current = null;
        playIntentRef.current = false;
        audioRef.current?.pause();
        setPlayLimit(null);
        commitScheduleStore((prev) => (prev.sleep ? { ...prev, sleep: null } : prev));
        showToast("定时关闭已到，已暂停播放");
      }

      const limit = playLimitRef.current;
      if (limit && nowMs >= limit.deadline) {
        pendingPlayRef.current = null;
        playIntentRef.current = false;
        audioRef.current?.pause();
        setPlayLimit(null);
        if (!closedNow) showToast("本次播放限时已到，已暂停播放");
      }

      const { due, missed } = collectDue(store.schedules, store.fired, nowMs);

      if (missed.length > 0) {
        commitScheduleStore((prev) => {
          const fired = { ...prev.fired };
          const nextSchedules = prev.schedules.map((s) => {
            if (!missed.some((m) => m.schedule.id === s.id)) return s;
            fired[s.id] = missed.find((m) => m.schedule.id === s.id)!.key;
            return s.repeat === "once" ? { ...s, enabled: false, updatedAt: nowMs } : s;
          });
          return { ...prev, fired, schedules: nextSchedules };
        });
      }

      if (due.length === 0) return;

      // Consume first, then act.
      commitScheduleStore((prev) => {
        const fired = { ...prev.fired };
        const nextSchedules = prev.schedules.map((s) => {
          const hit = due.find((d) => d.schedule.id === s.id);
          if (!hit) return s;
          fired[s.id] = hit.key;
          return s.repeat === "once" ? { ...s, enabled: false, updatedAt: nowMs } : s;
        });
        return { ...prev, fired, schedules: nextSchedules };
      });

      if (background) return;
      if (closedNow) {
        showToast("定时关闭优先", "到点的定时任务本次已跳过。");
        return;
      }

      // At the same instant, a close/pause action wins; among the rest the most
      // recently edited task wins. The id keeps ties deterministic.
      const ordered = [...due].sort((a, b) => {
        const priority = (entry: (typeof due)[number]) =>
          scheduleActionOf(entry.schedule) === "pause" ? 0 : 1;
        return (
          priority(a) - priority(b) ||
          b.schedule.updatedAt - a.schedule.updatedAt ||
          a.schedule.id.localeCompare(b.schedule.id)
        );
      });
      const winner = ordered[0];
      const note =
        ordered.length > 1
          ? `多个任务同时到点，仅执行优先级最高的一个（另 ${ordered.length - 1} 个已跳过）`
          : undefined;
      void firePlayScheduleRef.current(winner.schedule, note);
    };

    tick();
    const intervalId = window.setInterval(tick, 1000);
    const onVisibility = () => {
      if (document.visibilityState === "visible") tick();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pageshow", tick);
    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pageshow", tick);
    };
  }, [commitScheduleStore, setPlayLimit, showToast, background]);

  /* ------------------------------ queue logic ------------------------------ */

  const playTrack = useCallback(
    (id: string, autoplay = true, manual = true) => {
      setMode("listen");
      if (manual) {
        // Manual selection cancels the old run limit and any pending intent.
        if (playLimitRef.current) setPlayLimit(null);
        pendingPlayRef.current = null;
        // Only leaving the *snapshot* ends the scope; playlist edits/deletes
        // must never rewrite the queue that is currently playing.
        const snapshot = queueRef.current;
        if (snapshot && !snapshot.trackIds.includes(id)) applyQueue(null);
      }
      if (id === currentIdRef.current) {
        // Re-selecting the same track must also (re)start playback.
        if (autoplay) void handlePlay();
        return;
      }
      playIntentRef.current = autoplay;
      setCurrentId(id);
    },
    [applyQueue, handlePlay, setPlayLimit],
  );

  const goNext = useCallback(
    (auto = false) => {
      const queue = queueTracksRef.current;
      if (queue.length === 0) return;
      const index = Math.max(0, queue.findIndex((t) => t.id === currentIdRef.current));
      if (auto && playMode === "normal" && index === queue.length - 1) {
        // Normal mode ends at the last track of the active scope; only the
        // current run's limit is cleared, never the independent sleep timer.
        setPlaying(false);
        if (playLimitRef.current) setPlayLimit(null);
        return;
      }
      if (auto && (playMode === "repeat-one" || queue.length === 1)) {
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
      if (playMode === "shuffle" && queue.length > 1) {
        // Pick a non-zero offset so the next track always differs from current.
        const offset = 1 + Math.floor(Math.random() * (queue.length - 1));
        nextIndex = (index + offset) % queue.length;
      } else {
        nextIndex = (index + 1) % queue.length;
      }
      // Automatic advance must not clear the scheduled run limit.
      playTrack(queue[nextIndex].id, true, !auto);
    },
    [playMode, playTrack, handlePlay, setPlayLimit],
  );

  const goPrev = useCallback(() => {
    const queue = queueTracksRef.current;
    if (queue.length === 0) return;
    const index = Math.max(0, queue.findIndex((t) => t.id === currentIdRef.current));
    const prevIndex = (index - 1 + queue.length) % queue.length;
    playTrack(queue[prevIndex].id, true, true);
  }, [playTrack]);

  queueNavRef.current = {
    next: () => goNext(false),
    prev: goPrev,
  };

  /** Library/direct selection leaves any playlist scope before playing. */
  const playFromLibrary = useCallback(
    (id: string) => {
      applyQueue(null);
      playTrack(id);
    },
    [applyQueue, playTrack],
  );

  const playPlaylistNow = useCallback(
    (playlistId: string, startTrackId?: string): boolean => {
      const playlist = playlistsRef.current.find((p) => p.id === playlistId);
      if (!playlist) {
        showToast("歌单不存在", "请返回歌单列表重新选择。");
        return false;
      }
      const scoped = resolvePlaylistItems(playlist, tracksRefForError.current);
      if (scoped.length === 0) {
        showToast("歌单没有可播放的曲目", `「${playlist.name}」的有效成员为空。`);
        return false;
      }
      // Take the ordered snapshot from the latest members before playing.
      applyQueue({ playlistId, trackIds: scoped.map((track) => track.id) });
      setMode("listen");
      const target =
        (startTrackId && scoped.find((track) => track.id === startTrackId)) || scoped[0];
      if (target.id === currentIdRef.current) {
        if (playLimitRef.current) setPlayLimit(null);
        pendingPlayRef.current = null;
        playIntentRef.current = false;
        const el = audioRef.current;
        if (el) {
          try {
            el.currentTime = 0;
          } catch {
            /* metadata not ready yet */
          }
        }
        void handlePlay();
      } else {
        playTrack(target.id);
      }
      const skipped = playlist.items.length - scoped.length;
      showToast(
        "正在播放歌单",
        `${playlist.name} · ${scoped.length} 首${skipped > 0 ? ` · 已跳过 ${skipped} 个失效条目` : ""}`,
      );
      return true;
    },
    [applyQueue, handlePlay, playTrack, resolvePlaylistItems, setPlayLimit, showToast],
  );

  /* ----------------------------- playlist CRUD ----------------------------- */

  const openPlaylistManager = useCallback(
    (forSchedule = false, startNew = false) => {
      keyboard.hide();
      setPlaylistPickForSchedule(forSchedule);
      setPlaylistEditor(
        startNew ? { id: null, name: "", items: [], confirmDelete: false } : null,
      );
      setSheet("playlists");
    },
    [keyboard],
  );

  const startNewPlaylist = () => {
    setPlaylistEditor({ id: null, name: "", items: [], confirmDelete: false });
  };

  const beginEditPlaylist = (playlist: Playlist) => {
    setPlaylistEditor({
      id: playlist.id,
      name: playlist.name,
      items: playlist.items.map((item) => ({ ...item })),
      confirmDelete: false,
    });
  };

  const updatePlaylistEditor = (patch: Partial<PlaylistEditorState>) => {
    setPlaylistEditor((prev) => (prev ? { ...prev, ...patch } : prev));
  };

  const togglePlaylistItem = (track: Track) => {
    setPlaylistEditor((prev) => {
      if (!prev) return prev;
      const exists = prev.items.some((item) => item.trackId === track.id);
      if (exists) {
        return { ...prev, items: prev.items.filter((item) => item.trackId !== track.id) };
      }
      // Re-adding a reloaded local track replaces its "reselect" placeholder.
      const items = prev.items.filter(
        (item) => item.trackId !== "" || item.title !== track.title,
      );
      return { ...prev, items: [...items, { trackId: track.id, title: track.title }] };
    });
  };

  const movePlaylistItem = (index: number, delta: -1 | 1) => {
    setPlaylistEditor((prev) => {
      if (!prev) return prev;
      const target = index + delta;
      if (target < 0 || target >= prev.items.length) return prev;
      const items = [...prev.items];
      const [moved] = items.splice(index, 1);
      items.splice(target, 0, moved);
      return { ...prev, items };
    });
  };

  const removePlaylistItem = (index: number) => {
    setPlaylistEditor((prev) =>
      prev ? { ...prev, items: prev.items.filter((_, i) => i !== index) } : prev,
    );
  };

  const savePlaylistEditor = () => {
    const editor = playlistEditor;
    if (!editor) return;
    const error = validatePlaylistName(
      editor.name,
      playlistStoreRef.current.playlists,
      editor.id ?? undefined,
    );
    if (error) {
      showToast(
        error === "已有同名歌单，请换一个名称" ? "已有同名歌单" : "请填写歌单名",
        error,
      );
      return;
    }
    const name = normalizePlaylistName(editor.name);
    const now = Date.now();
    const existing = playlistStoreRef.current.playlists.find((p) => p.id === editor.id);
    const id = existing?.id ?? createPlaylistId();
    const playlist: Playlist = {
      id,
      name: name.slice(0, 60),
      items: editor.items.map((item) => ({ ...item })),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    commitPlaylistStore((prev) => ({
      ...prev,
      playlists: existing
        ? prev.playlists.map((entry) => (entry.id === id ? playlist : entry))
        : [...prev.playlists, playlist],
    }));
    // Editing the definition never interrupts playback. The queue snapshot is
    // owned by playback state, so no active scope is cleared here.
    if (playlistPickForSchedule) {
      updateDraft({ playlistId: id, playlistName: playlist.name });
      setPlaylistPickForSchedule(false);
      setPlaylistEditor(null);
      keyboard.hide();
      setSheet("timer");
      showToast("已选择歌单", playlist.name);
      return;
    }
    setPlaylistEditor(null);
    showToast(existing ? "歌单已更新" : "歌单已创建", `${playlist.name} · ${playlist.items.length} 首`);
  };

  const selectPlaylistForSchedule = (playlist: Playlist) => {
    updateDraft({ playlistId: playlist.id, playlistName: playlist.name });
    setPlaylistPickForSchedule(false);
    setPlaylistEditor(null);
    keyboard.hide();
    setSheet("timer");
    showToast("已选择歌单", playlist.name);
  };

  /* ------------------- library “my playlists” browser ---------------------- */

  const openMyPlaylists = useCallback(() => {
    keyboard.hide();
    setPlaylistNameError("");
    setPlaylistRenameId(null);
    setPlaylistConfirmDeleteId(null);
    setSheet("my-playlists");
  }, [keyboard]);

  const createPlaylist = () => {
    const error = validatePlaylistName(newPlaylistName, playlistStoreRef.current.playlists);
    setPlaylistNameError(error);
    if (error) return;
    const name = normalizePlaylistName(newPlaylistName);
    const now = Date.now();
    commitPlaylistStore((prev) => ({
      ...prev,
      playlists: [
        ...prev.playlists,
        { id: createPlaylistId(), name, items: [], createdAt: now, updatedAt: now },
      ],
    }));
    setNewPlaylistName("");
    keyboard.hide();
    showToast("已创建歌单", name);
  };

  const beginRenamePlaylist = (playlist: Playlist) => {
    setPlaylistRenameId(playlist.id);
    setPlaylistRenameDraft(playlist.name);
    setPlaylistConfirmDeleteId(null);
    setPlaylistNameError("");
  };

  const cancelRenamePlaylist = () => {
    setPlaylistRenameId(null);
    setPlaylistRenameDraft("");
    setPlaylistNameError("");
    keyboard.hide();
  };

  const commitRenamePlaylist = () => {
    const id = playlistRenameId;
    if (!id) return;
    const error = validatePlaylistName(
      playlistRenameDraft,
      playlistStoreRef.current.playlists,
      id,
    );
    setPlaylistNameError(error);
    if (error) return;
    const name = normalizePlaylistName(playlistRenameDraft);
    const now = Date.now();
    commitPlaylistStore((prev) => ({
      ...prev,
      playlists: prev.playlists.map((playlist) =>
        playlist.id === id ? { ...playlist, name, updatedAt: now } : playlist,
      ),
    }));
    setPlaylistRenameId(null);
    setPlaylistRenameDraft("");
    keyboard.hide();
    showToast("已重命名歌单", name);
  };

  const openPlaylistDetail = (id: string) => {
    keyboard.hide();
    setBrowsingPlaylistId(id);
    setPlaylistPickIds([]);
    setPlaylistNameError("");
    setSheet("playlist");
  };

  const openPlaylistPicker = () => {
    keyboard.hide();
    setPlaylistPickIds([]);
    setSheet("playlist-add");
  };

  const backToPlaylists = () => {
    keyboard.hide();
    setPlaylistPickIds([]);
    setSheet("my-playlists");
  };

  const movePlaylistTrack = (trackId: string, direction: -1 | 1) => {
    if (!browsingPlaylistId) return;
    const now = Date.now();
    commitPlaylistStore((prev) => ({
      ...prev,
      playlists: prev.playlists.map((playlist) => {
        if (playlist.id !== browsingPlaylistId) return playlist;
        const index = playlist.items.findIndex((item) => item.trackId === trackId);
        const target = index + direction;
        if (index < 0 || target < 0 || target >= playlist.items.length) return playlist;
        const items = [...playlist.items];
        [items[index], items[target]] = [items[target], items[index]];
        return { ...playlist, items, updatedAt: now };
      }),
    }));
    keyboard.hide();
  };

  const removePlaylistTrack = (trackId: string) => {
    if (!browsingPlaylistId) return;
    const now = Date.now();
    commitPlaylistStore((prev) => ({
      ...prev,
      playlists: prev.playlists.map((playlist) =>
        playlist.id === browsingPlaylistId
          ? {
              ...playlist,
              items: playlist.items.filter((item) => item.trackId !== trackId),
              updatedAt: now,
            }
          : playlist,
      ),
    }));
    showToast("已从歌单移除", "歌曲仍在媒体库中。");
  };

  const togglePlaylistPick = (id: string) => {
    setPlaylistPickIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const addPickedToPlaylist = () => {
    const playlist = browsingPlaylist;
    if (!playlist) return;
    const existing = new Set(playlist.items.map((item) => item.trackId));
    const byId = new Map(tracks.map((track) => [track.id, track]));
    const additions = playlistPickIds
      .filter((id) => !existing.has(id))
      .map((id) => byId.get(id))
      .filter((track): track is Track => Boolean(track))
      .map((track) => ({ trackId: track.id, title: track.title }));
    if (additions.length === 0) {
      showToast("没有可添加的曲目", "所选曲目已在歌单中。");
      return;
    }
    const now = Date.now();
    commitPlaylistStore((prev) => ({
      ...prev,
      playlists: prev.playlists.map((entry) =>
        entry.id === playlist.id
          ? { ...entry, items: [...entry.items, ...additions], updatedAt: now }
          : entry,
      ),
    }));
    setPlaylistPickIds([]);
    setSheet("playlist");
    showToast("已添加到歌单", `${additions.length} 首`);
  };

  const deletePlaylistFromBrowser = (id: string) => {
    deletePlaylist(id);
    setPlaylistConfirmDeleteId(null);
    if (browsingPlaylistId === id) {
      setBrowsingPlaylistId(null);
      setSheet("my-playlists");
    }
  };

  const playlistAffectedCount = (plid: string | null) =>
    plid
      ? schedules.filter(
          (schedule) =>
            scheduleActionOf(schedule) === "play-playlist" &&
            schedule.target.kind === "playlist" &&
            schedule.target.playlistId === plid,
        ).length
      : 0;

  const deletePlaylist = (plid: string) => {
    const affected = schedules.filter(
      (schedule) =>
        scheduleActionOf(schedule) === "play-playlist" &&
        schedule.target.kind === "playlist" &&
        schedule.target.playlistId === plid,
    );
    const now = Date.now();
    commitPlaylistStore((prev) => ({
      ...prev,
      playlists: prev.playlists.filter((playlist) => playlist.id !== plid),
    }));
    if (affected.length > 0) {
      commitScheduleStore((prev) => ({
        ...prev,
        schedules: prev.schedules.map((schedule) =>
          schedule.target.kind === "playlist" && schedule.target.playlistId === plid
            ? { ...schedule, enabled: false, updatedAt: now }
            : schedule,
        ),
      }));
    }
    // Deleting only removes the definition. The playback queue snapshot and
    // current media keep running; the queue source becomes the current queue.
    if (browsingPlaylistId === plid) setBrowsingPlaylistId(null);
    setPlaylistConfirmDeleteId(null);
    setPlaylistRenameId((prev) => (prev === plid ? null : prev));
    setPlaylistPickIds([]);
    if (draft?.action === "play-playlist" && draft.playlistId === plid) {
      // Keep the draft; validation asks the user to reselect.
      updateDraft({ playlistId: "", playlistName: "" });
    }
    setPlaylistEditor(null);
    showToast(
      "歌单已删除",
      affected.length > 0
        ? `已停用 ${affected.length} 个关联定时任务，可编辑后重新选择歌单。`
        : undefined,
    );
  };

  const toggleFavorite = (id: string) => {
    setFavorites((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  /* ------------------------------ adding media ----------------------------- */

  const addTracks = useCallback(
    (incoming: Track[], options?: { autoplayFirst?: boolean; dedupe?: boolean }) => {
      if (incoming.length === 0) return;
      const dedupe = options?.dedupe === true;
      const existingIds = new Set(dedupe ? tracksRefForError.current.map((t) => t.id) : []);
      const fresh = dedupe ? incoming.filter((t) => !existingIds.has(t.id)) : incoming;
      if (fresh.length === 0) {
        if (options?.autoplayFirst !== false) {
          showToast("该曲目已在媒体库", incoming[0].title);
        }
        return;
      }
      setTracks((prev) => {
        if (!dedupe) return [...prev, ...fresh];
        const prevIds = new Set(prev.map((t) => t.id));
        const trulyFresh = fresh.filter((t) => !prevIds.has(t.id));
        return trulyFresh.length === 0 ? prev : [...prev, ...trulyFresh];
      });
      if (options?.autoplayFirst !== false) {
        setFilter("all");
        // User-added files start immediately and leave any playlist scope.
        setMode("listen");
        applyQueue(null);
        // A direct user play replaces the previous scheduled run/intent.
        if (playLimitRef.current) setPlayLimit(null);
        pendingPlayRef.current = null;
        const first = fresh[0];
        if (first.id === currentIdRef.current) {
          void handlePlayRef.current();
        } else {
          playIntentRef.current = true;
          setCurrentId(first.id);
        }
        showToast(`已添加 ${fresh.length} 首`, first.title);
      }
    },
    [applyQueue, showToast, setPlayLimit],
  );

  useEffect(() => {
    let active = true;
    let unsubscribe: (() => void) | undefined;
    void listImports().then(items => {
      for (const item of items) {
        if (!item.src.startsWith("blob:")) continue;
        if (active) objectUrlsRef.current.add(item.src);
        else URL.revokeObjectURL(item.src);
      }
      if (active) addTracks(items.map(shareTrack), { autoplayFirst: false, dedupe: true });
    }).catch(() => {
      if (active) showToast("无法读取已下载的作品", "请检查本机存储空间或权限。");
    }).finally(() => {
      if (!active) return;
      setRestored(true);
      unsubscribe = watchShares(item => setJobs(prev => [...prev, item]),
        () => showToast("读取系统分享失败，请重新分享。"));
    });
    return () => { active = false; unsubscribe?.(); };
  }, [addTracks, showToast]);

  const finishJob = useCallback((item: ShareJob) => {
    if (item.id) void ackShare(item.id).catch(() => showToast("未能清理分享记录"));
    setJobs(prev => prev.filter(entry => entry !== item));
    setPhase(null);
    setShareError("");
  }, [showToast]);

  useEffect(() => {
    if (!job || !restored) return;
    const task = new AbortController();
    const openImport = () => {
      keyboard.hide();
      setAddTab("link");
      setSheet("add");
    };
    openImport();
    setLinkError("");
    setShareError("");
    void importShare(job, next => {
      if (!task.signal.aborted) setPhase(next);
    }, task.signal, job.title).then(item => {
      const duplicate = tracksRefForError.current.some(t => t.id === item.key);
      if ((task.signal.aborted || duplicate) && item.src.startsWith("blob:")) URL.revokeObjectURL(item.src);
      if (task.signal.aborted) return;
      if (duplicate) {
        showToast("已在媒体库中", item.title);
      } else {
        const track = shareTrack(item);
        if (track.blobUrl) objectUrlsRef.current.add(track.blobUrl);
        addTracks([track], { dedupe: true });
        setLibraryQuery("");
      }
      if (!job.id) { setLinkUrl(""); setLinkTitle(""); }
      setSheet(current => current === "add" ? null : current);
      finishJob(job);
    }).catch(error => {
      if (task.signal.aborted) return;
      setPhase(null);
      setShareError(error instanceof Error && /[一-龥]/.test(error.message)
        ? error.message : "导入失败，请检查网络和本机存储后重试。");
      openImport();
    });
    return () => task.abort();
    // The keyboard hook creates a new wrapper on every native render.
  }, [job, retry, restored, addTracks, showToast, finishJob]);

  /** Select one real baidu entry: dedupe by session+fs_id and play via shared path. */
  const selectBaiduEntry = useCallback(
    (entry: BaiduEntry) => {
      const sessionId = baiduStatusRef.current?.sessionId ?? baiduStatus?.sessionId;
      if (!sessionId) {
        setBaiduAuthMessage("连接已失效，请重新连接百度网盘。");
        return;
      }
      const id = baiduTrackKey(sessionId, entry.id);
      if (!tracksRefForError.current.some((t) => t.id === id)) {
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
        setTracks((prev) => (prev.some((t) => t.id === id) ? prev : [...prev, track]));
        setFilter("all");
        setMode("listen");
      }
      setSheet(null);
      playTrack(id, true);
    },
    [baiduStatus?.sessionId, playTrack],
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

  /* ---------------------- B: personal on-demand cache ---------------------- */

  /**
   * Drop every track that belongs to a bdpan session (never old-OAuth baidu
   * tracks, never sync-folder copies). Used on disconnect / account rotation /
   * an expired bdpan session, so stale cached items cannot linger.
   */
  const removeBdpanTracks = useCallback(() => {
    const stale = tracksRefForError.current.filter((t) => Boolean(t.bdpanSessionId));
    bdpanSessionRef.current = null;
    setBdpanSessionId(undefined);
    bdpanSeqRef.current += 1;
    bdpanCacheTokenRef.current += 1;
    setBdpanBusyId(null);
    if (stale.length === 0) return;
    const ids = new Set(stale.map((t) => t.id));
    setFavorites((prev) => {
      if (![...ids].some((id) => prev.has(id))) return prev;
      const next = new Set(prev);
      ids.forEach((id) => next.delete(id));
      return next;
    });
    setTracks((prev) => (prev.some((t) => t.bdpanSessionId) ? prev.filter((t) => !t.bdpanSessionId) : prev));
    if (ids.has(currentIdRef.current)) {
      // Only the invalidated current run loses its scope, limit and pending
      // intent. The independent sleep timer, stored schedules, playlists and
      // every track from another source stay intact.
      pendingPlayRef.current = null;
      playIntentRef.current = false;
      if (playLimitRef.current) setPlayLimit(null);
      // Clearing the snapshot also drops the playlist scope; never reset the
      // active playlist directly, or the queue and playlist UI drift apart.
      applyQueue(null);
      const fallback =
        tracksRefForError.current.find((t) => t.kind === "demo") ??
        tracksRefForError.current.find((t) => !ids.has(t.id)) ??
        null;
      setCurrentId(fallback ? fallback.id : "");
    }
  }, [applyQueue, setPlayLimit]);

  const loadBdpanDir = useCallback(
    async (dir: string) => {
      const seq = ++bdpanSeqRef.current;
      bdpanCacheTokenRef.current += 1;
      setBdpanBusyId(null);
      setBdpanCacheError("");
      setBdpanFailedId(null);
      setBdpanPath(dir);
      // Never keep the previous directory's rows visible under the new path.
      setBdpanEntries([]);
      setBdpanDirLoading(true);
      setBdpanDirError("");
      try {
        const result = await bdpanRequest<BdpanListResult>(`/list?dir=${encodeURIComponent(dir)}`);
        if (seq !== bdpanSeqRef.current) return;
        if (result.error) throw new Error(result.error);
        setBdpanEntries(Array.isArray(result.items) ? result.items : []);
      } catch (err) {
        if (seq !== bdpanSeqRef.current) return;
        const status = err instanceof Error ? (err as Error & { status?: number }).status : undefined;
        const info = bdpanErrorMessage(err);
        if (status === 401) {
          removeBdpanTracks();
          setBdpanPhase("disconnected");
          setBdpanMessage("百度网盘登录已失效，请重新登录后再检测。");
          setBdpanEntries([]);
        } else {
          setBdpanDirError(info.message);
        }
      } finally {
        if (seq === bdpanSeqRef.current) setBdpanDirLoading(false);
      }
    },
    [removeBdpanTracks],
  );

  const probeBdpan = useCallback(async () => {
    bdpanCacheTokenRef.current += 1;
    setBdpanBusyId(null);
    setBdpanPhase("probing");
    setBdpanMessage("");
    setBdpanCacheError("");
    setBdpanFailedId(null);
    setBdpanDirError("");
    try {
      const status = await bdpanRequest<BdpanStatus>("/status");
      if (!status.available) {
        if (bdpanSessionRef.current) removeBdpanTracks();
        setBdpanEntries([]);
        setBdpanPhase("unavailable");
        setBdpanMessage(
          status.error || "未检测到百度网盘服务。",
        );
        return;
      }
      if (!status.connected || !status.sessionId) {
        if (bdpanSessionRef.current) removeBdpanTracks();
        setBdpanSessionId(undefined);
        setBdpanEntries([]);
        setBdpanPhase("disconnected");
        setBdpanMessage(status.error || "百度网盘尚未登录。");
        return;
      }
      const previous = bdpanSessionRef.current;
      if (previous && previous !== status.sessionId) removeBdpanTracks();
      bdpanSessionRef.current = status.sessionId;
      setBdpanSessionId(status.sessionId);
      setBdpanPhase("ready");
      setBdpanEntries([]);
      await loadBdpanDir(BDPAN_ROOT);
    } catch (err) {
      const info = bdpanErrorMessage(err);
      if (info.unavailable) {
        if (bdpanSessionRef.current) removeBdpanTracks();
        setBdpanEntries([]);
        setBdpanPhase("unavailable");
      } else {
        setBdpanPhase("error");
      }
      setBdpanMessage(info.message);
    }
  }, [loadBdpanDir, removeBdpanTracks]);

  const openBdpanPanel = useCallback(() => {
    keyboard.hide();
    setBdpanOpen(true);
    void probeBdpan();
  }, [keyboard, probeBdpan]);

  const cacheBdpanEntry = useCallback(
    async (entry: BdpanEntry) => {
      if (bdpanBusyId) return;
      const sessionId = bdpanSessionRef.current;
      if (!sessionId) {
        setBdpanPhase("disconnected");
        setBdpanMessage("登录已失效，请重新登录后再检测。");
        return;
      }
      const id = bdpanTrackKey(sessionId, entry.id);
      const existing = tracksRefForError.current.find((t) => t.id === id);

      // A queued item is reused only while the service still has its cache.
      // cached:false means the server copy was evicted or updated, so fall
      // through and POST again to refresh the media URL.
      if (existing && entry.cached !== false) {
        setSheet(null);
        playTrack(id, true);
        return;
      }

      const token = ++bdpanCacheTokenRef.current;
      setBdpanBusyId(entry.id);
      setBdpanCacheError("");
      setBdpanFailedId(null);
      try {
        const result = await bdpanRequest<{ url: string; error?: string }>("/cache", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId, id: entry.id }),
        });
        // Closing the panel, going back, navigating or switching account
        // invalidates this response before it can touch playback.
        if (token !== bdpanCacheTokenRef.current) return;
        const ui = bdpanUiRef.current;
        if (ui.sheet !== "add" || ui.addTab !== "baidu" || !ui.open) return;
        if (bdpanSessionRef.current !== sessionId) return;
        if (result.error) throw new Error(result.error);
        if (!result?.url) throw new Error("网盘返回的播放地址为空，请重试。");
        const track: Track = {
          id,
          title: entry.name.replace(/\.[^.]+$/, "") || entry.name,
          artist: "百度网盘",
          sourceLabel: "网盘缓存",
          kind: "local",
          src: result.url,
          duration: 0,
          peaks: makePeaks(hashStringSeed(entry.id)),
          video: entry.video,
          sizeLabel: entry.size ? formatSize(entry.size) : undefined,
          bdpanId: entry.id,
          bdpanSessionId: sessionId,
          bdpanPath: entry.path,
        };
        setTracks((prev) => {
          const idx = prev.findIndex((t) => t.id === id);
          if (idx < 0) return [...prev, track];
          const next = [...prev];
          next[idx] = {
            ...next[idx],
            src: result.url,
            video: entry.video,
            sizeLabel: entry.size ? formatSize(entry.size) : next[idx].sizeLabel,
            bdpanPath: entry.path,
          };
          return next;
        });
        setFilter("all");
        setMode("listen");
        setSheet(null);

        if (existing && currentIdRef.current === id) {
          // Same queue id: the media element still holds the stale URL, so
          // swap it directly and keep the current position.
          const el = audioRef.current;
          if (el) {
            const at = el.currentTime;
            const rate = el.playbackRate;
            const nextSrc = new URL(result.url, document.baseURI).href;
            playIntentRef.current = true;
            el.src = nextSrc;
            el.load();
            el.addEventListener(
              "loadedmetadata",
              () => {
                // A late event from a replaced track/URL must not write this
                // old position into whatever is playing now.
                if (currentIdRef.current !== id || (el.src !== nextSrc && el.currentSrc !== nextSrc)) return;
                try {
                  el.currentTime = at;
                  el.defaultPlaybackRate = rate;
                  el.playbackRate = rate;
                } catch {
                  /* seek after metadata is best-effort */
                }
              },
              { once: true },
            );
          }
        } else {
          playTrack(id, true);
        }
      } catch (err) {
        if (token !== bdpanCacheTokenRef.current) return;
        const status = err instanceof Error ? (err as Error & { status?: number }).status : undefined;
        const info = bdpanErrorMessage(err);
        if (status === 401) {
          removeBdpanTracks();
          setBdpanPhase("disconnected");
          setBdpanMessage("百度网盘登录已失效，请重新登录后再检测。");
        } else if (info.unavailable) {
          setBdpanCacheError("下载缓存失败：本机百度网盘服务不可用，请检查后重试。");
        } else {
          setBdpanCacheError(info.message);
        }
        setBdpanFailedId(entry.id);
      } finally {
        if (token === bdpanCacheTokenRef.current) setBdpanBusyId(null);
      }
    },
    [bdpanBusyId, playTrack, removeBdpanTracks],
  );

  /* ---------------------- C: imported sync folder ------------------------- */

  const handleSyncFiles = useCallback(
    async (picked: FileList | File[] | null) => {
      if (!picked || picked.length === 0) return;
      const byPath = new Map<string, File>();
      for (const file of Array.from(picked)) {
        if (!isSyncMediaFile(file.name, file.type)) continue;
        const path = (file.webkitRelativePath || file.name).replace(/\\/g, "/");
        if (!path) continue;
        removedSyncPathsRef.current.delete(path);
        byPath.set(path, file);
      }
      if (byPath.size === 0) {
        showToast("未识别到音视频文件", "请选择包含 MP3、M4A、WAV、MP4 等格式的文件夹。");
        return;
      }
      setSyncImportBusy(true);
      try {
        let savedCopies: Map<string, Blob> | null = null;
        try {
          savedCopies = await saveSyncFolderFiles(
            Array.from(byPath, ([path, file]) => ({ path, file })),
          );
        } catch {
          savedCopies = null;
        }
        const persisted = savedCopies !== null;
        setSyncStorageAvailable(persisted);

        const previousIds = new Set(tracksRefForError.current.map((t) => t.id));
        const replacement = new Map<string, Track>();
        const added: Track[] = [];
        byPath.forEach((file, path) => {
          const id = `sync:${path}`;
          const old = tracksRefForError.current.find((t) => t.id === id);
          // Re-selecting an unchanged folder must not touch current playback.
          if (old && old.syncSize === file.size && old.syncModified === file.lastModified) return;
          if (old?.blobUrl) {
            URL.revokeObjectURL(old.blobUrl);
            objectUrlsRef.current.delete(old.blobUrl);
          }
          const blobUrl = URL.createObjectURL(savedCopies?.get(path) ?? file);
          objectUrlsRef.current.add(blobUrl);
          const baseName = file.name.replace(/\.[^.]+$/, "");
          const track: Track = {
            id,
            title: baseName || "同步文件夹音频",
            artist: syncFolderArtist(path),
            sourceLabel: "同步文件夹",
            kind: "local",
            src: blobUrl,
            duration: old?.duration ?? 0,
            peaks: old?.peaks ?? makePeaks(hashStringSeed(path)),
            video: isSyncVideoFile(file.name, file.type),
            blobUrl,
            sizeLabel: formatSize(file.size),
            syncPath: path,
            syncModified: file.lastModified,
            syncSize: file.size,
          };
          replacement.set(id, track);
          if (!previousIds.has(id)) added.push(track);
        });

        setTracks((prev) => {
          const map = new Map(prev.map((t) => [t.id, t]));
          replacement.forEach((track, id) => map.set(id, track));
          return Array.from(map.values());
        });
        setFilter("all");

        if (added.length > 0) {
          setMode("listen");
          setSheet(null);
          applyQueue(null);
          playTrack(added[0].id, true);
          showToast(
            `已导入 ${added.length} 首`,
            persisted ? "副本已保存在本机，下次打开仍可用。" : "关闭页面后需重新导入。",
          );
        } else {
          // Same directory again: close the sheet first so the “已更新” toast
          // is visible, and keep the current track playing in place.
          setSheet(null);
          const currentReplaced = replacement.get(currentIdRef.current);
          if (currentReplaced) {
            const el = audioRef.current;
            if (el) {
              const wasPlaying = !el.paused;
              const at = el.currentTime;
              const rate = el.playbackRate;
              const replacedId = currentIdRef.current;
              const nextSrc = currentReplaced.src;
              playIntentRef.current = wasPlaying;
              el.src = nextSrc;
              el.load();
              el.addEventListener(
                "loadedmetadata",
                () => {
                  // Ignore a late event once another track or URL took over.
                  if (
                    currentIdRef.current !== replacedId ||
                    (el.src !== nextSrc && el.currentSrc !== nextSrc)
                  ) {
                    return;
                  }
                  try {
                    el.currentTime = at;
                    el.defaultPlaybackRate = rate;
                    el.playbackRate = rate;
                  } catch {
                    /* seek after metadata is best-effort */
                  }
                },
                { once: true },
              );
            }
          }
          showToast(
            `已更新 ${byPath.size} 首`,
            persisted ? "已按原目录更新，原文件未改动。" : "关闭页面后需重新导入。",
          );
        }
      } finally {
        setSyncImportBusy(false);
      }
    },
    [applyQueue, playTrack, showToast],
  );

  const openSyncFolderPicker = useCallback(() => {
    keyboard.hide();
    const input = syncInputRef.current;
    if (!input) {
      showToast("暂时无法打开文件夹选择", "请关闭面板后重新进入百度网盘。");
      return;
    }
    input.click();
  }, [keyboard, showToast]);

  // Restore persisted sync-folder copies once per mount. Restored tracks join
  // the queue without touching the current track or playback state.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const available = await isSyncFolderStorageAvailable();
      if (cancelled) return;
      setSyncStorageAvailable(available);
      if (!available) return;
      const records = await loadSyncFolderFiles();
      if (cancelled || records.length === 0) return;
      const known = new Set(tracksRefForError.current.map((t) => t.id));
      const restored: Track[] = [];
      for (const record of records as SyncFolderRecord[]) {
        if (!record?.path || !record.blob) continue;
        if (removedSyncPathsRef.current.has(record.path)) continue;
        const id = `sync:${record.path}`;
        if (known.has(id)) continue;
        const blobUrl = URL.createObjectURL(record.blob);
        objectUrlsRef.current.add(blobUrl);
        const name = record.name || record.path.split("/").pop() || "同步文件夹音频";
        restored.push({
          id,
          title: name.replace(/\.[^.]+$/, "") || "同步文件夹音频",
          artist: syncFolderArtist(record.path),
          sourceLabel: "同步文件夹",
          kind: "local",
          src: blobUrl,
          duration: 0,
          peaks: makePeaks(hashStringSeed(record.path)),
          video: record.video ?? isSyncVideoFile(name, record.type || ""),
          blobUrl,
          sizeLabel: record.size ? formatSize(record.size) : undefined,
          syncPath: record.path,
          syncModified: record.lastModified,
          syncSize: record.size,
        });
        known.add(id);
      }
      if (restored.length === 0) return;
      setTracks((prev) => {
        const existing = new Set(prev.map((t) => t.id));
        const missing = restored.filter((t) => !existing.has(t.id));
        return missing.length > 0 ? [...prev, ...missing] : prev;
      });
      showToast(`已恢复同步文件夹 ${restored.length} 首`, "来自本机保存的副本，未自动开始播放。");
    })();
    return () => {
      cancelled = true;
    };
  }, [showToast]);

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
    if (job) {
      if (shareError) setRetry(n => n + 1);
      return;
    }
    if (extractShareUrl(linkUrl)) {
      setJobs(prev => [...prev, { id: "", text: linkUrl, title: linkTitle }]);
      return;
    }
    const url = validateHttpUrl(linkUrl);
    if (isNativeApp && (!url || !url.startsWith("https:"))) {
      setLinkError("手机应用仅支持 HTTPS 音视频直链，请使用 https:// 地址。");
      return;
    }
    if (!url) {
      setLinkError("请粘贴含抖音或小红书链接的分享文案，或音视频直链。");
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
      artist: isNativeApp ? "HTTPS 链接" : "HTTP 链接",
      sourceLabel: isNativeApp ? "HTTPS 直链" : "HTTP 直链",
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
    // Reuse the library play path: leaves any playlist scope and clears the
    // pending intent plus play limit.
    playFromLibrary(sample.id);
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
    return window.isSecureContext && api && typeof api.requestDevice === "function" ? api : null;
  }, []);

  const getMediaDevices = useCallback(
    (): (MediaDevices & { selectAudioOutput?: SelectAudioOutputFn }) | undefined =>
      navigator.mediaDevices as MediaDevices & { selectAudioOutput?: SelectAudioOutputFn },
    [],
  );

  const canSwitchOutput = !nativeBluetooth &&
    typeof HTMLVideoElement !== "undefined" &&
    typeof (HTMLVideoElement.prototype as unknown as OutputSinkElement).setSinkId === "function";
  const outputPickerSupported =
    canSwitchOutput && typeof getMediaDevices()?.selectAudioOutput === "function";
  const canRefreshOutputs = canSwitchOutput && typeof getMediaDevices()?.enumerateDevices === "function";
  const bleSupported = !nativeBluetooth && Boolean(getBluetooth());

  const enumerateAudioOutputs = useCallback(async (): Promise<MediaDeviceInfo[]> => {
    const mediaDevices = getMediaDevices();
    if (!mediaDevices?.enumerateDevices) return [];
    const devices = await mediaDevices.enumerateDevices();
    const seen = new Set<string>();
    const outs: MediaDeviceInfo[] = [];
    for (const device of devices) {
      if (device.kind !== "audiooutput" || !device.deviceId) continue;
      // “系统默认输出”行只代表 default；communications 是独立输出条目，需保留
      if (device.deviceId === "default") continue;
      if (seen.has(device.deviceId)) continue;
      seen.add(device.deviceId);
      outs.push(device);
    }
    return outs;
  }, [getMediaDevices]);

  // 打开面板、手动刷新、devicechange 及页面重新可见时重新枚举。
  // 空列表也是有效结果，否则最后一台设备拔掉后无法感知。
  // 自动刷新只更新枚举状态，只有主动刷新才清除上一次操作留下的错误。
  const refreshOutputs = useCallback(
    async (clearOpHint = false) => {
      if (!canRefreshOutputs) return;
      if (clearOpHint) setOutputRefresh("refreshing");
      const seq = ++outputSeqRef.current;
      try {
        const outs = await enumerateAudioOutputs();
        if (seq !== outputSeqRef.current) return; // 并发枚举只采用最后一次
        setAudioOutputs(outs);
        setOutputEnvHint("");
        setOutputRefresh((state) => state === "refreshing" ? "done" : state);
        if (clearOpHint) setOutputHint("");
      } catch {
        if (seq !== outputSeqRef.current) return;
        setOutputRefresh("idle");
        setOutputEnvHint("暂时无法读取设备列表，请重试或在系统声音设置中选择输出。");
      }
    },
    [canRefreshOutputs, enumerateAudioOutputs],
  );

  useEffect(() => {
    if (outputRefresh !== "done") return;
    const timer = window.setTimeout(() => setOutputRefresh("idle"), 1800);
    return () => window.clearTimeout(timer);
  }, [outputRefresh]);

  // 选择器关闭后设备列表可能延迟更新，稍后补一次刷新
  const refreshOutputsDeferred = useCallback(() => {
    void refreshOutputs();
    window.setTimeout(() => {
      if (mountedRef.current) void refreshOutputs();
    }, 600);
  }, [refreshOutputs]);

  // 已选输出消失：复核一次后暂停并提示手动重选，不自动切回外放
  useEffect(() => {
    if (!canRefreshOutputs || !outputId) return;
    const present = audioOutputs.some((device) => device.deviceId === outputId);
    if (outputLost) {
      // 设备重新出现时恢复勾选；播放仍保持暂停，由用户决定是否继续
      if (present) setOutputLost(false);
      return;
    }
    if (present) return;
    // 选择器新增的设备可能尚未出现在枚举结果中，只有这种情况才留宽限期；
    // 列表里已有设备消失时快速复核。
    const graceUntil = outputSelectedAtRef.current;
    const delay = graceUntil > Date.now() ? Math.max(400, graceUntil - Date.now()) : 400;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const fresh = await enumerateAudioOutputs();
          if (!mountedRef.current || cancelled) return;
          if (fresh.some((device) => device.deviceId === outputId)) {
            setAudioOutputs(fresh);
            return;
          }
          audioRef.current?.pause();
          setOutputLost(true);
          showToast("音频输出已断开", "已暂停播放，请手动选择输出设备。");
          setAudioOutputs(fresh);
        } catch {
          /* 复核失败时保留原状态，避免误报掉线 */
        }
      })();
    }, delay);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [canRefreshOutputs, audioOutputs, outputId, outputLost, enumerateAudioOutputs, showToast]);

  useEffect(() => {
    if (!canRefreshOutputs) return;
    const mediaDevices = getMediaDevices();
    const handleDeviceChange = () => void refreshOutputs();
    const handleVisibility = () => {
      if (document.visibilityState === "visible") void refreshOutputs();
    };
    mediaDevices?.addEventListener?.("devicechange", handleDeviceChange);
    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("focus", handleDeviceChange);
    return () => {
      mediaDevices?.removeEventListener?.("devicechange", handleDeviceChange);
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("focus", handleDeviceChange);
    };
  }, [canRefreshOutputs, getMediaDevices, refreshOutputs]);

  const applyOutputSink = useCallback(
    async (id: string) => {
      const el = audioRef.current as OutputSinkElement | null;
      if (!canSwitchOutput || !el || typeof el.setSinkId !== "function") {
        setOutputHint("请在系统声音设置中选择播放设备。");
        return false;
      }
      await el.setSinkId(id);
      // 仅在 setSinkId 成功后更新勾选；失败时保留原勾选
      outputSelectedAtRef.current = 0;
      setOutputId(id);
      setOutputLost(false);
      setOutputHint("");
      return true;
    },
    [canSwitchOutput],
  );

  const chooseOutput = useCallback(
    async (id: string) => {
      if (outputBusyRef.current) return;
      outputBusyRef.current = true;
      setOutputBusy(true);
      try {
        const ok = await applyOutputSink(id);
        if (ok) showToast(id === "" ? "已使用系统默认输出" : "已切换音频输出");
      } catch {
        setOutputHint("切换失败，设备可能已断开。请重试或选择其他输出。");
        showToast("无法切换输出设备", "请确认设备仍在连接，或使用系统声音设置。");
      } finally {
        outputBusyRef.current = false;
        setOutputBusy(false);
      }
    },
    [applyOutputSink, showToast],
  );

  // 设备选择器必须由用户手势直接触发
  const pickOutputDevice = useCallback(async () => {
    if (outputBusyRef.current || !outputPickerSupported) return;
    const mediaDevices = getMediaDevices();
    outputBusyRef.current = true;
    setOutputBusy(true);
    try {
      const device = await mediaDevices?.selectAudioOutput?.();
      if (!device?.deviceId) throw new Error("empty-output-device");
      // 只把 default 映射到系统默认行，communications 等虚拟条目按实际 id 使用。
      const pickedId = device.deviceId === "default" ? "" : device.deviceId;
      const known = pickedId === "" || audioOutputs.some((d) => d.deviceId === pickedId);
      const ok = await applyOutputSink(pickedId);
      if (ok) {
        showToast("已切换音频输出", device.label ? device.label.slice(0, 40) : undefined);
        if (!canRefreshOutputs) {
          // 只有选择器时，保留用户刚选中的设备供列表显示。
          setAudioOutputs(pickedId ? [device] : []);
        } else if (known) {
          void refreshOutputs();
        } else {
          // 新设备可能延迟出现在枚举结果中，稍后再确认一次。
          outputSelectedAtRef.current = Date.now() + 2500;
          refreshOutputsDeferred();
        }
      }
    } catch (err) {
      const name = err instanceof DOMException ? err.name : "";
      if (name === "NotAllowedError") {
        setOutputHint("未授权选择输出设备，请在系统声音设置中选择。");
      } else if (name === "AbortError") {
        setOutputHint("");
      } else {
        setOutputHint("选择输出设备失败，请确认设备已配对并连接后重试。");
      }
    } finally {
      outputBusyRef.current = false;
      setOutputBusy(false);
    }
  }, [applyOutputSink, audioOutputs, canRefreshOutputs, getMediaDevices, outputPickerSupported, refreshOutputs, refreshOutputsDeferred, showToast]);

  /* --------------------------- nearby BLE devices -------------------------- */

  const setBlePhase = useCallback((next: BleStatus) => {
    bleStatusRef.current = next;
    if (mountedRef.current) setBleStatus(next);
  }, []);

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

  // 发现与重试共用入口。requestDevice 必须在点击手势内直接调用。
  const connectBleDevice = useCallback(
    async (presetDevice?: BluetoothDeviceLike | null) => {
      if (bleStatusRef.current === "choosing" || bleStatusRef.current === "connecting") return;
      const bluetooth = getBluetooth();
      if (!bleSupported || !bluetooth) {
        setBlePhase("error");
        setBleMessage("请在系统蓝牙设置中连接设备。");
        return;
      }

      const isRetry = Boolean(presetDevice);
      const run = ++bleRunRef.current;
      const isStale = () => !mountedRef.current || run !== bleRunRef.current;
      setBlePhase(isRetry ? "connecting" : "choosing");
      setBleMessage("");

      let device = presetDevice ?? null;
      let stage: "select" | "connect" = device ? "connect" : "select";
      try {
        if (!device) {
          device = await bluetooth.requestDevice({ acceptAllDevices: true });
          stage = "connect";
          if (isStale()) {
            try {
              device.gatt?.disconnect();
            } catch {
              /* 迟到的选择无需保留 */
            }
            return;
          }
          clearBleListener();
          try {
            bleDeviceRef.current?.gatt?.disconnect();
          } catch {
            /* 旧连接清理失败不阻塞新选择 */
          }
          bleDeviceRef.current = device;
          setBleDeviceName(device.name?.trim() || "未命名蓝牙设备");
          setBlePhase("connecting");
        }

        if (!device.gatt) throw new Error("gatt-unavailable");

        clearBleListener();
        const handleDisconnect = () => {
          if (!mountedRef.current || bleDeviceRef.current !== device) return;
          bleRunRef.current += 1;
          setBlePhase("disconnected");
          setBleMessage("蓝牙设备已断开，可重试连接。");
        };
        bleListenerRef.current = handleDisconnect;
        device.addEventListener?.("gattserverdisconnected", handleDisconnect);

        await device.gatt.connect();
        if (isStale()) {
          try {
            device.gatt?.disconnect();
          } catch {
            /* 迟到的连接需要释放 */
          }
          return;
        }
        setBlePhase("connected");
        setBleMessage("");
      } catch (err) {
        if (isStale()) return;
        const name = err instanceof DOMException ? err.name : "";
        const previous = bleDeviceRef.current;
        if (stage === "select" && name === "NotFoundError") {
          // 只有选择器取消才算取消；连接阶段的 NotFoundError 属于连接失败。
          setBlePhase(previous?.gatt?.connected ? "connected" : previous ? "disconnected" : "idle");
          setBleMessage("已取消选择附近设备。");
        } else if (name === "SecurityError") {
          setBlePhase("error");
          setBleMessage("站点蓝牙权限被限制。请在浏览器站点设置中允许蓝牙访问后重试。");
        } else if (name === "NotAllowedError") {
          setBlePhase("error");
          setBleMessage("蓝牙权限被拒绝，请在浏览器站点设置中允许后重试。");
        } else {
          setBlePhase("error");
          setBleMessage(
            isRetry
              ? "重连失败，请靠近设备后再试。"
              : "连接失败，请确认设备已开机、在附近且可连接，然后重试。",
          );
        }
      }
    },
    [bleSupported, clearBleListener, getBluetooth, setBlePhase],
  );

  const retryBleConnection = useCallback(() => {
    void connectBleDevice(bleDeviceRef.current);
  }, [connectBleDevice]);

  const disconnectBleDevice = useCallback(() => {
    bleRunRef.current += 1;
    clearBleListener();
    try {
      bleDeviceRef.current?.gatt?.disconnect();
    } catch {
      /* 断开失败时以状态提示为准 */
    }
    setBlePhase("disconnected");
    setBleMessage("");
  }, [clearBleListener, setBlePhase]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      bleRunRef.current += 1;
      outputSeqRef.current += 1;
      clearBleListener();
      try {
        bleDeviceRef.current?.gatt?.disconnect();
      } catch {
        /* 卸载清理失败可忽略 */
      }
    };
  }, [clearBleListener]);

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
    const onPlaying = () => {
      // Actual playback started: only now may a scheduled limit begin.
      consumePendingPlay();
    };
    const onPause = () => setPlaying(false);
    const onEnded = () => goNext(true);
    const onError = () => {
      if (!el.getAttribute("src")) return;
      setPlaying(false);
      // A failed load must not let a stale intent start the next track, and
      // only a pending task for the failed track may be discarded.
      playIntentRef.current = false;
      const pending = pendingPlayRef.current;
      if (pending && pending.trackId === currentIdRef.current) {
        pendingPlayRef.current = null;
        showToast("定时播放未能开始", "目标曲目无法播放，请检查媒体来源。");
      }
      const failedId = currentIdRef.current;
      const failedTrack = tracksRefForError.current.find((t) => t.id === failedId);
      if (failedTrack?.kind === "baidu" && failedTrack.baiduSessionId) {
        // Probe the media URL to distinguish an expired session (401) from a
        // file-level permission problem (403) or a plain unsupported format.
        // The media element hides status codes. Capture the session epoch and
        // the exact failing track so a late HEAD reply after reconnect /
        // disconnect / switching tracks is ignored.
        const epoch = baiduEpochRef.current;
        const failedSrc = failedTrack.src;
        fetch(failedSrc, { method: "HEAD" })
          .then((res) => {
            if (epoch !== baiduEpochRef.current) return;
            if (currentIdRef.current !== failedId) return;
            const elNow = audioRef.current;
            let sameTrack = false;
            try {
              sameTrack = Boolean(elNow && elNow.src && new URL(failedSrc, window.location.href).href === elNow.src);
            } catch {
              sameTrack = false;
            }
            if (!sameTrack) return;
            if (res.status === 401) {
              // Session itself expired: invalidate tracks/dirs and fall back.
              resetBaiduSession("授权已过期，请重新连接百度网盘。");
              showToast("百度网盘授权已过期", "请重新连接后再播放。");
            } else if (res.status === 403) {
              // This single file is forbidden/removed upstream; the connection
              // and the rest of the queue remain valid.
              setLoadError("该网盘文件无播放权限或已被移除，请更换其他文件。");
            } else {
              setLoadError("网盘媒体暂时无法播放，可重试或重新连接。");
            }
          })
          .catch(() => {
            if (epoch !== baiduEpochRef.current) return;
            if (currentIdRef.current !== failedId) return;
            setLoadError("网盘媒体加载失败：本机网盘服务不可用或网络异常，请检查 127.0.0.1:8787 后重试。");
          });
        return;
      }
      setLoadError("媒体加载失败：格式可能不受支持，或来源无法访问。");
    };
    el.addEventListener("timeupdate", onTime);
    el.addEventListener("loadedmetadata", onMeta);
    el.addEventListener("durationchange", onMeta);
    el.addEventListener("play", onPlay);
    el.addEventListener("playing", onPlaying);
    el.addEventListener("pause", onPause);
    el.addEventListener("ended", onEnded);
    el.addEventListener("error", onError);
    return () => {
      el.removeEventListener("timeupdate", onTime);
      el.removeEventListener("loadedmetadata", onMeta);
      el.removeEventListener("durationchange", onMeta);
      el.removeEventListener("play", onPlay);
      el.removeEventListener("playing", onPlaying);
      el.removeEventListener("pause", onPause);
      el.removeEventListener("ended", onEnded);
      el.removeEventListener("error", onError);
    };
  }, [goNext, resetBaiduSession, consumePendingPlay, showToast]);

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

  const removeTrack = async (id: string) => {
    const track = tracksRefForError.current.find((t) => t.id === id);
    if (track && track.kind in shareLabels) {
      try { await removeImport(id); }
      catch { showToast("移除下载失败，请重试。"); return; }
    }
    // Read the latest queue/current track after the await: the user may have
    // switched tracks while the download was being removed.
    const latest = tracksRefForError.current;
    const idx = latest.findIndex((t) => t.id === id);
    const removed = idx >= 0 ? latest[idx] : undefined;
    const next = idx >= 0 ? latest.filter((t) => t.id !== id) : latest;
    const wasCurrent = currentIdRef.current === id;
    // Prefer the snapshot's next valid member before pruning the snapshot.
    const queueNeighbor = wasCurrent
      ? nextQueueIdAfterRemoval(new Set([id]), queueRef.current, latest, id)
      : null;

    // Side-effect-free update; removal side effects run outside the updater.
    setTracks((prev) => (prev.some((t) => t.id === id) ? prev.filter((t) => t.id !== id) : prev));
    setFavorites((fav) => {
      if (!fav.has(id)) return fav;
      const n = new Set(fav);
      n.delete(id);
      return n;
    });
    if (removed?.blobUrl) {
      objectUrlsRef.current.delete(removed.blobUrl);
      URL.revokeObjectURL(removed.blobUrl);
    }
    // Removing a sync-folder track also drops its persisted copy, so it does
    // not reappear after a refresh. The source file on disk is untouched.
    if (removed?.syncPath) {
      removedSyncPathsRef.current.add(removed.syncPath);
      void deleteSyncFolderFile(removed.syncPath);
    }

    // Drop only real references to this track. Empty "re-add" placeholders and
    // ids that simply were not restored stay untouched.
    commitPlaylistStore((prev) => {
      let changed = false;
      const playlists = prev.playlists.map((playlist) => {
        if (!playlist.items.some((item) => item.trackId === id)) return playlist;
        changed = true;
        return {
          ...playlist,
          items: playlist.items.filter((item) => item.trackId !== id),
          updatedAt: Date.now(),
        };
      });
      return changed ? { ...prev, playlists } : prev;
    });
    const snapshot = queueRef.current;
    if (snapshot) {
      const trackIds = snapshot.trackIds.filter((trackId) => trackId !== id);
      applyQueue(trackIds.length === 0 ? null : { ...snapshot, trackIds });
    }

    if (wasCurrent) {
      // The tracked run dies with its track; an independent sleep timer does not.
      pendingPlayRef.current = null;
      playIntentRef.current = false;
      if (playLimitRef.current) setPlayLimit(null);
      // Keep the remaining playlist queue: fall back to its next valid member,
      // then to the rest of the library, and stop only when nothing remains.
      const fallbackId =
        queueNeighbor ??
        (next.length > 0 ? next[Math.min(Math.max(idx, 0), next.length - 1)].id : "");
      if (fallbackId) {
        setCurrentId(fallbackId);
      } else {
        // Queue emptied: stop the shared element and clear stale state.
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
    if (name === "output") void refreshOutputs();
    if (name === "timer") openTimer();
    setSheet(name);
  };

  const isVideoMode = mode === "video" && current?.video;
  // 输出列表按可见行数（系统默认 + 设备）定高，超过 3 行滚动
  const outputVisibleRows = Math.min(1 + audioOutputs.length, 3);
  const outputListHeight = outputVisibleRows * 44 + (outputVisibleRows - 1) * 3 + 12;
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

  const upcomingPlay = useMemo(() => {
    let best: { schedule: PlaySchedule; at: number } | null = null;
    for (const schedule of schedules) {
      // The home badge advertises the nearest task that can actually run.
      if (scheduleTargetIssue(schedule)) continue;
      const at = nextOccurrence(schedule, now);
      if (at !== null && (!best || at < best.at)) best = { schedule, at };
    }
    return best;
  }, [schedules, now, scheduleTargetIssue]);

  // The home badge shows the action that takes effect soonest; a close/limit
  // wins a tie with a play plan.
  const timerBadge = useMemo(() => {
    const candidates: { at: number; priority: number; text: string; label: string }[] = [];
    if (upcomingPlay) {
      const d = new Date(upcomingPlay.at);
      candidates.push({
        at: upcomingPlay.at,
        priority: 1,
        text: `${pad2(d.getHours())}:${pad2(d.getMinutes())}`,
        label: SCHEDULE_ACTION_LABELS[scheduleActionOf(upcomingPlay.schedule)],
      });
    }
    if (sleep) {
      candidates.push({
        at: sleep.deadline,
        priority: 0,
        text: formatTime(Math.max(0, Math.ceil((sleep.deadline - now) / 1000))),
        label: "定时关闭",
      });
    }
    if (playLimit) {
      candidates.push({
        at: playLimit.deadline,
        priority: 0,
        text: formatTime(Math.max(0, Math.ceil((playLimit.deadline - now) / 1000))),
        label: "播放限时",
      });
    }
    candidates.sort((a, b) => a.at - b.at || a.priority - b.priority);
    return candidates[0] ?? null;
  }, [upcomingPlay, sleep, playLimit, now]);

  const sleepRemaining = sleep ? Math.max(0, Math.ceil((sleep.deadline - now) / 1000)) : 0;
  const limitRemaining = playLimit ? Math.max(0, Math.ceil((playLimit.deadline - now) / 1000)) : 0;

  const orderedSchedules = useMemo(
    () =>
      [...schedules].sort(
        (a, b) =>
          Number(b.enabled) - Number(a.enabled) ||
          a.hour - b.hour ||
          a.minute - b.minute ||
          a.id.localeCompare(b.id),
      ),
    [schedules],
  );
  const enabledScheduleCount = schedules.filter((s) => s.enabled).length;
  const todayKey = localDateKey(now);
  const dateOptions = useMemo(() => buildDateOptions(Date.now(), 60), [todayKey]);
  const draftTrackMissing =
    draft?.action === "play-track" && draft.trackId !== "" && !trackIds.has(draft.trackId);
  const draftPlaylistMissing =
    draft?.action === "play-playlist" &&
    draft.playlistId !== "" &&
    !playlistIds.has(draft.playlistId);

  const availableH =
    device.geometry.screen.height - (device.platform === "android" ? device.geometry.safeArea.bottom : 0);
  const scale = Math.min(device.geometry.screen.width / 393, availableH / 852);
  const [bgOk, setBgOk] = useState(true);

  return (
    <>
    {fnos?.render({
      current, tracks, queue: queueTracks, playlists, playing, time, rate, playMode,
      favorites, favorite: toggleFavorite,
      openLibrary: () => openSheet("library"), openPlaylists: openMyPlaylists, add: () => openSheet("add"),
      playInQueue: (id) => playTrack(id),
      pause: () => {
        audioRef.current?.pause();
        playIntentRef.current = false;
        pendingPlayRef.current = null;
        setPlayLimit(null);
        setSheet(null);
      },
      play: (id, position, speed, ids, remoteMode) => {
        if (speed) setRate(speed);
        if (position !== undefined) {
          if (id === currentId) seekTo(position);
          else handoff.current = {id, position};
        }
        if (ids?.includes(id)) {
          if (remoteMode) setPlayMode(remoteMode);
          applyQueue({ playlistId: "nas-queue", trackIds: ids });
          playTrack(id);
        } else playFromLibrary(id);
      },
    })}
    <div className="ty-root" hidden={background} style={{ "--ty-scale": scale } as CSSProperties}>
      <div className="ty-stage">
        {bgOk ? (
          <img className="ty-bg" src={art("bg.png")} alt="" draggable={false} onError={() => setBgOk(false)} />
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
          {current.kind === "local" || current.kind in shareLabels ? (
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
              {timerBadge ? <span className="ty-secondary-badge">{timerBadge.text}</span> : null}
            </span>
            <span className="ty-secondary-label">{timerBadge ? timerBadge.label : "定时"}</span>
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
            <span className="ty-secondary-label">输出与蓝牙</span>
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

        {/* Sync-folder picker: mounted only on the netdisk page so the local
            file input stays the single match everywhere else. */}
        {sheet === "add" && addTab === "baidu" ? (
          <input
            ref={syncInputRef}
            type="file"
            multiple
            hidden
            aria-label="选择同步目录"
            data-testid="sync-folder-input"
            {...(syncDirSupported ? { webkitdirectory: "" } : {})}
            onChange={(e) => {
              const files = e.target.files ? Array.from(e.target.files) : [];
              e.target.value = "";
              void handleSyncFiles(files);
            }}
          />
        ) : null}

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
      <BottomSheet open={sheet === "library"} onOpenChange={(o) => setSheet(o ? "library" : null)} title="媒体库" description={onNas ? "NAS 曲库、内置作品、本地文件与分享链接" : isNativeApp ? "内置演示、本地文件、HTTPS 直链与分享作品" : "内置演示、本地文件、百度网盘、分享作品与 HTTP 直链"}>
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
          onClick={openMyPlaylists}
        >
          <span className="ty-playlist-entry-icon">
            <PlaylistIcon size={21} weight="bold" />
          </span>
          <span className="ty-playlist-entry-text">
            <strong>我的歌单</strong>
            <small>
              {playlists.length > 0
                ? `${playlists.length} 个歌单 · ${playlists.reduce((sum, p) => sum + p.items.length, 0)} 首`
                : "创建歌单，按自己的顺序播放"}
            </small>
          </span>
          <CaretRight size={17} weight="bold" />
        </button>

        {fnos && <button type="button" className="ty-playlist-entry" onClick={() => {
          void fnos.refresh().then(() => showToast("NAS 曲库已刷新")).catch(() => showToast("无法刷新 NAS 曲库"));
        }}>
          <span className="ty-playlist-entry-icon"><HardDrive size={21}/></span>
          <span className="ty-playlist-entry-text"><strong>NAS 曲库 · {tracks.filter(t => t.kind === "nas").length} 首</strong>
            <small>应用共享 / tingyu / Music · 点击刷新</small></span><ArrowCounterClockwise size={18}/>
        </button>}
        <div className="ty-source-grid">
          <button type="button" className="ty-source-card" onClick={() => { setAddTab("local"); setSheet("add"); }}>
            <span className="ty-source-icon ty-source-local"><FolderOpen size={22} weight="fill" /></span>
            <span className="ty-source-name">本地文件</span>
            <span className="ty-source-desc">多选音视频</span>
          </button>
          <button type="button" className="ty-source-card" onClick={() => { setAddTab("baidu"); openSheet("add"); }}>
            <span className="ty-source-icon ty-source-baidu"><Cloud size={22} weight="fill" /></span>
            <span className="ty-source-name">百度网盘</span>
            <span className="ty-source-desc">
              {isNativeApp || onNas ? "导入同步文件夹" : baiduStatus?.connected ? "已连接 · 浏览目录" : "缓存或导入"}
            </span>
          </button>
          <button type="button" className="ty-source-card" onClick={() => { setAddTab("link"); setSheet("add"); }}>
            <span className="ty-source-icon ty-source-http"><LinkSimple size={22} weight="bold" /></span>
            <span className="ty-source-name">分享与链接</span>
            <span className="ty-source-desc">抖音 · 小红书 · 直链</span>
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
                      {t.kind !== "demo" && t.kind !== "nas" ? (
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
          <Info size={13} /> 分享作品会保存在本机；导入的同步文件夹会保留副本，手动选择的本地文件刷新后需重新选择。
        </p>
      </BottomSheet>

      {/* Add resource */}
      <BottomSheet open={sheet === "add"} onOpenChange={(o) => setSheet(o ? "add" : null)} title="添加音视频" description="视频默认只听，可随时切换画面">
        <div className="ty-tabs">
          {([
            ["local", "本地文件", UploadSimple],
            ["baidu", "百度网盘", Cloud],
            ["link", "分享与链接", LinkSimple],
          ] as const).map(([key, label, Icon]) => (
            <button
              key={key}
              type="button"
              aria-label={key === "link" ? (isNativeApp ? "分享与链接 · HTTPS 链接" : "分享与链接 · HTTP 链接") : label}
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

        {addTab === "baidu" && (isNativeApp || onNas) ? (
          <div className="ty-add-panel ty-baidu-panel">
            <p className="ty-add-hint">{onNas ? "选择当前设备上已下载的同步文件夹，或为听屿授权 NAS 上的百度网盘同步目录。" : "移动端暂不支持本机网盘服务，可在电脑上使用「按需缓存」；已下载到本机的同步文件夹仍可导入。"}</p>
            <button
              type="button"
              className="ty-personal-card"
              aria-label="导入同步文件夹"
              onClick={openSyncFolderPicker}
              disabled={syncImportBusy}
            >
              <span className="ty-personal-icon ty-personal-c"><FolderOpen size={23} weight="fill" /></span>
              <span className="ty-personal-text">
                <strong>导入同步文件夹</strong>
                <span>{syncDirSupported ? "导入已下载的音乐，可离线播放" : "导入已下载的音乐（将改为多选文件）"}</span>
              </span>
              {syncImportBusy ? (
                <SpinnerGap size={17} className="ty-spin" />
              ) : (
                <CaretRight size={17} weight="bold" className="ty-personal-caret" />
              )}
            </button>
            <p className="ty-add-hint">
              <Info size={14} /> 导入的音乐会另外占用本机空间；再次选择同一目录会更新，原文件不会被修改。
              {syncStorageAvailable === false ? " 当前环境无法长期保存，关闭页面后需重新导入。" : ""}
            </p>
          </div>
        ) : addTab === "baidu" ? (
          <div className="ty-add-panel ty-baidu-panel">
            {bdpanOpen ? (
              /* ---- B: personal on-demand cache, opened only on demand ---- */
              <div className="ty-bdpan-panel">
                <div className="ty-bdpan-head">
                  <button
                    type="button"
                    className="ty-baidu-back"
                    aria-label="返回百度网盘入口"
                    onClick={() => setBdpanOpen(false)}
                  >
                    <CaretLeft size={17} weight="bold" />
                  </button>
                  <div className="ty-bdpan-title">
                    <strong>按需缓存</strong>
                    <span>我的应用数据/bdpan</span>
                  </div>
                  <button
                    type="button"
                    className="ty-baidu-refresh-dir"
                    aria-label="重新检测百度网盘服务"
                    onClick={() => void probeBdpan()}
                  >
                    <ArrowCounterClockwise size={15} weight="bold" />
                  </button>
                </div>

                <p className="ty-add-hint">
                  <Info size={14} /> 只会读取「我的应用数据/bdpan」，点击歌曲后先下载再播放。
                </p>

                {bdpanPhase === "probing" ? (
                  <div className="ty-baidu-checking">
                    <SpinnerGap size={19} className="ty-spin" /> 正在检测百度网盘服务…
                  </div>
                ) : null}

                {bdpanPhase === "unavailable" ? (
                  <div className="ty-baidu-setup">
                    <span className="ty-baidu-setup-icon"><Cloud size={24} weight="fill" /></span>
                    <strong>未检测到百度网盘服务</strong>
                    <p>{bdpanMessage || "本机服务未连接。"}</p>
                    <p>请确认已安装官方 bdpan 3.9 或更高版本，并保持本机服务运行；装好后回到播放器点「重新检测」。本页面不会收集账号或密码。</p>
                    <button type="button" className="ty-soft-block ty-baidu-retry" onClick={() => void probeBdpan()}>
                      <ArrowCounterClockwise size={15} weight="bold" /> 重新检测
                    </button>
                    <button type="button" className="ty-soft-block" onClick={() => setSheet(null)}>
                      回到播放器
                    </button>
                  </div>
                ) : null}

                {bdpanPhase === "disconnected" ? (
                  <div className="ty-baidu-setup">
                    <span className="ty-baidu-setup-icon"><Cloud size={24} weight="fill" /></span>
                    <strong>百度网盘尚未登录</strong>
                    {bdpanLoginExpired ? <p>登录已失效，请重新登录。</p> : null}
                    <p>双击项目里的「登录百度网盘.command」，按提示在浏览器中授权。</p>
                    <p>授权后回到终端完成登录，再点「重新检测」。</p>
                    <button type="button" className="ty-primary-block ty-baidu-retry" onClick={() => void probeBdpan()}>
                      <ArrowCounterClockwise size={15} weight="bold" /> 重新检测
                    </button>
                    <button type="button" className="ty-soft-block" onClick={() => setSheet(null)}>
                      回到播放器
                    </button>
                  </div>
                ) : null}

                {bdpanPhase === "error" ? (
                  <>
                    <div className="ty-baidu-alert" role="alert">
                      <WarningCircle size={17} weight="fill" />
                      <span>{bdpanMessage || "网盘请求失败，请重试。"}</span>
                    </div>
                    <button type="button" className="ty-soft-block" onClick={() => void probeBdpan()}>
                      <ArrowCounterClockwise size={15} weight="bold" /> 重试
                    </button>
                    <button type="button" className="ty-soft-block" onClick={() => setBdpanOpen(false)}>
                      返回入口
                    </button>
                  </>
                ) : null}

                {bdpanPhase === "ready" ? (
                  <>
                    <div className="ty-baidu-breadcrumb">
                      {!bdpanAtRoot ? (
                        <button
                          type="button"
                          className="ty-baidu-back"
                          aria-label="返回上级目录"
                          onClick={() => void loadBdpanDir(bdpanParentDir(bdpanPath))}
                        >
                          <CaretLeft size={17} weight="bold" />
                        </button>
                      ) : null}
                      <span className="ty-baidu-crumb" title={bdpanPath}>{bdpanPath}</span>
                      <button
                        type="button"
                        className="ty-baidu-refresh-dir"
                        aria-label="刷新网盘目录"
                        onClick={() => void loadBdpanDir(bdpanPath)}
                      >
                        <ArrowCounterClockwise size={15} weight="bold" />
                      </button>
                    </div>

                    {bdpanBusyEntry ? (
                      <div className="ty-baidu-waiting">
                        <SpinnerGap size={18} className="ty-spin" />
                        <span>正在下载并缓存「{bdpanBusyEntry.name}」…首次播放可能需要等待。</span>
                      </div>
                    ) : null}

                    {bdpanCacheError ? (
                      <div className="ty-baidu-alert" role="alert">
                        <WarningCircle size={17} weight="fill" />
                        <span>{bdpanCacheError}</span>
                        {bdpanFailedEntry ? (
                          <button type="button" className="ty-text-btn" onClick={() => void cacheBdpanEntry(bdpanFailedEntry)}>
                            重试
                          </button>
                        ) : null}
                      </div>
                    ) : null}

                    {bdpanDirError ? (
                      <div className="ty-baidu-dir-error" role="alert">
                        <WarningCircle size={18} weight="fill" />
                        <span>{bdpanDirError}</span>
                        <button type="button" className="ty-soft-block" onClick={() => void loadBdpanDir(bdpanPath)}>
                          <ArrowCounterClockwise size={14} weight="bold" /> 重试
                        </button>
                      </div>
                    ) : null}

                    <div className="ty-baidu-list-shell">
                      <MobileScroll className="ty-sheet-scroll">
                        {bdpanDirLoading ? (
                          <div className="ty-baidu-loading">
                            <SpinnerGap size={22} className="ty-spin" /> 正在读取网盘目录…
                          </div>
                        ) : null}
                        {!bdpanDirLoading && !bdpanDirError && bdpanEntries.length === 0 ? (
                          <div className="ty-empty ty-baidu-empty">
                            <FolderOpen size={26} />
                            <span>这个文件夹里没有可播放的音视频或子目录</span>
                          </div>
                        ) : null}
                        <ul className="ty-baidu-entry-list">
                          {bdpanEntries.map((entry) =>
                            entry.isDir ? (
                              <li key={`bdpan-d-${entry.id}`}>
                                <button
                                  type="button"
                                  className="ty-baidu-entry-row ty-baidu-dir-row"
                                  onClick={() => void loadBdpanDir(entry.path)}
                                >
                                  <span className="ty-baidu-entry-icon ty-baidu-dir-icon"><FolderSimple size={20} weight="fill" /></span>
                                  <span className="ty-track-meta">
                                    <span className="ty-track-title">{entry.name}</span>
                                    <span className="ty-track-sub">文件夹</span>
                                  </span>
                                  <CaretRight size={16} weight="bold" className="ty-baidu-row-caret" />
                                </button>
                              </li>
                            ) : (
                              <li key={`bdpan-f-${entry.id}`}>
                                <button
                                  type="button"
                                  className="ty-baidu-entry-row"
                                  disabled={bdpanBusyId !== null}
                                  onClick={() => void cacheBdpanEntry(entry)}
                                >
                                  <span className="ty-baidu-entry-icon ty-baidu-file-icon">
                                    {entry.video ? <PlayRectangle size={18} weight="regular" /> : <MusicNotes size={18} weight="fill" />}
                                  </span>
                                  <span className="ty-track-meta">
                                    <span className="ty-track-title">{entry.name}</span>
                                    <span className="ty-track-sub">
                                      {formatSize(entry.size)}
                                      {entry.video ? " · 视频" : " · 音频"}
                                      {entry.cached ? " · 已缓存" : ""}
                                    </span>
                                  </span>
                                  {bdpanBusyId === entry.id ? (
                                    <SpinnerGap size={17} className="ty-spin" />
                                  ) : (
                                    <span className="ty-add-mini"><DownloadSimple size={15} weight="bold" /></span>
                                  )}
                                </button>
                              </li>
                            ),
                          )}
                        </ul>
                      </MobileScroll>
                    </div>
                    <p className="ty-add-hint">
                      <Info size={14} /> 点击歌曲会先下载再播放；失败可再点一次重试。
                    </p>
                  </>
                ) : null}
              </div>
            ) : (
              <>
                {/* ---- Personal-first entries ---- */}
                <div className="ty-personal-block">
                  <p className="ty-personal-title">选择听歌方式</p>
                  <button type="button" className="ty-personal-card" aria-label="按需缓存" onClick={openBdpanPanel}>
                    <span className="ty-personal-icon ty-personal-b"><CloudArrowDown size={23} weight="fill" /></span>
                    <span className="ty-personal-text">
                      <strong>按需缓存</strong>
                      <span>选择「我的应用数据/bdpan」里的歌再下载</span>
                    </span>
                    <CaretRight size={17} weight="bold" className="ty-personal-caret" />
                  </button>
                  <button
                    type="button"
                    className="ty-personal-card"
                    aria-label="导入同步文件夹"
                    onClick={openSyncFolderPicker}
                    disabled={syncImportBusy}
                  >
                    <span className="ty-personal-icon ty-personal-c"><FolderOpen size={23} weight="fill" /></span>
                    <span className="ty-personal-text">
                      <strong>导入同步文件夹</strong>
                      <span>
                        {syncDirSupported
                          ? "导入已下载的音乐，可离线播放"
                          : "导入已下载的音乐（将改为多选文件）"}
                      </span>
                    </span>
                    {syncImportBusy ? (
                      <SpinnerGap size={17} className="ty-spin" />
                    ) : (
                      <CaretRight size={17} weight="bold" className="ty-personal-caret" />
                    )}
                  </button>
                  <p className="ty-add-hint">
                    <Info size={14} /> 导入的音乐会另外占用本机空间；再次选择同一目录会更新，原文件不会被修改。
                    {syncStorageAvailable === false ? " 当前环境无法长期保存，关闭页面后需重新导入。" : ""}
                  </p>
                </div>

                <details className="ty-baidu-samples ty-dev-auth" open={showOAuthDirect || undefined}>
                  <summary>
                    <Cloud size={18} weight="fill" />
                    <span className="ty-demo-summary-text">
                      <strong>开发者授权 · 百度网盘应用</strong>
                      <p>已有百度网盘开放平台应用时可用。</p>
                    </span>
                    <CaretRight size={16} weight="bold" className="ty-demo-chevron" />
                  </summary>
                  <div className="ty-dev-auth-body">
            {baiduAuthMessage || baiduStatus?.error ? (
              <div className="ty-baidu-alert" role="alert">
                <WarningCircle size={17} weight="fill" />
                <span>{baiduAuthMessage || baiduStatus?.error}</span>
              </div>
            ) : null}

            {/* ---- Not connected: setup / connect ---- */}
            {!baiduConnected ? (
              <>
                {baiduChecking ? (
                  <div className="ty-baidu-checking">
                    <SpinnerGap size={19} className="ty-spin" /> 正在检测本机网盘服务…
                  </div>
                ) : null}
                {baiduStatusError && !baiduServiceUnavailable && !baiduChecking ? (
                  <div className="ty-baidu-status-error" role="alert">
                    <WarningCircle size={17} weight="fill" />
                    <span>{baiduStatusError}</span>
                  </div>
                ) : null}
                {!baiduChecking && baiduServiceUnavailable ? (
                  <div className="ty-baidu-setup">
                    <span className="ty-baidu-setup-icon"><Cloud size={24} weight="fill" /></span>
                    <strong>本机网盘服务未运行</strong>
                    <p>
                      先在 <code>player/.env</code> 配置 <code>BAIDU_APP_KEY</code>、<code>BAIDU_SECRET_KEY</code>，再运行
                      <code className="ty-code-block">npm run dev:baidu</code>
                      （本机 API 固定 127.0.0.1:8787），然后重试。
                    </p>
                    <p className="ty-add-hint">
                      <Info size={14} /> 播放器页面请从 http://127.0.0.1:5181 打开；8787 是网盘 API，不能作为播放器地址。
                    </p>
                    <button type="button" className="ty-soft-block ty-baidu-retry" onClick={() => void refreshBaiduStatus()}>
                      <ArrowCounterClockwise size={15} weight="bold" /> 重试连接状态
                    </button>
                  </div>
                ) : !baiduChecking && !baiduConfigured ? (
                  <div className="ty-baidu-setup">
                    <span className="ty-baidu-setup-icon"><Cloud size={24} weight="fill" /></span>
                    <strong>尚未配置百度网盘应用</strong>
                    <p>
                      在 <code>player/.env</code> 填写 <code>BAIDU_APP_KEY</code>、<code>BAIDU_SECRET_KEY</code>，保存后重新运行
                      <code className="ty-code-block">npm run dev:baidu</code>
                    </p>
                    <button type="button" className="ty-soft-block ty-baidu-retry" onClick={() => void refreshBaiduStatus()}>
                      <ArrowCounterClockwise size={15} weight="bold" /> 重新检测
                    </button>
                  </div>
                ) : !baiduChecking ? (
                  <div className="ty-baidu-connect-card">
                    <div className="ty-baidu-connect-head">
                      <span className="ty-source-icon ty-source-baidu"><Cloud size={22} weight="fill" /></span>
                      <div>
                        <strong>连接百度网盘</strong>
                        <p>授权后可浏览网盘文件夹，直接播放音视频。</p>
                      </div>
                    </div>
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
                ) : null}

                {/* Built-in samples are a separate, collapsible section. */}
                <details className="ty-baidu-samples">
                  <summary>
                    <MusicNotes size={18} weight="fill" />
                    <span className="ty-demo-summary-text">
                      <strong>内置演示曲目 · 3 首样例</strong>
                      <p>无需连接网盘，可直接试听示意波形。</p>
                    </span>
                    <CaretRight size={16} weight="bold" className="ty-demo-chevron" />
                  </summary>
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
                </details>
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
                      {baiduPathStack.length > 0 && (baiduPathStack.length > 1 || baiduRoots.length > 1) ? (
                        <button
                          type="button"
                          className="ty-baidu-back"
                          aria-label={baiduRoots.length > 1 && baiduPathStack.length === 1 ? "返回授权目录列表" : "返回上级目录"}
                          onClick={backBaiduDir}
                        >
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
                </details>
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
              <span className="ty-field-label">分享文案或音视频直链</span>
              <KeyboardInput
                disabled={!!job}
                value={job?.name || job?.text || linkUrl}
                onChange={(e) => {
                  setLinkUrl(e.target.value);
                  setLinkError("");
                }}
                placeholder="粘贴抖音、小红书分享文案或链接"
                inputMode="text"
                autoCapitalize="off"
                autoCorrect="off"
                aria-label="分享文案或音视频直链"
              />
            </label>
            <label className="ty-field">
              <span className="ty-field-label">名称（可选）</span>
              <KeyboardInput
                disabled={!!job}
                value={job ? (job.title ?? "") : linkTitle}
                onChange={(e) => setLinkTitle(e.target.value)}
                placeholder="例如：夏夜 Live"
                aria-label="资源名称"
              />
            </label>
            {shareError || linkError ? (
              <p className="ty-field-error" role="alert"><WarningCircle size={14} /> {shareError || linkError}</p>
            ) : (
              <p className="ty-add-hint" role="status"><LinkSimple size={14} />
                {phase ? phaseLabels[phase] : "抖音、小红书公开作品会下载到本机。音视频直链在线播放。"}
              </p>
            )}
            <div className="ty-import-actions">
              {job && <button type="button" className="ty-soft-block" disabled={phase === "saving"}
                onClick={() => finishJob(job)}>{shareError ? "放弃" : "取消"}</button>}
              <button type="submit" className="ty-primary-block" disabled={!!job && !shareError}>
                {shareError ? "重试" : job ? "导入中…" : extractShareUrl(linkUrl) ? "下载并播放" : "添加并播放"}
              </button>
            </div>
          </form>
        ) : null}
      </BottomSheet>

      {/* More */}
      <BottomSheet open={sheet === "more"} onOpenChange={(o) => setSheet(o ? "more" : null)} title="更多">
        <div className="ty-action-list">
          <button type="button" className="ty-action-row" onClick={() => setSheet("add")}>
            <span className="ty-action-icon"><Plus size={20} weight="bold" /></span>
            <span className="ty-action-text"><strong>添加资源</strong><small>{isNativeApp ? "本地文件、分享作品或 HTTPS 直链" : "本地文件、百度网盘、分享作品或 HTTP 直链"}</small></span>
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

      {/* Details */}
      <BottomSheet open={sheet === "details"} onOpenChange={(o) => setSheet(o ? "details" : null)} title="曲目详情">
        <div className="ty-detail-head">
          <TrackThumb track={current} size={72} />
          <div className="ty-detail-meta">
            <strong>{current.title}</strong>
            <span>{current.artist}</span>
            <SourceBadge kind={current.kind} demo={current.demo} label={current.sourceLabel} />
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
        {current.sizeLabel && current.kind !== "baidu" ? (
          <p className="ty-sheet-note">
            文件大小：{current.sizeLabel}。
            {current.kind in shareLabels
              ? "已保存到本机，移除曲目将同时删除下载。"
              : current.syncPath
                ? "同步文件夹的副本保存在本机浏览器存储中，移除曲目不会删除源文件。"
                : "文件只在本机播放，刷新后需重新选择。"}
          </p>
        ) : null}
        <div className="ty-detail-actions">
          <button type="button" className="ty-soft-block" onClick={retryCurrent}><ArrowCounterClockwise size={16} /> 重新加载</button>
          <button type="button" className="ty-soft-block" onClick={() => toggleFavorite(current.id)}>
            <Heart size={16} weight={favorites.has(current.id) ? "fill" : "regular"} /> {favorites.has(current.id) ? "取消收藏" : "加入收藏"}
          </button>
        </div>
      </BottomSheet>

      {/* Timer */}
      <BottomSheet
        open={sheet === "timer"}
        onOpenChange={(o) => {
          if (o) openSheet("timer");
          else {
            setSheet(null);
            cancelEditor();
          }
        }}
        title={onNas ? "本机定时" : "定时"}
        description={
          onNas ? "只在本机播放页面运行。关页后仍需执行的计划请在 NAS 后台创建。" : sleep
            ? `定时关闭剩余 ${formatTime(sleepRemaining)}`
            : schedules.length > 0
              ? `${enabledScheduleCount} / ${schedules.length} 个定时任务已启用`
              : "设置定时任务或定时关闭"
        }
        snap={0.86}
      >
        <div className="ty-tabs ty-timer-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            className={`ty-tab${timerAction === "play" ? " is-active" : ""}`}
            aria-selected={timerAction === "play"}
            onClick={() => setTimerAction("play")}
          >
            定时任务
          </button>
          <button
            type="button"
            role="tab"
            className={`ty-tab${timerAction === "pause" ? " is-active" : ""}`}
            aria-selected={timerAction === "pause"}
            onClick={() => setTimerAction("pause")}
          >
            定时关闭
          </button>
        </div>

        {sleep || playLimit ? (
          <div className="ty-timer-status">
            {sleep ? (
              <div className="ty-timer-status-row">
                <span className="ty-timer-status-icon">
                  <ClockCountdown size={18} />
                </span>
                <span className="ty-timer-status-text">
                  <span>定时关闭</span>
                  <strong>剩余 {formatTime(sleepRemaining)}</strong>
                </span>
                <button type="button" className="ty-timer-status-cancel" onClick={cancelSleep}>
                  取消
                </button>
              </div>
            ) : null}
            {playLimit ? (
              <div className="ty-timer-status-row">
                <span className="ty-timer-status-icon is-limit">
                  <Timer size={18} />
                </span>
                <span className="ty-timer-status-text">
                  <span>本次播放限时</span>
                  <strong>剩余 {formatTime(limitRemaining)}</strong>
                </span>
                <button type="button" className="ty-timer-status-cancel" onClick={cancelPlayLimit}>
                  取消
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        {timerAction === "play" ? (
          draft && editorId ? (
            <div className="ty-sched-editor">
              <div className="ty-sched-editor-head">
                <h3>{editorId === "new" ? "新增定时任务" : "编辑定时任务"}</h3>
                <button type="button" className="ty-sched-text-btn" onClick={cancelEditor}>
                  取消
                </button>
              </div>

              <div className="ty-sched-editor-scroll-shell">
                <MobileScroll className="ty-sheet-scroll ty-sched-scroll">
                  <div className="ty-sched-editor-fields">
                    <div className="ty-sched-field">
                      <span className="ty-sched-label">时间</span>
                      <div className="ty-timer-picker ty-sched-picker">
                        <label className="ty-timer-picker-item">
                          <select
                            value={draft.hour}
                            aria-label="小时"
                            onChange={(e) => updateDraft({ hour: Number(e.target.value) })}
                          >
                            {Array.from({ length: 24 }, (_, i) => (
                              <option key={i} value={i}>
                                {pad2(i)}
                              </option>
                            ))}
                          </select>
                        </label>
                        <span className="ty-timer-picker-colon" aria-hidden="true">
                          :
                        </span>
                        <label className="ty-timer-picker-item">
                          <select
                            value={draft.minute}
                            aria-label="分钟"
                            onChange={(e) => updateDraft({ minute: Number(e.target.value) })}
                          >
                            {Array.from({ length: 60 }, (_, i) => (
                              <option key={i} value={i}>
                                {pad2(i)}
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>
                    </div>

                    <div className="ty-sched-field">
                      <span className="ty-sched-label">执行动作</span>
                      <div className="ty-sched-actions" role="group" aria-label="执行动作">
                        {SCHEDULE_ACTIONS.map((opt) => (
                          <button
                            key={opt.value}
                            type="button"
                            className={draft.action === opt.value ? "is-active" : ""}
                            aria-pressed={draft.action === opt.value}
                            onClick={() => updateDraftAction(opt.value)}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                      {draft.action === "play-track" ? (
                        <>
                          <select
                            className="ty-sched-select"
                            aria-label="任务目标曲目"
                            value={draft.trackId}
                            onChange={(e) => updateDraft({ trackId: e.target.value })}
                          >
                            <option value="">请选择曲目</option>
                            {tracks.map((t) => (
                              <option key={t.id} value={t.id}>
                                {t.title} · {t.artist}
                              </option>
                            ))}
                          </select>
                          {draftTrackMissing ? (
                            <p className="ty-sched-inline-warn">
                              <WarningCircle size={14} /> 原目标曲目已不在队列，请重新选择。
                            </p>
                          ) : null}
                        </>
                      ) : null}
                      {draft.action === "play-playlist" ? (
                        <>
                          <select
                            className="ty-sched-select"
                            aria-label="任务目标歌单"
                            value={draft.playlistId}
                            onChange={(e) => {
                              const playlist = playlistById.get(e.target.value);
                              updateDraft({
                                playlistId: e.target.value,
                                playlistName: playlist?.name ?? "",
                              });
                            }}
                          >
                            <option value="">请选择歌单</option>
                            {playlists.map((playlist) => (
                              <option key={playlist.id} value={playlist.id}>
                                {playlist.name} · {playlist.items.length} 首
                              </option>
                            ))}
                          </select>
                          <div className="ty-sched-inline-actions">
                            <button
                              type="button"
                              className="ty-sched-text-btn"
                              onClick={() => openPlaylistManager(true, true)}
                            >
                              <Plus size={14} weight="bold" /> 新建歌单
                            </button>
                            <button
                              type="button"
                              className="ty-sched-text-btn"
                              onClick={() => openPlaylistManager(true, false)}
                            >
                              管理歌单
                            </button>
                          </div>
                          {draftPlaylistMissing ? (
                            <p className="ty-sched-inline-warn">
                              <WarningCircle size={14} /> 原歌单已不存在，请重新选择。
                            </p>
                          ) : null}
                          {!draftPlaylistMissing && draft.playlistId && !playlistHasValidItems(draft.playlistId) ? (
                            <p className="ty-sched-inline-warn">
                              <WarningCircle size={14} /> 该歌单没有有效曲目，请先添加。
                            </p>
                          ) : null}
                        </>
                      ) : null}
                    </div>

                    <div className="ty-sched-field">
                      <span className="ty-sched-label">重复</span>
                      <div className="ty-sched-repeat" role="group" aria-label="重复规则">
                        {REPEAT_OPTIONS.map((opt) => (
                          <button
                            key={opt.value}
                            type="button"
                            className={draft.repeat === opt.value ? "is-active" : ""}
                            aria-pressed={draft.repeat === opt.value}
                            onClick={() =>
                              setDraft((prev) => {
                                if (!prev) return prev;
                                if (opt.value === "once") {
                                  const at = dateAtLocal(prev.date, prev.hour, prev.minute);
                                  if (!at || at.getTime() <= Date.now()) {
                                    return {
                                      ...prev,
                                      repeat: opt.value,
                                      date: defaultOnceDate(prev.hour, prev.minute, Date.now()),
                                    };
                                  }
                                }
                                return { ...prev, repeat: opt.value };
                              })
                            }
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    {draft.repeat === "once" ? (
                      <div className="ty-sched-field">
                        <span className="ty-sched-label">日期</span>
                        <select
                          className="ty-sched-select"
                          aria-label="单次播放日期"
                          value={draft.date}
                          onChange={(e) => updateDraft({ date: e.target.value })}
                        >
                          <option value="">请选择日期</option>
                          {dateOptions.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </div>
                    ) : null}

                    {draft.repeat === "custom" ? (
                      <div className="ty-sched-field">
                        <span className="ty-sched-label">星期</span>
                        <div className="ty-sched-weekdays" role="group" aria-label="自选星期">
                          {[1, 2, 3, 4, 5, 6, 0].map((day) => {
                            const active = draft.weekdays.includes(day);
                            return (
                              <button
                                key={day}
                                type="button"
                                role="checkbox"
                                aria-checked={active}
                                className={active ? "is-active" : ""}
                                onClick={() =>
                                  setDraft((prev) => {
                                    if (!prev) return prev;
                                    const next = prev.weekdays.includes(day)
                                      ? prev.weekdays.filter((d) => d !== day)
                                      : [...prev.weekdays, day];
                                    return { ...prev, weekdays: next };
                                  })
                                }
                              >
                                {WEEKDAY_LABELS[day]}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    ) : null}

                    {isPlayAction(draft.action) ? (
                    <div className="ty-sched-field">
                      <span className="ty-sched-label">播放时长</span>
                      <div className="ty-sched-duration" role="group" aria-label="播放时长">
                        <button
                          type="button"
                          className={draft.durationMinutes === null ? "is-active" : ""}
                          aria-pressed={draft.durationMinutes === null}
                          onClick={() => updateDraft({ durationMinutes: null })}
                        >
                          不限
                        </button>
                        {TIMER_OPTIONS.map((m) => (
                          <button
                            key={m}
                            type="button"
                            className={draft.durationMinutes === m ? "is-active" : ""}
                            aria-pressed={draft.durationMinutes === m}
                            onClick={() => updateDraft({ durationMinutes: m })}
                          >
                            {m} 分钟
                          </button>
                        ))}
                        <button
                          type="button"
                          className={
                            draft.durationMinutes !== null && !TIMER_OPTIONS.includes(draft.durationMinutes)
                              ? "is-active"
                              : ""
                          }
                          aria-pressed={
                            draft.durationMinutes !== null && !TIMER_OPTIONS.includes(draft.durationMinutes)
                          }
                          onClick={() =>
                            updateDraft({
                              durationMinutes:
                                draft.durationMinutes !== null &&
                                !TIMER_OPTIONS.includes(draft.durationMinutes)
                                  ? draft.durationMinutes
                                  : 90,
                            })
                          }
                        >
                          自定义
                        </button>
                      </div>
                      {draft.durationMinutes !== null && !TIMER_OPTIONS.includes(draft.durationMinutes) ? (
                        <div className="ty-sched-custom-duration">
                          <select
                            className="ty-sched-select"
                            aria-label="自定义播放时长（分钟）"
                            value={draft.durationMinutes}
                            onChange={(e) => updateDraft({ durationMinutes: Number(e.target.value) })}
                          >
                            {Array.from({ length: 180 }, (_, i) => i + 1).map((m) => (
                              <option key={m} value={m}>
                                {m} 分钟
                              </option>
                            ))}
                          </select>
                        </div>
                      ) : null}
                    </div>
                    ) : null}

                    {draftErrors.length > 0 ? (
                      <div className="ty-sched-preview is-error" role="alert">
                        {draftErrors.slice(0, 2).map((error) => (
                          <span key={error}>
                            <WarningCircle size={14} /> {error}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <div className="ty-sched-preview" role="status">
                        <ClockCountdown size={15} />
                        <span>
                          下次执行{" "}
                          <strong>{draftNextRun ? formatWhen(draftNextRun) : "—"}</strong>
                          {" · "}
                          {SCHEDULE_ACTION_LABELS[draft.action]}
                          {draft.repeat === "once" ? "（单次）" : "（重复）"}
                        </span>
                      </div>
                    )}

                    <p className="ty-sheet-note">
                      <Info size={14} />
                      <span>
                        请保持本页打开。系统无法在后台唤醒应用，浏览器也可能拦截自动播放；到点后的提示会明确说明是否成功。
                      </span>
                    </p>
                  </div>
                </MobileScroll>
              </div>

              <button
                type="button"
                className="ty-primary-block"
                onClick={saveDraft}
                disabled={draftErrors.length > 0}
              >
                {editorId === "new" ? "保存任务" : "保存修改"}
              </button>

              {draftOwner ? (
                confirmDeleteId === draftOwner.id ? (
                  <div className="ty-sched-confirm">
                    <span>确认删除这个任务？</span>
                    <button type="button" className="ty-sched-confirm-danger" onClick={() => deleteSchedule(draftOwner.id)}>
                      确认删除
                    </button>
                    <button type="button" onClick={() => setConfirmDeleteId(null)}>
                      取消
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="ty-danger-block"
                    onClick={() => setConfirmDeleteId(draftOwner.id)}
                  >
                    <Trash size={16} /> 删除任务
                  </button>
                )
              ) : null}
            </div>
          ) : (
            <div className="ty-sched-panel">
              {orderedSchedules.length === 0 ? (
                <div className="ty-empty">
                  <ClockCountdown size={26} />
                  <span>还没有播放计划</span>
                </div>
              ) : (
                <div className="ty-sched-list-shell">
                  <MobileScroll className="ty-sheet-scroll ty-sched-scroll">
                    <div className="ty-sched-list">
                      {orderedSchedules.map((item) => {
                        const nextAt = nextOccurrence(item, now);
                        const action = scheduleActionOf(item);
                        const issue = scheduleTargetIssue(item);
                        const target = item.target;
                        const targetName =
                          action === "play-track" && target.kind === "track"
                            ? target.trackTitle ||
                              tracks.find((t) => t.id === target.trackId)?.title ||
                              "指定曲目"
                            : action === "play-playlist" && target.kind === "playlist"
                              ? playlistById.get(target.playlistId)?.name ||
                                target.playlistName ||
                                "歌单"
                              : "";
                        const title = targetName
                          ? `${SCHEDULE_ACTION_LABELS[action]} · ${targetName}`
                          : SCHEDULE_ACTION_LABELS[action];
                        const durationLabel = isPlayAction(action)
                          ? item.durationMinutes !== null
                            ? `${item.durationMinutes} 分钟限时`
                            : "不限时长"
                          : null;
                        return (
                          <article
                            key={item.id}
                            className={`ty-sched-card${item.enabled ? "" : " is-off"}`}
                          >
                            <div className="ty-sched-card-top">
                              <div className="ty-sched-card-time">
                                <strong>
                                  {pad2(item.hour)}:{pad2(item.minute)}
                                </strong>
                                <span>{repeatLabel(item)}</span>
                              </div>
                              <div className="ty-sched-card-actions">
                                <button
                                  type="button"
                                  role="switch"
                                  aria-checked={item.enabled}
                                  aria-label={`${item.enabled ? "停用" : "启用"} ${pad2(item.hour)}:${pad2(item.minute)} 的任务`}
                                  className={`ty-sched-switch${item.enabled ? " is-on" : ""}`}
                                  onClick={() => toggleSchedule(item.id)}
                                >
                                  <span />
                                </button>
                                <button
                                  type="button"
                                  className="ty-sched-edit"
                                  onClick={() => beginEditSchedule(item)}
                                >
                                  编辑
                                </button>
                              </div>
                            </div>
                            <div className="ty-sched-card-body">
                              <span className="ty-sched-target-title" title={title}>
                                {title}
                              </span>
                              <span>
                                {durationLabel ? `${durationLabel} · ` : ""}
                                {item.enabled
                                  ? nextAt
                                    ? `下次 ${formatWhen(nextAt)}`
                                    : "无后续执行"
                                  : "已停用"}
                              </span>
                              {issue ? (
                                <span className="ty-sched-inline-warn">
                                  <WarningCircle size={13} /> {issue}
                                </span>
                              ) : null}
                            </div>
                            {confirmDeleteId === item.id ? (
                              <div className="ty-sched-confirm">
                                <span>确认删除？</span>
                                <button
                                  type="button"
                                  className="ty-sched-confirm-danger"
                                  onClick={() => deleteSchedule(item.id)}
                                >
                                  确认
                                </button>
                                <button type="button" onClick={() => setConfirmDeleteId(null)}>
                                  取消
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                className="ty-sched-delete"
                                onClick={() => setConfirmDeleteId(item.id)}
                              >
                                删除
                              </button>
                            )}
                          </article>
                        );
                      })}
                    </div>
                  </MobileScroll>
                </div>
              )}

              <button type="button" className="ty-primary-block ty-sched-add" onClick={startNewSchedule}>
                <Plus size={17} weight="bold" /> 新增定时任务
              </button>
              <p className="ty-sheet-note">
                <Info size={14} />
                <span>
                  任务只在本页打开时生效。同一时刻定时关闭或暂停优先；其余同时到点的任务仅执行最近编辑的一个。
                </span>
              </p>
            </div>
          )
        ) : (
          <div className="ty-sleep-panel">
            <div className="ty-option-grid ty-timer-presets">
              {TIMER_OPTIONS.map((m) => {
                const active = sleep?.presetMinutes === m;
                return (
                  <button
                    key={m}
                    type="button"
                    className={`ty-option-card${active ? " is-active" : ""}`}
                    onClick={() => startSleep(m)}
                  >
                    <ClockCountdown size={22} />
                    <strong>{m} 分钟</strong>
                    {active ? <Check size={15} weight="bold" className="ty-option-check" /> : null}
                  </button>
                );
              })}
            </div>
            <p className="ty-sheet-note">
              <Info size={14} />
              <span>
                选择后立即替换原来的定时关闭；到点会立刻暂停播放并清除待播意图。请保持页面打开，系统无法在后台唤醒应用。
              </span>
            </p>
            {sleep ? (
              <button type="button" className="ty-danger-block" onClick={cancelSleep}>
                <X size={16} weight="bold" /> 取消定时关闭
              </button>
            ) : null}
          </div>
        )}
      </BottomSheet>

      {/* Speed */}
      <BottomSheet open={sheet === "speed"} onOpenChange={(o) => setSheet(o ? "speed" : null)} title="播放倍速" description="切换后保持当前进度与播放状态">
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
        onOpenChange={(o) => setSheet(o ? "output" : null)}
        title="音频输出"
        description={onNas
          ? "滑块仅调节本机播放器音量。切换到 NAS 后台可设置 NAS 音箱。"
          : usesSystemVolume
            ? (muted ? "听屿已静音。点左侧扬声器恢复声音。" : "播放时，滑块和侧边按键都可调节系统媒体音量。")
            : canRefreshOutputs
              ? "滑块仅调节播放器音量。从系统设置返回后，设备列表会自动刷新。"
              : outputPickerSupported ? "滑块仅调节播放器音量。可选择播放设备或跟随系统输出。" : "音乐跟随系统输出，滑块仅调节播放器音量。"}
        snap={0.82}
      >
        <div className={`ty-volume-row${usesSystemVolume ? " is-system" : ""}`}>
          <button
            type="button"
            className="ty-volume-mute"
            aria-label={muted ? "取消静音" : "静音"}
            aria-pressed={muted}
            onClick={() => setMuted((m) => !m)}
          >
            {muted ? <SpeakerSlash size={22} weight="fill" /> : <SpeakerHigh size={22} />}
          </button>
          {isIOSApp ? <IOSVolumeSlider /> : isAndroidApp ? <AndroidVolumeSlider /> : audioRef.current && (
            <PlayerVolumeSlider media={audioRef.current} muted={muted} unmute={() => setMuted(false)} />
          )}
        </div>

        {canRefreshOutputs || outputPickerSupported ? (
          <>
            <div className="ty-output-head">
              <h4>输出设备</h4>
              {canRefreshOutputs ? (
                <button
                  type="button"
                  className="ty-icon-refresh"
                  aria-label="刷新音频输出设备"
                  onClick={() => void refreshOutputs(true)}
                  disabled={outputBusy || outputRefresh === "refreshing"}
                >
                  {outputRefresh === "done" ? <Check size={16} weight="bold" /> : (
                    <ArrowCounterClockwise size={16} weight="bold" className={outputRefresh === "refreshing" ? "ty-spin" : ""} />
                  )}
                  <span role="status">{outputRefresh === "done" ? "已刷新" : outputRefresh === "refreshing" ? "刷新中" : "刷新"}</span>
                </button>
              ) : null}
            </div>
            {outputPickerSupported ? (
              <button
                type="button"
                className="ty-soft-block ty-output-pick"
                onClick={() => void pickOutputDevice()}
                disabled={outputBusy}
              >
                {outputBusy ? <SpinnerGap size={16} className="ty-spin" /> : <SpeakerHigh size={16} weight="bold" />}
                {outputBusy ? "切换中…" : "选择音频设备"}
              </button>
            ) : null}

            <div
              className="ty-list-shell ty-output-list-shell"
              style={{ height: outputListHeight }}
              role="group"
              aria-label="音频输出设备"
            >
              <MobileScroll className="ty-sheet-scroll">
                <div className="ty-output-rows">
                  <button
                    type="button"
                    aria-pressed={!outputLost && outputId === ""}
                    className={`ty-speed-row${!outputLost && outputId === "" ? " is-active" : ""}`}
                    onClick={() => void chooseOutput("")}
                    disabled={outputBusy}
                  >
                    <SpeakerHigh size={19} />
                    <span>系统默认输出</span>
                    {!outputLost && outputId === "" ? <Check size={18} weight="bold" /> : null}
                  </button>
                  {audioOutputs.map((d, i) => {
                    const active = !outputLost && outputId === d.deviceId;
                    return (
                      <button
                        key={d.deviceId || `out-${i}`}
                        type="button"
                        aria-pressed={active}
                        className={`ty-speed-row${active ? " is-active" : ""}`}
                        onClick={() => void chooseOutput(d.deviceId)}
                        disabled={outputBusy}
                        title={d.label || `输出设备 ${i + 1}`}
                      >
                        <HardDrive size={18} />
                        <span>{d.label || `输出设备 ${i + 1}`}</span>
                        {active ? <Check size={18} weight="bold" /> : null}
                      </button>
                    );
                  })}
                </div>
              </MobileScroll>
            </div>
            {outputLost ? (
              <p className="ty-sheet-note" role="status">
                <Info size={13} /> 所选输出设备已断开，已暂停播放。请手动选择音频输出。
              </p>
            ) : outputHint ? (
              <p className="ty-sheet-note" role="status"><Info size={13} /> {outputHint}</p>
            ) : outputEnvHint ? (
              <p className="ty-sheet-note" role="status"><Info size={13} /> {outputEnvHint}</p>
            ) : null}
          </>
        ) : null}

        {nativeBluetooth
          ? <NativeBluetoothPanel api={nativeBluetooth} media={audioRef.current} />
          : <BluetoothAudioGuide canChooseOutput={outputPickerSupported || (canRefreshOutputs && audioOutputs.length > 0)} />}

        {bleSupported ? (
          <section className="ty-ble-accessories" aria-labelledby="ty-ble-title">
            <div className="ty-ble-heading">
              <h4 id="ty-ble-title">低功耗蓝牙配件</h4>
              <p>连接配件不会切换音乐输出。</p>
            </div>
            {bleStatus === "connected" && bleDeviceName ? (
              <div className="ty-ble-state is-connected" role="status">
                <span className="ty-ble-dot" />
                <span className="ty-ble-name" title={bleDeviceName}>{bleDeviceName}</span>
                <span className="ty-ble-tag">已连接</span>
              </div>
            ) : null}
            {bleStatus === "choosing" || bleStatus === "connecting" ? (
              <div className="ty-ble-state" role="status">
                <SpinnerGap size={15} className="ty-spin" />
                {bleStatus === "choosing" ? (
                  <span>正在选择附近设备…</span>
                ) : (
                  <span className="ty-ble-name" title={bleDeviceName || undefined}>
                    {bleDeviceName ? `正在连接 ${bleDeviceName}…` : "正在连接…"}
                  </span>
                )}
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
              {bleStatus === "connected" ? (
                <button type="button" className="ty-soft-block ty-ble-retry" onClick={disconnectBleDevice}>
                  <SignOut size={15} weight="bold" /> 断开
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className="ty-soft-block ty-ble-connect"
                    onClick={() => void connectBleDevice()}
                    disabled={bleStatus === "choosing" || bleStatus === "connecting"}
                  >
                    {bleStatus === "choosing" || bleStatus === "connecting" ? (
                      <SpinnerGap size={16} className="ty-spin" />
                    ) : (
                      <Bluetooth size={16} weight="bold" />
                    )}
                    {bleStatus === "choosing" ? "正在选择…" : bleStatus === "connecting" ? "正在连接…" : "查找配件"}
                  </button>
                  {(bleStatus === "disconnected" || bleStatus === "error") && bleDeviceRef.current ? (
                    <button type="button" className="ty-ble-retry" onClick={retryBleConnection}>
                      <ArrowCounterClockwise size={14} weight="bold" /> 重试
                    </button>
                  ) : null}
                </>
              )}
            </div>
          </section>
        ) : null}
      </BottomSheet>

      {/* Playlists */}
      <BottomSheet
        open={sheet === "playlists"}
        onOpenChange={(o) => {
          if (o) openPlaylistManager(playlistPickForSchedule);
          else {
            keyboard.hide();
            setPlaylistEditor(null);
            if (playlistPickForSchedule) {
              // Closing the picker returns to the untouched timer draft.
              setPlaylistPickForSchedule(false);
              setSheet("timer");
            } else {
              setSheet(null);
            }
          }
        }}
        title={playlistEditor ? (playlistEditor.id ? "编辑歌单" : "新建歌单") : "歌单"}
        description={
          playlistEditor
            ? "从媒体库多选曲目，可调整顺序"
            : playlistPickForSchedule
              ? "选择歌单后返回未保存的定时任务"
              : `${playlists.length} 个歌单 · 立即播放或编辑`
        }
        snap={0.9}
      >
        {playlistEditor ? (
          <div className="ty-playlist-editor">
            <div className="ty-playlist-name">
              <KeyboardInput
                value={playlistEditor.name}
                onChange={(e) => updatePlaylistEditor({ name: e.target.value })}
                onBlur={() => keyboard.hide()}
                placeholder="歌单名（必填）"
                maxLength={60}
                aria-label="歌单名"
              />
            </div>
            <div className="ty-playlist-scroll-shell">
              <MobileScroll className="ty-sheet-scroll ty-playlist-scroll">
                <div className="ty-playlist-section">
                  <p className="ty-playlist-section-title">
                    已选曲目 {playlistEditor.items.length}
                  </p>
                  {playlistEditor.items.length === 0 ? (
                    <p className="ty-playlist-empty">先从下方媒体库添加曲目。</p>
                  ) : (
                    <ul className="ty-playlist-items">
                      {playlistEditor.items.map((item, index) => {
                        const track = item.trackId
                          ? tracks.find((t) => t.id === item.trackId)
                          : undefined;
                        return (
                          <li key={`${item.trackId || "missing"}-${item.title}-${index}`}>
                            <span className="ty-playlist-order">{index + 1}</span>
                            <span className="ty-playlist-item-meta">
                              <strong>{track?.title || item.title || "未知曲目"}</strong>
                              <span>
                                {track
                                  ? `${track.artist} · ${track.sourceLabel}`
                                  : "刷新后失效，请移除或从媒体库重新添加"}
                              </span>
                            </span>
                            <span className="ty-playlist-item-actions">
                              <button
                                type="button"
                                aria-label={`上移 ${track?.title || item.title}`}
                                disabled={index === 0}
                                onClick={() => movePlaylistItem(index, -1)}
                              >
                                上移
                              </button>
                              <button
                                type="button"
                                aria-label={`下移 ${track?.title || item.title}`}
                                disabled={index === playlistEditor.items.length - 1}
                                onClick={() => movePlaylistItem(index, 1)}
                              >
                                下移
                              </button>
                              <button
                                type="button"
                                aria-label={`移除 ${track?.title || item.title}`}
                                onClick={() => removePlaylistItem(index)}
                              >
                                移除
                              </button>
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>

                <div className="ty-playlist-section">
                  <p className="ty-playlist-section-title">从媒体库添加</p>
                  {tracks.length === 0 ? (
                    <p className="ty-playlist-empty">媒体库还没有曲目。</p>
                  ) : (
                    <ul className="ty-playlist-picks">
                      {tracks.map((track) => {
                        const added = playlistEditor.items.some(
                          (item) => item.trackId === track.id,
                        );
                        return (
                          <li key={track.id}>
                            <button
                              type="button"
                              className={`ty-playlist-pick${added ? " is-added" : ""}`}
                              aria-pressed={added}
                              onClick={() => togglePlaylistItem(track)}
                            >
                              <span className="ty-playlist-pick-mark">
                                {added ? <Check size={14} weight="bold" /> : <Plus size={14} weight="bold" />}
                              </span>
                              <TrackThumb track={track} size={36} />
                              <span className="ty-track-meta">
                                <span className="ty-track-title">{track.title}</span>
                                <span className="ty-track-sub">{track.artist} · {track.sourceLabel}</span>
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </MobileScroll>
            </div>

            <div className="ty-playlist-footer">
              <button type="button" className="ty-primary-block" onClick={savePlaylistEditor}>
                {playlistPickForSchedule
                  ? playlistEditor.id
                    ? "保存并选用"
                    : "创建并选用"
                  : "保存歌单"}
              </button>
              <div className="ty-playlist-footer-row">
                <button
                  type="button"
                  className="ty-sched-text-btn"
                  onClick={() => {
                    keyboard.hide();
                    setPlaylistEditor(null);
                    if (playlistPickForSchedule) {
                      setPlaylistPickForSchedule(false);
                      setSheet("timer");
                    }
                  }}
                >
                  取消
                </button>
                {playlistEditor.id ? (
                  playlistAffectedCount(playlistEditor.id) > 0 ? (
                    <span className="ty-playlist-affected">
                      {playlistAffectedCount(playlistEditor.id)} 个定时任务关联此歌单
                    </span>
                  ) : null
                ) : null}
              </div>
              {playlistEditor.id ? (
                playlistEditor.confirmDelete ? (
                  <div className="ty-sched-confirm">
                    <span>
                      确认删除？将停用 {playlistAffectedCount(playlistEditor.id)} 个关联定时任务。
                    </span>
                    <button
                      type="button"
                      className="ty-sched-confirm-danger"
                      onClick={() => deletePlaylist(playlistEditor.id!)}
                    >
                      确认删除
                    </button>
                    <button
                      type="button"
                      onClick={() => updatePlaylistEditor({ confirmDelete: false })}
                    >
                      取消
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="ty-danger-block"
                    onClick={() => updatePlaylistEditor({ confirmDelete: true })}
                  >
                    <Trash size={15} /> 删除歌单
                  </button>
                )
              ) : null}
            </div>
          </div>
        ) : (
          <div className="ty-playlists-panel">
            {playlistPickForSchedule ? (
              <button
                type="button"
                className="ty-sched-text-btn ty-playlist-return"
                onClick={() => {
                  keyboard.hide();
                  setPlaylistPickForSchedule(false);
                  setSheet("timer");
                }}
              >
                <CaretLeft size={15} weight="bold" /> 返回定时任务（保留草稿）
              </button>
            ) : null}
            <div className="ty-list-shell ty-playlist-list-shell">
              <MobileScroll className="ty-sheet-scroll">
                {playlists.length === 0 ? (
                  <div className="ty-empty">
                    <ListChecks size={26} />
                    <span>还没有歌单</span>
                  </div>
                ) : (
                  <ul className="ty-playlist-list">
                    {playlists.map((playlist) => {
                      const validCount = resolvePlaylistItems(playlist, tracks).length;
                      const invalidCount = playlist.items.length - validCount;
                      const affected = playlistAffectedCount(playlist.id);
                      return (
                        <li key={playlist.id}>
                          <article className={`ty-playlist-card${activePlaylistId === playlist.id ? " is-active" : ""}`}>
                            <div className="ty-playlist-card-main">
                              <strong>{playlist.name}</strong>
                              <span>
                                {validCount} 首
                                {invalidCount > 0 ? ` · ${invalidCount} 项需重选` : ""}
                                {affected > 0 ? ` · ${affected} 个定时任务` : ""}
                              </span>
                            </div>
                            <div className="ty-playlist-card-actions">
                              {!playlistPickForSchedule ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (playPlaylistNow(playlist.id)) setSheet(null);
                                  }}
                                >
                                  播放
                                </button>
                              ) : null}
                              {playlistPickForSchedule ? (
                                <button type="button" onClick={() => selectPlaylistForSchedule(playlist)}>
                                  选用
                                </button>
                              ) : null}
                              <button type="button" onClick={() => beginEditPlaylist(playlist)}>
                                编辑
                              </button>
                            </div>
                          </article>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </MobileScroll>
            </div>
            <button type="button" className="ty-primary-block ty-sched-add" onClick={startNewPlaylist}>
              <Plus size={17} weight="bold" /> 新建歌单
            </button>
            <p className="ty-sheet-note">
              <Info size={14} />
              <span>歌单只保存曲目引用；本地文件与网络链接刷新后需重新添加，不会误播其他曲目。</span>
            </p>
          </div>
        )}
      </BottomSheet>

      {/* My playlists (library browser) */}
      <BottomSheet
        open={sheet === "my-playlists"}
        onOpenChange={(open) => {
          if (!open) {
            keyboard.hide();
            setPlaylistRenameId(null);
            setPlaylistConfirmDeleteId(null);
            setPlaylistNameError("");
          }
          setSheet(open ? "my-playlists" : null);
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

        {playlistConfirmTarget ? (
          <div
            className="ty-playlist-confirm ty-playlist-confirm-bar"
            role="alertdialog"
            aria-label={`确认删除歌单 ${playlistConfirmTarget.name}`}
          >
            <span>
              删除「{playlistConfirmTarget.name}」？歌曲、媒体库与收藏都会保留。
              {playlistAffectedCount(playlistConfirmTarget.id) > 0
                ? `将停用 ${playlistAffectedCount(playlistConfirmTarget.id)} 个关联定时任务，当前播放不受影响。`
                : ""}
            </span>
            <div className="ty-playlist-confirm-actions">
              <button
                type="button"
                className="ty-playlist-cancel"
                onClick={() => setPlaylistConfirmDeleteId(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="ty-playlist-danger"
                aria-label={`确认删除歌单 ${playlistConfirmTarget.name}`}
                onClick={() => deletePlaylistFromBrowser(playlistConfirmTarget.id)}
              >
                确认删除
              </button>
            </div>
          </div>
        ) : playlistRenameId ? (
          <form
            className="ty-playlist-rename ty-playlist-rename-bar"
            onSubmit={(event) => {
              event.preventDefault();
              commitRenamePlaylist();
            }}
          >
            <KeyboardInput
              value={playlistRenameDraft}
              onChange={(event) => {
                setPlaylistRenameDraft(event.target.value);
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
          style={{ height: playlists.length === 0 ? 120 : Math.min(290, playlists.length * 58 + 10) }}
        >
          <MobileScroll className="ty-sheet-scroll">
            <ul className="ty-mpl-list">
              {playlists.map((playlist) => (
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
                        <span className="ty-mpl-name">{playlist.name}</span>
                        <span className="ty-playlist-count">{playlist.items.length} 首</span>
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
                        setPlaylistConfirmDeleteId(
                          playlistConfirmDeleteId === playlist.id ? null : playlist.id,
                        );
                        setPlaylistRenameId(null);
                        setPlaylistNameError("");
                        keyboard.hide();
                      }}
                    >
                      <Trash size={17} />
                    </button>
                  </div>
                </li>
              ))}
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
          <Info size={13} /> {onNas ? "歌单保存在此浏览器。NAS 曲目与内置作品可用于后台计划，手动导入的文件仅本次有效。" : "歌单保存在本机：内置演示与可恢复的直链刷新后保留；本地文件、百度网盘等仅本次有效。"}
        </p>
      </BottomSheet>

      {/* Playlist detail (library browser) */}
      <BottomSheet
        open={sheet === "playlist"}
        onOpenChange={(open) => {
          if (!open) {
            keyboard.hide();
            setPlaylistPickIds([]);
          }
          setSheet(open ? "playlist" : null);
        }}
        title={browsingPlaylist?.name ?? "歌单"}
        description={
          browsingPlaylist ? `${browsingPlaylistTracks.length} 首 · 按歌单顺序播放` : undefined
        }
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

        {!browsingPlaylist ? (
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
                aria-label={`播放歌单 ${browsingPlaylist.name}`}
                disabled={browsingPlaylistTracks.length === 0}
                onClick={() => playPlaylistNow(browsingPlaylist.id)}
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

            {queue?.playlistId === browsingPlaylist.id ? (
              <div className="ty-queue-source">
                <span className="ty-queue-source-label">
                  {queueFollowsPlaylist(browsingPlaylist)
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
                  browsingPlaylistTracks.length === 0
                    ? 150
                    : Math.min(320, browsingPlaylistTracks.length * 56 + 10),
              }}
            >
              <MobileScroll className="ty-sheet-scroll">
                <ul className="ty-playlist-members">
                  {browsingPlaylistTracks.map((track, index) => {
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
                          onClick={() => playPlaylistNow(browsingPlaylist.id, track.id)}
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
                            disabled={index === browsingPlaylistTracks.length - 1}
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
                  {browsingPlaylistTracks.length === 0 ? (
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

      {/* Add tracks to playlist (library browser) */}
      <BottomSheet
        open={sheet === "playlist-add"}
        onOpenChange={(open) => {
          if (!open) {
            keyboard.hide();
            setPlaylistPickIds([]);
          }
          setSheet(open ? "playlist-add" : null);
        }}
        title="添加到歌单"
        description={browsingPlaylist ? `${browsingPlaylist.name} · 从媒体库多选` : undefined}
      >
        <div className="ty-playlist-nav">
          <button
            type="button"
            className="ty-playlist-back"
            aria-label="返回歌单详情"
            onClick={() => {
              keyboard.hide();
              setPlaylistPickIds([]);
              setSheet("playlist");
            }}
          >
            <CaretLeft size={17} weight="bold" /> 返回歌单
          </button>
          <span className="ty-playlist-pick-count">{playlistPickIds.length} 首已选</span>
        </div>

        <div
          className="ty-list-shell ty-playlist-pick-shell"
          style={{ height: Math.min(360, Math.max(120, tracks.length * 54 + 10)) }}
        >
          <MobileScroll className="ty-sheet-scroll">
            <ul className="ty-pick-list">
              {tracks.map((track) => {
                const existing =
                  browsingPlaylist?.items.some((item) => item.trackId === track.id) ?? false;
                const checked = playlistPickIds.includes(track.id);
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
                        if (!existing) togglePlaylistPick(track.id);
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
          disabled={playlistPickIds.length === 0}
          onClick={addPickedToPlaylist}
        >
          <Plus size={17} weight="bold" /> 添加 {playlistPickIds.length} 首
        </button>
        <p className="ty-sheet-note">
          <Info size={13} /> 已在歌单中的曲目不会重复添加；标记“仅本次”的曲目刷新后会从歌单移除。
        </p>
      </BottomSheet>

      {/* Queue */}
      <BottomSheet
        open={sheet === "queue"}
        onOpenChange={(o) => setSheet(o ? "queue" : null)}
        title="播放队列"
        description={`${queueTracks.length} 首 · ${PLAY_MODE_LABELS[playMode]}`}
      >
        <div className={`ty-queue-scope${queue ? " ty-queue-source" : ""}`}>
          <span className="ty-queue-scope-name" title={queueSourceLabel}>
            <ListChecks size={16} />{" "}
            {queue ? (
              <>
                来源：<strong title={queueSourceLabel}>{queueSourceLabel}</strong>
              </>
            ) : (
              "全部歌曲"
            )}
          </span>
          {queue ? (
            <button
              type="button"
              className="ty-queue-scope-exit ty-queue-source-back"
              onClick={returnToFullLibrary}
            >
              <ArrowUUpLeft size={14} weight="bold" /> 返回全部歌曲
            </button>
          ) : null}
          <button type="button" className="ty-queue-playlists" onClick={() => openPlaylistManager(false)}>
            <ListChecks size={15} /> 歌单 {playlists.length}
          </button>
        </div>
        {queue && queueInvalidCount > 0 ? (
          <p className="ty-sched-inline-warn ty-queue-scope-warn">
            <WarningCircle size={13} /> {queueInvalidCount} 个歌单条目已失效，已跳过。
          </p>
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
              {queueTracks.length === 0 ? (
                <li className="ty-empty">
                  <MusicNotes size={26} />
                  <span>{queue ? "当前队列暂无有效曲目" : "队列还没有曲目"}</span>
                </li>
              ) : null}
            </ol>
          </MobileScroll>
        </div>
      </BottomSheet>
    </div>
    </>
  );
}
