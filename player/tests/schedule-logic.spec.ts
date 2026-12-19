import { expect, test } from "@playwright/test";
import {
  collectDue,
  localDateKey,
  nextOccurrence,
  sanitizeStore,
  SCHEDULE_STORE_VERSION,
  type PlaySchedule,
} from "../src/schedule";

/** Local wall-clock timestamp; every fixture below stays in the same fixed week. */
const at = (month: number, day: number, hour: number, minute: number, second = 0) =>
  new Date(2026, month - 1, day, hour, minute, second, 0).getTime();

function schedule(overrides: Partial<PlaySchedule> = {}): PlaySchedule {
  const created = at(12, 1, 0, 0);
  return {
    id: "s1",
    hour: 10,
    minute: 30,
    repeat: "daily",
    target: { kind: "current" },
    durationMinutes: null,
    enabled: true,
    createdAt: created,
    updatedAt: created,
    ...overrides,
  };
}

test("工作日从周五跨到周一，跳过周末", () => {
  const s = schedule({ repeat: "weekdays", hour: 8, minute: 0 });
  const friday = at(12, 18, 8, 0);
  expect(nextOccurrence(s, at(12, 18, 7, 59))).toBe(friday);
  expect(nextOccurrence(s, friday)).toBe(at(12, 21, 8, 0));
});
test("周末包含周六周日并在周一让位", () => {
  const s = schedule({ repeat: "weekends", hour: 9, minute: 0 });
  expect(nextOccurrence(s, at(12, 18, 23, 0))).toBe(at(12, 19, 9, 0));
  expect(nextOccurrence(s, at(12, 20, 9, 0))).toBe(at(12, 26, 9, 0));
});
test("自选星期按周循环", () => {
  const s = schedule({ repeat: "custom", weekdays: [1, 3], hour: 7, minute: 15 });
  expect(nextOccurrence(s, at(12, 16, 7, 15))).toBe(at(12, 21, 7, 15));
});
test("单次日期只在未来触发，无效日期安全返回 null", () => {
  const s = schedule({ repeat: "once", date: "2026-12-25", hour: 20, minute: 5 });
  expect(nextOccurrence(s, at(12, 24, 0, 0))).toBe(at(12, 25, 20, 5));
  expect(nextOccurrence(s, at(12, 25, 20, 5))).toBeNull();
  expect(nextOccurrence(schedule({ repeat: "once", date: "2026-02-30" }), at(12, 1, 0, 0))).toBeNull();
  expect(nextOccurrence(schedule({ enabled: false }), at(12, 1, 0, 0))).toBeNull();
});
test("已记录的日期不再重复执行", () => {
  const s = schedule();
  const now = at(12, 18, 10, 30, 20);
  expect(collectDue([s], {}, now).due).toHaveLength(1);
  const fired = { [s.id]: localDateKey(now) };
  expect(collectDue([s], fired, now).due).toHaveLength(0);
  expect(collectDue([s], fired, now).missed).toHaveLength(0);
});
test("错过超过 60 秒只记为 missed，边界内仍可补播", () => {
  const s = schedule();
  const late = collectDue([s], {}, at(12, 18, 10, 32, 0));
  expect(late.due).toHaveLength(0);
  expect(late.missed).toEqual([{ schedule: s, key: "2026-12-18" }]);
  expect(collectDue([s], {}, at(12, 18, 10, 31, 0)).due).toHaveLength(1);
});
test("存储损坏或字段无效时安全降级", () => {
  const empty = { version: SCHEDULE_STORE_VERSION, schedules: [], fired: {}, sleep: null };
  expect(sanitizeStore("broken")).toEqual(empty);
  expect(sanitizeStore(null)).toEqual(empty);
  expect(sanitizeStore({ version: 99, schedules: [] })).toEqual(empty);

  const cleaned = sanitizeStore({
    version: 1,
    schedules: [
      { id: "s1", hour: 9, minute: 0, repeat: "daily", target: { kind: "current" }, enabled: false },
      { id: "bad-hour", hour: 25, minute: 0, repeat: "daily", target: { kind: "current" } },
      { id: "bad-once", hour: 9, minute: 0, repeat: "once", date: "2026-13-01", target: { kind: "current" } },
      { id: "no-days", hour: 9, minute: 0, repeat: "custom", weekdays: [], target: { kind: "current" } },
    ],
    fired: { s1: "not-a-date", s2: "2026-12-19" },
    sleep: { deadline: "nope", presetMinutes: 999 },
  });
  expect(cleaned.schedules.map((entry) => entry.id)).toEqual(["s1"]);
  expect(cleaned.fired).toEqual({ s2: "2026-12-19" });
  expect(cleaned.sleep).toBeNull();
});
test("回归：创建时已晚于当天计划时间，当次不可执行且下一次为明天", () => {
  const now = at(12, 18, 10, 30, 20);
  const fresh = schedule({ createdAt: now, updatedAt: now });
  const first = collectDue([fresh], {}, now);
  expect(first.due).toEqual([]);
  expect(first.missed).toEqual([]);
  expect(nextOccurrence(fresh, now)).toBe(at(12, 19, 10, 30, 0));
});
test("回归：重新启用时 updatedAt 晚于当天计划时间，不补播启用前的事件", () => {
  const now = at(12, 18, 10, 30, 20);
  const revived = schedule({ createdAt: at(12, 1, 0, 0), updatedAt: now });
  const later = at(12, 18, 10, 30, 40);
  const result = collectDue([revived], {}, later);
  expect(result.due).toEqual([]);
  expect(result.missed).toEqual([]);
  expect(nextOccurrence(revived, later)).toBe(at(12, 19, 10, 30, 0));
});
