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
  FolderSimple,
  MagnifyingGlass,
} from "@phosphor-icons/react";
import {
  BottomSheet,
  KeyboardInput,
  MobileScroll,
  useKeyboard,
  useMobileDevice,
} from "./mobile";

/* ---------------------------------- types --------------------------------- */

type SourceKind = "demo" | "local" | "baidu" | "http";
type Mode = "listen" | "video";
type PlayMode = "normal" | "shuffle" | "repeat-one";
const PLAY_MODE_ORDER: PlayMode[] = ["normal", "shuffle", "repeat-one"];
const PLAY_MODE_LABELS: Record<PlayMode, string> = {
  normal: "正常播放",
  shuffle: "随机播放",
  "repeat-one": "单曲循环",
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
  demo?: boolean;
  blobUrl?: string;
  sizeLabel?: string;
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
    sourceLabel: "百度网盘",
    kind: "baidu",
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
    sourceLabel: "百度网盘",
    kind: "baidu",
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
    sourceLabel: "百度网盘",
    kind: "baidu",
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
  return (
    <span className={`ty-badge ty-badge-baidu${demo ? " ty-badge-demo" : ""}`}>
      <Cloud size={11} weight="fill" /> 百度网盘{demo ? " · 演示" : ""}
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
  const [baiduFolderOpen, setBaiduFolderOpen] = useState(false);
  const [timerMin, setTimerMin] = useState<number | null>(null);
  const [timerEndsAt, setTimerEndsAt] = useState<number | null>(null);
  const [timerRemain, setTimerRemain] = useState<number | null>(null);
  const [audioOutputs, setAudioOutputs] = useState<MediaDeviceInfo[]>([]);
  const [outputId, setOutputId] = useState("default");
  const [outputHint, setOutputHint] = useState("");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastData | null>(null);

  const audioRef = useRef<HTMLVideoElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const objectUrlsRef = useRef<Set<string>>(new Set());
  const toastTimerRef = useRef<number | null>(null);
  const endAtRef = useRef<number | null>(null);
  const playIntentRef = useRef(false);
  const currentIdRef = useRef(currentId);
  currentIdRef.current = currentId;
  const initialSeekPendingRef = useRef(true);

  const current = useMemo(
    () => tracks.find((t) => t.id === currentId) ?? tracks[0],
    [tracks, currentId],
  );
  const currentIndex = tracks.findIndex((t) => t.id === current?.id);

  const showToast = useCallback(
    (title: string, description?: string, actions?: ToastData["actions"], modeHint = false) => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      setToast({ id: Date.now(), title, description, actions, modeHint });
      toastTimerRef.current = window.setTimeout(() => setToast(null), modeHint ? 1300 : 3600);
    },
    [],
  );

  /* ------------------------------ media wiring ----------------------------- */

  // One persistent playsInline media element: switching 只听/视频 never reloads.
  useEffect(() => {
    const el = audioRef.current;
    if (!el || !current) return;
    setLoadError(null);
    setPlaying(false);
    setTime(0);
    setDuration(current.duration || 0);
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
    (incoming: Track[], options?: { autoplayFirst?: boolean }) => {
      if (incoming.length === 0) return;
      setTracks((prev) => {
        const merged = [...prev, ...incoming];
        return merged;
      });
      setFilter("all");
      if (options?.autoplayFirst !== false) {
        // User-added files start immediately; imported video defaults to 只听.
        setMode("listen");
        if (incoming[0].id === currentIdRef.current) {
          void handlePlay();
        } else {
          playIntentRef.current = true;
          setCurrentId(incoming[0].id);
        }
        showToast(`已添加 ${incoming.length} 首`, incoming[0].title);
      }
    },
    [showToast],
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
    showToast("已加入演示样例", sample.title);
  };

  /* ------------------------------ output devices --------------------------- */

  const loadOutputs = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) {
      setOutputHint("当前环境不支持枚举输出设备，可使用系统音频输出选择。");
      return;
    }
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const outs = devices.filter((d) => d.kind === "audiooutput");
      setAudioOutputs(outs);
      if (outs.length === 0) {
        setOutputHint("未发现可切换的音频输出设备，将使用系统默认输出。");
      } else {
        setOutputHint("");
      }
    } catch {
      setOutputHint("浏览器未授权设备信息，可在系统声音设置中切换输出。");
    }
  }, []);

  const chooseOutput = async (id: string) => {
    setOutputId(id);
    const el = audioRef.current as (HTMLVideoElement & { setSinkId?: (id: string) => Promise<void> }) | null;
    if (el?.setSinkId) {
      try {
        await el.setSinkId(id);
        showToast(id === "default" ? "已使用系统默认输出" : "已切换音频输出");
      } catch {
        setOutputHint("该浏览器或设备不支持指定输出，已保持系统默认。");
      }
    } else {
      setOutputHint("此浏览器不支持网页内切换输出设备，请使用系统声音设置。");
    }
  };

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
  }, [goNext]);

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
      if (id === currentId && next.length > 0) {
        setCurrentId(next[Math.min(idx, next.length - 1)].id);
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
          aria-label={current.kind === "local" || current.kind === "http" ? "查看曲目详情" : "查看演示目录"}
          style={{ cursor: "pointer" }}
          onClick={() => {
            if (current.kind === "local" || current.kind === "http") {
              setSheet("details");
            } else {
              setAddTab("baidu");
              setBaiduFolderOpen(true);
              setSheet("add");
            }
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              if (current.kind === "local" || current.kind === "http") setSheet("details");
              else {
                setAddTab("baidu");
                setBaiduFolderOpen(true);
                setSheet("add");
              }
            }
          }}
        >
          {current.kind === "local" || current.kind === "http" ? (
            <>
              {current.kind === "local" ? (
                <HardDrive size={19} weight="fill" className="ty-sub-cloud" />
              ) : (
                <LinkSimple size={19} weight="bold" className="ty-sub-cloud" />
              )}
              <span>{current.sourceLabel}</span>
            </>
          ) : (
            <>
              <span>{current.artist}</span>
              <span className="ty-dot">·</span>
              <Cloud size={19} weight="regular" className="ty-sub-cloud" />
              <span>{current.sourceLabel}</span>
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
            ) : (
              <RepeatOnce size={27} weight="regular" />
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
          <button type="button" className="ty-secondary-btn" onClick={() => openSheet("output")}>
            <span className="ty-secondary-icon">
              <SpeakerHigh size={27} weight="regular" />
            </span>
            <span className="ty-secondary-label">音频输出</span>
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
      <BottomSheet open={sheet === "library"} onOpenChange={(o) => setSheet(o ? "library" : null)} title="媒体库" description="本地文件、百度网盘演示目录与 HTTP 直链">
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
          <button type="button" className="ty-source-card" onClick={() => { setAddTab("baidu"); setSheet("add"); }}>
            <span className="ty-source-icon ty-source-baidu"><Cloud size={22} weight="fill" /></span>
            <span className="ty-source-name">百度网盘</span>
            <span className="ty-source-desc">示例目录 · 演示</span>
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
                      {t.kind === "local" ? (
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
          <Info size={13} /> 内置三首为演示音视频与示意波形。文件只在本机播放，刷新后需重新选择。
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

        {addTab === "baidu" ? (
          <div className="ty-add-panel">
            <div className="ty-demo-banner">
              <Cloud size={18} weight="fill" />
              <div>
                <strong>百度网盘资源面板 · 演示</strong>
                <p>未连接百度网盘账号，以下为内置示例目录与样例。</p>
              </div>
            </div>
            <button type="button" className="ty-folder-row" onClick={() => setBaiduFolderOpen((v) => !v)} aria-expanded={baiduFolderOpen}>
              <FolderSimple size={20} weight="fill" />
              <span className="ty-folder-name">示例目录 / 岛屿乐队 · 现场集</span>
              <CaretRight size={17} weight="bold" className={baiduFolderOpen ? "is-open" : ""} />
            </button>
            {baiduFolderOpen ? (
              <ul className="ty-sample-list">
                {DEMO_TRACKS.map((t) => (
                  <li key={t.id}>
                    <button type="button" className="ty-sample-row" onClick={() => addBaiduSample(t)}>
                      <TrackThumb track={t} size={42} />
                      <span className="ty-track-meta">
                        <span className="ty-track-title">{t.title}</span>
                        <span className="ty-track-sub">{t.artist} · {formatTime(t.duration)} · 演示</span>
                      </span>
                      <span className="ty-add-mini"><Plus size={16} weight="bold" /></span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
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
              <p className="ty-add-hint"><LinkSimple size={14} /> 仅支持可直接访问的 HTTP(S) 音视频地址，不支持网盘分享页。</p>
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
            <span className="ty-action-text"><strong>添加资源</strong><small>本地文件、百度网盘示例或 HTTP 直链</small></span>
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
            <div><strong>内置演示内容</strong><p>当前播放的是内置样例，未连接百度网盘账号。</p></div>
          </div>
        ) : null}
        {current.sizeLabel ? <p className="ty-sheet-note">文件大小：{current.sizeLabel}。文件只在本机播放，刷新后需重新选择。</p> : null}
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
      <BottomSheet open={sheet === "output"} onOpenChange={(o) => setSheet(o ? "output" : null)} title="音频输出" description="按浏览器能力选择设备，或使用系统输出">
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
        <div className="ty-speed-list">
          <button type="button" className={`ty-speed-row${outputId === "default" ? " is-active" : ""}`} onClick={() => void chooseOutput("default")}>
            <SpeakerHigh size={19} />
            <span>系统默认输出</span>
            {outputId === "default" ? <Check size={18} weight="bold" /> : null}
          </button>
          {audioOutputs.map((d, i) => (
            <button
              key={d.deviceId || i}
              type="button"
              className={`ty-speed-row${outputId === d.deviceId ? " is-active" : ""}`}
              onClick={() => void chooseOutput(d.deviceId)}
            >
              <HardDrive size={18} />
              <span>{d.label || `输出设备 ${i + 1}`}</span>
              {outputId === d.deviceId ? <Check size={18} weight="bold" /> : null}
            </button>
          ))}
        </div>
        {outputHint ? <p className="ty-sheet-note"><Info size={13} /> {outputHint}</p> : null}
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

