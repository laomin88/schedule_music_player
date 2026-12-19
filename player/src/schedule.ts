/**
 * Pure scheduling / persistence helpers for the timer feature.
 *
 * Everything here is local-calendar based and intentionally UI-free. The
 * persisted payload never contains media URLs, file paths or credentials:
 * a track target only stores its opaque id and display title.
 */

export const SCHEDULE_STORE_KEY = "ty-play-schedule-v1";
export const SCHEDULE_STORE_VERSION = 1;

export type ScheduleRepeat = "once" | "daily" | "weekdays" | "weekends" | "custom";

export type ScheduleAction =
  | "play-current"
  | "play-track"
  | "play-playlist"
  | "pause"
  | "prev"
  | "next";

export const SCHEDULE_ACTIONS: { value: ScheduleAction; label: string }[] = [
  { value: "play-current", label: "播放当前曲目" },
  { value: "play-track", label: "播放指定曲目" },
  { value: "play-playlist", label: "播放歌单" },
  { value: "pause", label: "暂停播放" },
  { value: "prev", label: "上一首" },
  { value: "next", label: "下一首" },
];

export const SCHEDULE_ACTION_LABELS: Record<ScheduleAction, string> = {
  "play-current": "播放当前曲目",
  "play-track": "播放指定曲目",
  "play-playlist": "播放歌单",
  pause: "暂停播放",
  prev: "上一首",
  next: "下一首",
};

/** Only the three play actions own a playback time limit. */
export function isPlayAction(action: ScheduleAction): boolean {
  return action === "play-current" || action === "play-track" || action === "play-playlist";
}

export interface ScheduleTargetCurrent {
  kind: "current";
}

export interface ScheduleTargetTrack {
  kind: "track";
  /** Opaque queue id. Empty after reload means the target must be reselected. */
  trackId: string;
  trackTitle?: string;
}

export interface ScheduleTargetPlaylist {
  kind: "playlist";
  /** Stable local playlist id; empty means the playlist must be reselected. */
  playlistId: string;
  playlistName?: string;
}

export type ScheduleTarget = ScheduleTargetCurrent | ScheduleTargetTrack | ScheduleTargetPlaylist;

export interface PlaySchedule {
  id: string;
  hour: number;
  minute: number;
  repeat: ScheduleRepeat;
  /** Local YYYY-MM-DD, only for `once`. */
  date?: string;
  /** Local weekday numbers (0 = Sunday), only for `custom`. */
  weekdays?: number[];
  /**
   * Optional for compatibility with schedules persisted before actions existed;
   * when absent it is inferred from `target` (current/track).
   */
  action?: ScheduleAction;
  target: ScheduleTarget;
  /** Playback limit for the run this schedule starts; null = unlimited. */
  durationMinutes: number | null;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface SleepTimer {
  deadline: number;
  presetMinutes: number;
}

export interface ScheduleStore {
  version: number;
  schedules: PlaySchedule[];
  /** schedule id -> local date key that has already been consumed. */
  fired: Record<string, string>;
  sleep: SleepTimer | null;
}

export interface ScheduleDraft {
  hour: number;
  minute: number;
  repeat: ScheduleRepeat;
  date: string;
  weekdays: number[];
  action: ScheduleAction;
  trackId: string;
  trackTitle?: string;
  playlistId: string;
  playlistName?: string;
  durationMinutes: number | null;
}

export interface DueOccurrence {
  schedule: PlaySchedule;
  at: number;
  key: string;
}

export interface MissedOccurrence {
  schedule: PlaySchedule;
  key: string;
}

export const REPEAT_OPTIONS: { value: ScheduleRepeat; label: string }[] = [
  { value: "once", label: "单次" },
  { value: "daily", label: "每天" },
  { value: "weekdays", label: "工作日" },
  { value: "weekends", label: "周末" },
  { value: "custom", label: "自选" },
];

export const WEEKDAY_LABELS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

const DEFAULT_WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0];

export function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** Local calendar key (not UTC) so day dedupe follows the device clock. */
export function localDateKey(input: Date | number): string {
  const d = typeof input === "number" ? new Date(input) : input;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function parseDateKey(key: string): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const probe = new Date(year, month, day);
  if (probe.getFullYear() !== year || probe.getMonth() !== month || probe.getDate() !== day) return null;
  return { year, month, day };
}

export function dateAtLocal(key: string, hour: number, minute: number): Date | null {
  const parsed = parseDateKey(key);
  if (!parsed) return null;
  return new Date(parsed.year, parsed.month, parsed.day, hour, minute, 0, 0);
}

