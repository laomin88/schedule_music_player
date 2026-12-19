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
  | null;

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

function SourceBadge({ kind, demo, label }: { kind: SourceKind; demo?: boolean; label?: string }) {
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

  const [tracks, setTracks] = useState<Track[]>(DEMO_TRACKS);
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
  const currentIndex = tracks.findIndex((t) => t.id === current?.id);
  const hasCurrentTrack = current.id !== "__empty__";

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
  }, []);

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
      if (tracks.length === 0) return;
      if (auto && playMode === "normal" && currentIndex === tracks.length - 1) {
        // Normal mode ends at the last track; the media has already ended.
        setPlaying(false);
        return;
      }
      if (auto && (playMode === "repeat-one" || tracks.length === 1)) {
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
      if (playMode === "shuffle" && tracks.length > 1) {
        // Pick a non-zero offset so the next track always differs from current.
        const offset = 1 + Math.floor(Math.random() * (tracks.length - 1));
        nextIndex = (currentIndex + offset) % tracks.length;
      } else {
        nextIndex = (currentIndex + 1) % tracks.length;
      }
      playTrack(tracks[nextIndex].id, true);
    },
    [tracks, currentIndex, playMode, playTrack, handlePlay],
  );

  const goPrev = useCallback(() => {
    if (tracks.length === 0) return;
    const prevIndex = (currentIndex - 1 + tracks.length) % tracks.length;
    playTrack(tracks[prevIndex].id, true);
  }, [currentIndex, tracks, playTrack]);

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
    (incoming: Track[]) => {
      if (incoming.length === 0) return;
      setTracks((prev) => [...prev, ...incoming]);
      setFilter("all");
      // User-added files start immediately; imported video defaults to 只听.
      setMode("listen");
      const first = incoming[0];
      if (first.id === currentIdRef.current) {
        void handlePlay();
      } else {
        playIntentRef.current = true;
        setCurrentId(first.id);
      }
      showToast(`已添加 ${incoming.length} 首`, first.title);
    },
    [handlePlay, showToast],
  );

  /**
   * Select one real baidu entry. Dedup is by session+fs_id inside the track id:
   * an existing track is reused through playTrack (same track restarts via
   * handlePlay), otherwise the record is appended and playTrack starts it.
   */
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
      playIntentRef.current = false;
      const fallback =
        tracksRefForError.current.find((t) => t.kind === "demo") ??
        tracksRefForError.current.find((t) => !ids.has(t.id)) ??
        null;
      setCurrentId(fallback ? fallback.id : "");
    }
  }, []);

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
            playIntentRef.current = true;
            el.src = result.url;
            el.load();
            el.addEventListener(
              "loadedmetadata",
              () => {
                try {
                  el.currentTime = at;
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
        setMode("listen");

        if (added.length > 0) {
          setSheet(null);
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
              playIntentRef.current = wasPlaying;
              el.src = currentReplaced.src;
              el.load();
              el.addEventListener(
                "loadedmetadata",
                () => {
                  try {
                    el.currentTime = at;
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
    [playTrack, showToast],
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
  }, [goNext, resetBaiduSession, showToast]);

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
    setTracks((prev) => {
      const idx = prev.findIndex((t) => t.id === id);
      const next = prev.filter((t) => t.id !== id);
      const removed = prev[idx];
      if (removed?.blobUrl) {
        URL.revokeObjectURL(removed.blobUrl);
        objectUrlsRef.current.delete(removed.blobUrl);
      }
      // Removing a sync-folder track also drops its persisted copy, so it does
      // not reappear after a refresh. The source file on disk is untouched.
      if (removed?.syncPath) {
        removedSyncPathsRef.current.add(removed.syncPath);
        void deleteSyncFolderFile(removed.syncPath);
      }
      setFavorites((fav) => {
        if (!fav.has(id)) return fav;
        const n = new Set(fav);
        n.delete(id);
        return n;
      });
      if (id === currentId) {
        if (next.length > 0) {
          setCurrentId(next[Math.min(idx, next.length - 1)].id);
        } else {
          // Queue emptied: stop the shared element and clear stale state.
          playIntentRef.current = false;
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
      return next;
    });
  };

  const openSheet = (name: SheetName) => {
    keyboard.hide();
    if (name === "output") void loadOutputs();
    setSheet(name);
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
      <BottomSheet open={sheet === "library"} onOpenChange={(o) => setSheet(o ? "library" : null)} title="媒体库" description="内置演示、本地文件、百度网盘与 HTTP 直链">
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

        <div className="ty-source-grid">
          <button type="button" className="ty-source-card" onClick={() => { setAddTab("local"); setSheet("add"); }}>
            <span className="ty-source-icon ty-source-local"><FolderOpen size={22} weight="fill" /></span>
            <span className="ty-source-name">本地文件</span>
            <span className="ty-source-desc">多选音视频</span>
          </button>
          <button type="button" className="ty-source-card" onClick={() => { setAddTab("baidu"); openSheet("add"); }}>
            <span className="ty-source-icon ty-source-baidu"><Cloud size={22} weight="fill" /></span>
            <span className="ty-source-name">百度网盘</span>
            <span className="ty-source-desc">缓存或导入</span>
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
                      <button type="button" className="ty-track-main" onClick={() => { playTrack(t.id); setSheet(null); }}>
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
          <Info size={13} /> 三首内置演示为本地样例与示意波形；本地临时文件刷新后需重新选择，导入的同步文件夹会保留副本。
        </p>
      </BottomSheet>

      {/* Add resource */}
      <BottomSheet open={sheet === "add"} onOpenChange={(o) => setSheet(o ? "add" : null)} title="添加音视频" description="视频默认只听，可随时切换画面">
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
          <div className="ty-add-panel ty-baidu-panel">
            <p className="ty-add-hint">移动端暂不支持本机网盘服务，可在电脑上使用「按需缓存」；已下载到本机的同步文件夹仍可导入。</p>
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
      <BottomSheet open={sheet === "more"} onOpenChange={(o) => setSheet(o ? "more" : null)} title="更多">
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
            <span className="ty-action-text"><strong>播放队列</strong><small>{tracks.length} 首作品</small></span>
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
            {current.syncPath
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
      <BottomSheet open={sheet === "timer"} onOpenChange={(o) => setSheet(o ? "timer" : null)} title="定时关闭" description={timerRemain !== null ? `剩余 ${formatTime(timerRemain)}` : "到时间后自动暂停播放"}>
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
      <BottomSheet open={sheet === "queue"} onOpenChange={(o) => setSheet(o ? "queue" : null)} title="播放队列" description={`${tracks.length} 首 · ${PLAY_MODE_LABELS[playMode]}`}>
        <div className="ty-list-shell ty-queue-shell">
          <MobileScroll className="ty-sheet-scroll">
            <ol className="ty-queue-list">
              {tracks.map((t, i) => {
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