/** Future dates offered by the once editor (device-local calendar). */
export function buildDateOptions(from: number, days = 60): { value: string; label: string }[] {
  const start = new Date(from);
  const out: { value: string; label: string }[] = [];
  for (let i = 0; i < days; i += 1) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    out.push({
      value: localDateKey(d),
      label: `${d.getMonth() + 1}月${d.getDate()}日 ${WEEKDAY_LABELS[d.getDay()]}`,
    });
  }
  return out;
}

export function repeatLabel(schedule: Pick<PlaySchedule, "repeat" | "weekdays">): string {
  switch (schedule.repeat) {
    case "once":
      return "单次";
    case "daily":
      return "每天";
    case "weekdays":
      return "工作日";
    case "weekends":
      return "周末";
    case "custom": {
      const days = DEFAULT_WEEKDAY_ORDER.filter((d) => schedule.weekdays?.includes(d)).map(
        (d) => WEEKDAY_LABELS[d],
      );
      return days.length > 0 ? days.join("、") : "自选星期";
    }
    default:
      return "";
  }
}

function occurrenceOnDay(schedule: PlaySchedule, day: Date): Date | null {
  const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), schedule.hour, schedule.minute, 0, 0);
  const dow = at.getDay();
  switch (schedule.repeat) {
    case "once":
      return schedule.date === localDateKey(at) ? at : null;
    case "daily":
      return at;
    case "weekdays":
      return dow >= 1 && dow <= 5 ? at : null;
    case "weekends":
      return dow === 0 || dow === 6 ? at : null;
    case "custom":
      return schedule.weekdays?.includes(dow) ? at : null;
    default:
      return null;
  }
}

/** First occurrence strictly after `from`, or null (past one-shot). */
export function nextOccurrence(schedule: PlaySchedule, from: number): number | null {
  if (!schedule.enabled) return null;
  if (schedule.repeat === "once") {
    const at = dateAtLocal(schedule.date ?? "", schedule.hour, schedule.minute);
    return at && at.getTime() > from ? at.getTime() : null;
  }
  const start = new Date(from);
  for (let offset = 0; offset <= 7; offset += 1) {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset);
    const at = occurrenceOnDay(schedule, day);
    if (at && at.getTime() > from) return at.getTime();
  }
  return null;
}

/** Latest occurrence at or before `at`, used for dedupe and catch-up. */
export function previousOccurrence(schedule: PlaySchedule, at: number): number | null {
  if (schedule.repeat === "once") {
    const occurrence = dateAtLocal(schedule.date ?? "", schedule.hour, schedule.minute);
    return occurrence && occurrence.getTime() <= at ? occurrence.getTime() : null;
  }
  const end = new Date(at);
  for (let offset = 0; offset <= 7; offset += 1) {
    const day = new Date(end.getFullYear(), end.getMonth(), end.getDate() - offset);
    const occurrence = occurrenceOnDay(schedule, day);
    if (occurrence && occurrence.getTime() <= at) return occurrence.getTime();
  }
  return null;
}

/**
 * Split schedules into what should fire now and what was missed while the
 * page was stalled/asleep. Plays are only caught up within the most recent
 * 60 seconds; older slots are consumed and skipped.
 */
export function occurrenceKey(_schedule: PlaySchedule, at: number): string {
  // One consumed entry per local day: a plan must never play twice that day.
  return localDateKey(at);
}

export function collectDue(
  schedules: PlaySchedule[],
  fired: Record<string, string>,
  now: number,
  catchUpMs = 60_000,
): { due: DueOccurrence[]; missed: MissedOccurrence[] } {
  const due: DueOccurrence[] = [];
  const missed: MissedOccurrence[] = [];
  schedules.forEach((schedule) => {
    if (!schedule.enabled) return;
    const at = previousOccurrence(schedule, now);
    if (at === null) return;
    // Occurrences at or before the last create/edit/enable moment were already
    // in the past when the schedule changed: never catch them up or play them,
    // so adding a plan at (or just after) its time does not fire immediately.
    if (at <= Math.max(schedule.createdAt, schedule.updatedAt)) return;
    const key = occurrenceKey(schedule, at);
    if (fired[schedule.id] === key) return;
    if (now - at <= catchUpMs) due.push({ schedule, at, key });
    else missed.push({ schedule, key });
  });
  return { due, missed };
}

export function isTrackTargetMissing(schedule: PlaySchedule, trackIds: Set<string>): boolean {
  return schedule.target.kind === "track" && !trackIds.has(schedule.target.trackId);
}

/** Action of a persisted schedule, inferring the legacy current/track shape. */
export function scheduleActionOf(schedule: Pick<PlaySchedule, "action" | "target">): ScheduleAction {
  if (schedule.action) return schedule.action;
  if (schedule.target.kind === "track") return "play-track";
  if (schedule.target.kind === "playlist") return "play-playlist";
  return "play-current";
}

export function makeDefaultDraft(
  from: number,
  track?: { id: string; title: string; artist: string } | null,
): ScheduleDraft {
  const d = new Date(from + 10 * 60_000);
  d.setSeconds(0, 0);
  const hour = d.getHours();
  const minute = d.getMinutes();
  // `d` is already the intended wall-clock time; adding 24h would be wrong
  // across DST changes, so take the calendar date straight from it.
  const date = localDateKey(d);
  return {
    hour,
    minute,
    repeat: "once",
    date,
    weekdays: [1, 2, 3, 4, 5],
    action: "play-current",
    trackId: track?.id ?? "",
    trackTitle: track ? `${track.title} · ${track.artist}` : "",
    playlistId: "",
    playlistName: "",
    durationMinutes: null,
  };
}

export function scheduleToDraft(schedule: PlaySchedule): ScheduleDraft {
  const action = scheduleActionOf(schedule);
  return {
    hour: schedule.hour,
    minute: schedule.minute,
    repeat: schedule.repeat,
    date: schedule.date ?? "",
    weekdays: schedule.weekdays ? [...schedule.weekdays] : [],
    action,
    trackId: schedule.target.kind === "track" ? schedule.target.trackId : "",
    trackTitle: schedule.target.kind === "track" ? schedule.target.trackTitle : undefined,
    playlistId: schedule.target.kind === "playlist" ? schedule.target.playlistId : "",
    playlistName:
      schedule.target.kind === "playlist" ? schedule.target.playlistName : undefined,
    durationMinutes: schedule.durationMinutes,
  };
}

export function draftToSchedule(
  draft: ScheduleDraft,
  base: { id: string; createdAt: number; enabled: boolean; updatedAt: number },
): PlaySchedule {
  const action = draft.action;
  let target: ScheduleTarget;
  if (action === "play-track") {
    target = { kind: "track", trackId: draft.trackId, trackTitle: draft.trackTitle };
  } else if (action === "play-playlist") {
    target = {
      kind: "playlist",
      playlistId: draft.playlistId,
      playlistName: draft.playlistName,
    };
  } else {
    target = { kind: "current" };
  }
  return {
    id: base.id,
    hour: draft.hour,
    minute: draft.minute,
    repeat: draft.repeat,
    date: draft.repeat === "once" ? draft.date : undefined,
    weekdays: draft.repeat === "custom" ? [...draft.weekdays].sort((a, b) => a - b) : undefined,
    action,
    target,
    // Inactive action fields never leak into the saved payload.
    durationMinutes: isPlayAction(action) ? draft.durationMinutes : null,
    enabled: base.enabled,
    createdAt: base.createdAt,
    updatedAt: base.updatedAt,
  };
}

export function validateDraft(
  draft: ScheduleDraft,
  now: number,
  opts?: { trackExists?: boolean; playlistExists?: boolean; playlistHasTracks?: boolean },
): string[] {
  const errors: string[] = [];
  if (!Number.isInteger(draft.hour) || draft.hour < 0 || draft.hour > 23) {
    errors.push("请选择小时。");
  }
  if (!Number.isInteger(draft.minute) || draft.minute < 0 || draft.minute > 59) {
    errors.push("请选择分钟。");
  }
  if (draft.repeat === "once") {
    if (!draft.date) {
      errors.push("请选择单次任务的日期。");
    } else {
      const at = dateAtLocal(draft.date, draft.hour, draft.minute);
      if (!at) errors.push("日期无效，请重新选择。");
      else if (at.getTime() <= now) errors.push("请选择未来的日期与时间。");
    }
  }
  if (draft.repeat === "custom" && draft.weekdays.length === 0) {
    errors.push("请至少选择一个星期。");
  }
  if (draft.action === "play-track") {
    if (!draft.trackId) errors.push("请选择任务要播放的曲目。");
    else if (opts?.trackExists === false) errors.push("目标曲目已不在队列，请重新选择。");
  } else if (draft.action === "play-playlist") {
    if (!draft.playlistId) errors.push("请选择要播放的歌单。");
    else if (opts?.playlistExists === false) errors.push("歌单已不存在，请重新选择。");
    else if (opts?.playlistHasTracks === false) errors.push("该歌单还没有可播放的曲目。");
  }
  if (isPlayAction(draft.action) && draft.durationMinutes !== null) {
    if (
      !Number.isInteger(draft.durationMinutes) ||
      draft.durationMinutes < 1 ||
      draft.durationMinutes > 1440
    ) {
      errors.push("播放时长需在 1 至 1440 分钟之间。");
    }
  }
  return errors;
}

export function createScheduleId(): string {
  return `sched-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function emptyScheduleStore(): ScheduleStore {
  return { version: SCHEDULE_STORE_VERSION, schedules: [], fired: {}, sleep: null };
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Bundled demo tracks whose ids are stable across reloads (no credentials). */
const DEMO_TRACK_IDS = new Set(["demo-evening", "demo-tide", "demo-garden"]);
/** Finite fallback when a persisted duration limit cannot be understood. */
const DEFAULT_DURATION_MINUTES = 30;

function sanitizeSchedule(raw: unknown): PlaySchedule | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const id = typeof value.id === "string" && value.id ? value.id : "";
  if (!id) return null;
  const hour = asNumber(value.hour, -1);
  const minute = asNumber(value.minute, -1);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;
  const repeat =
    value.repeat === "once" ||
    value.repeat === "daily" ||
    value.repeat === "weekdays" ||
    value.repeat === "weekends" ||
    value.repeat === "custom"
      ? (value.repeat as ScheduleRepeat)
      : null;
  if (!repeat) return null;

  const date = repeat === "once" && typeof value.date === "string" ? value.date : undefined;
  if (repeat === "once" && (!date || !parseDateKey(date))) return null;

  let weekdays: number[] | undefined;
  if (repeat === "custom") {
    const rawDays = Array.isArray(value.weekdays) ? value.weekdays : [];
    weekdays = Array.from(
      new Set(
        rawDays.filter(
          (day): day is number => typeof day === "number" && Number.isInteger(day) && day >= 0 && day <= 6,
        ),
      ),
    );
    if (weekdays.length === 0) return null;
  }

  const rawTarget = value.target as Record<string, unknown> | undefined;
  let target: ScheduleTarget;
  if (rawTarget && rawTarget.kind === "current") {
    target = { kind: "current" };
  } else if (rawTarget && rawTarget.kind === "track") {
    const rawId = typeof rawTarget.trackId === "string" ? rawTarget.trackId : "";
    const demo = DEMO_TRACK_IDS.has(rawId);
    target = {
      kind: "track",
      // Only the bundled demo ids are meaningful after a reload; anything
      // else (session ids, URLs, paths) becomes "needs reselecting".
      trackId: demo ? rawId : "",
      trackTitle:
        demo && typeof rawTarget.trackTitle === "string"
          ? rawTarget.trackTitle.slice(0, 200)
          : undefined,
    };
  } else if (rawTarget && rawTarget.kind === "playlist") {
    const rawId = typeof rawTarget.playlistId === "string" ? rawTarget.playlistId : "";
    target = {
      kind: "playlist",
      // Playlist ids are local and stable; free text/URLs are not.
      playlistId: /^[A-Za-z0-9_-]{1,80}$/.test(rawId) ? rawId : "",
      playlistName:
        typeof rawTarget.playlistName === "string"
          ? rawTarget.playlistName.slice(0, 120)
          : undefined,
    };
  } else {
    // A corrupted/unknown target must not silently become "current track".
    return null;
  }

  const action =
    value.action === "play-current" ||
    value.action === "play-track" ||
    value.action === "play-playlist" ||
    value.action === "pause" ||
    value.action === "prev" ||
    value.action === "next"
      ? (value.action as ScheduleAction)
      : target.kind === "track"
        ? "play-track"
        : target.kind === "playlist"
          ? "play-playlist"
          : "play-current";

  // Keep the action and target consistent; invalid combinations are dropped
  // rather than executing a different action than the user saved.
  if (action === "play-track" && target.kind !== "track") return null;
  if (action === "play-playlist" && target.kind !== "playlist") return null;
  if (action !== "play-track" && action !== "play-playlist") {
    target = { kind: "current" };
  }

  // `null` is a deliberate "unlimited" choice. Anything else must be a strict
  // integer minute count; when it is unreadable, fall back to a finite limit
  // instead of playing forever. Actions without a run do not own a limit.
  let durationMinutes: number | null;
  if (!isPlayAction(action)) {
    durationMinutes = null;
  } else if (value.durationMinutes === null) {
    durationMinutes = null;
  } else if (
    typeof value.durationMinutes === "number" &&
    Number.isInteger(value.durationMinutes) &&
    value.durationMinutes >= 1 &&
    value.durationMinutes <= 1440
  ) {
    durationMinutes = value.durationMinutes;
  } else {
    durationMinutes = DEFAULT_DURATION_MINUTES;
  }

  const createdAt = asNumber(value.createdAt, Date.now());
  const updatedAt = asNumber(value.updatedAt, createdAt);
  return {
    id,
    hour,
    minute,
    repeat,
    date,
    weekdays,
    action,
    target,
    durationMinutes,
    // Only an explicit boolean `true` re-enables a persisted schedule; damaged
    // payloads stay off rather than unexpectedly starting playback.
    enabled: value.enabled === true,
    createdAt,
    updatedAt,
  };
}

function sanitizeSleep(raw: unknown): SleepTimer | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const deadline = asNumber(value.deadline, 0);
  if (!Number.isFinite(deadline) || deadline <= 0) return null;
  const preset = asNumber(value.presetMinutes, 0);
  return {
    deadline,
    presetMinutes: preset >= 1 && preset <= 1440 ? Math.round(preset) : 30,
  };
}

export function sanitizeStore(raw: unknown): ScheduleStore {
  if (!raw || typeof raw !== "object") return emptyScheduleStore();
  const value = raw as Record<string, unknown>;
  if (value.version !== SCHEDULE_STORE_VERSION || !Array.isArray(value.schedules)) {
    return emptyScheduleStore();
  }
  const schedules = value.schedules
    .map(sanitizeSchedule)
    .filter((schedule): schedule is PlaySchedule => schedule !== null);
  const fired: Record<string, string> = {};
  if (value.fired && typeof value.fired === "object") {
    Object.entries(value.fired as Record<string, unknown>).forEach(([key, day]) => {
      if (typeof day === "string" && /^\d{4}-\d{2}-\d{2}(@\d{2}:\d{2})?$/.test(day)) fired[key] = day;
    });
  }
  return {
    version: SCHEDULE_STORE_VERSION,
    schedules,
    fired,
    sleep: sanitizeSleep(value.sleep),
  };
}

/**
 * Persistable form of a target. Session ids, file paths, temporary URLs and
 * links must never reach localStorage: only the bundled demo ids survive, and
 * every other track keeps just the "reselect required" semantics (empty id).
 */
function serializeTarget(target: ScheduleTarget): ScheduleTarget {
  if (target.kind === "playlist") {
    return {
      kind: "playlist",
      playlistId: /^[A-Za-z0-9_-]{1,80}$/.test(target.playlistId) ? target.playlistId : "",
      playlistName: target.playlistName,
    };
  }
  if (target.kind !== "track") return { kind: "current" };
  if (!DEMO_TRACK_IDS.has(target.trackId)) {
    return { kind: "track", trackId: "" };
  }
  return { kind: "track", trackId: target.trackId, trackTitle: target.trackTitle };
}

/** Strip credential-bearing or ephemeral fields before writing to localStorage. */
function serializeStore(store: ScheduleStore): ScheduleStore {
  return {
    version: SCHEDULE_STORE_VERSION,
    schedules: store.schedules.map((schedule) => ({
      id: schedule.id,
      hour: schedule.hour,
      minute: schedule.minute,
      repeat: schedule.repeat,
      date: schedule.repeat === "once" ? schedule.date : undefined,
      weekdays: schedule.repeat === "custom" ? schedule.weekdays : undefined,
      action: scheduleActionOf(schedule),
      target: serializeTarget(schedule.target),
      durationMinutes: schedule.durationMinutes,
      enabled: schedule.enabled === true,
      createdAt: schedule.createdAt,
      updatedAt: schedule.updatedAt,
    })),
    fired: { ...store.fired },
    sleep: store.sleep
      ? { deadline: store.sleep.deadline, presetMinutes: store.sleep.presetMinutes }
      : null,
  };
}

export function loadScheduleStore(): ScheduleStore {
  if (typeof window === "undefined") return emptyScheduleStore();
  try {
    const raw = window.localStorage.getItem(SCHEDULE_STORE_KEY);
    if (!raw) return emptyScheduleStore();
    return sanitizeStore(JSON.parse(raw));
  } catch {
    return emptyScheduleStore();
  }
}

export function saveScheduleStore(store: ScheduleStore): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SCHEDULE_STORE_KEY, JSON.stringify(serializeStore(store)));
  } catch {
    /* Storage may be full or blocked (private mode); the session still works. */
  }
}
