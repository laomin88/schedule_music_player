import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { setImmediate as settle, setTimeout as delay } from 'node:timers/promises';
import { Engine } from '../engine.mjs';

// 2026-12-21 is a Monday, so the weekday plan below fires on each following day.
const time = (minute, seconds = 0) => new Date(2026, 11, 21, 9, minute, seconds).getTime();
const day = (date, minute, seconds = 0) => new Date(2026, 11, date, 9, minute, seconds).getTime();
const bluetooth = { address: 'AA:BB:CC:DD:EE:FF', name: '测试音箱' };
const dlna = { type: 'dlna', id: 'uuid:tv-1', name: '客厅电视', address: '192.168.1.20' };
const titles = { a: '潮汐', b: '林间来信', c: '夜航' };
const item = { op: 'save', hour: 9, minute: 1, action: 'play', repeat: 'weekdays',
  weekdays: [1, 2, 3, 4, 5], durationMinutes: 50, ids: ['a', 'b', 'c'] };

function fixture(t, { audio = {}, output = null, speaker = bluetooth } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tingyu-progress-'));
  const path = join(dir, 'state.json');
  const engines = [];
  const reload = () => {
    const engine = new Engine(path, audio, output);
    for (const [id, title] of Object.entries(titles)) engine.files.set(id, { id, title });
    engines.push(engine);
    return engine;
  };
  const engine = reload();
  engine.save({ speaker });
  // Stop every engine before the state directory disappears, so a later test
  // hook cannot try to write into a removed directory.
  t.after(() => {
    for (const item of engines) {
      try { item.stop(); } catch {}
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return { engine, reload, path };
}

function playingAudio(plays = []) {
  return {
    connect: async () => {},
    play: (track, _address, _volume, signal, _seconds, position) => {
      plays.push({ id: track.id, position });
      return once(signal, 'abort');
    },
  };
}

function fakeDlna(plays) {
  return {
    connect: async () => ({ id: 'renderer' }),
    play: (track, _renderer, _volume, signal, _seconds, position, _speed, onState, controls) => {
      const entry = { id: track.id, position, signal, onState, pauses: 0, resumes: 0 };
      plays.push(entry);
      controls.pause = async () => { entry.pauses++; onState('paused'); };
      controls.resume = async () => { entry.resumes++; onState('playing'); };
      onState('playing');
      return once(signal, 'abort');
    },
  };
}

test('工作日 50 分钟计划到期后保留曲目与曲内进度，重启后从断点继续', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: time(1) });
  const plays = [];
  const { engine, reload } = fixture(t, { audio: playingAudio(plays) });
  const ids = [...item.ids];
  engine.edit(item, time(0));
  const [schedule] = engine.data.schedules;
  engine.tick(time(1));
  await settle();
  assert.equal(engine.playback.state, 'playing');

  engine.control('pick', 'c');
  await settle();
  engine.control('seek', 123);
  await settle();
  assert.deepEqual(plays.at(-1), { id: 'c', position: 123 });

  // The run's own 50 minute limit ends it.
  t.mock.timers.tick(50 * 60000);
  await settle();
  assert.equal(engine.playback.state, 'idle');
  assert.deepEqual(engine.data.scheduleProgress[schedule.id],
    { key: engine.progressKey(ids), index: 2, position: 3123 });

  // A restart keeps the breakpoint; the next weekday continues there instead of
  // starting the first track from zero, with a freshly calculated duration.
  const restarted = reload();
  t.after(() => restarted.stop());
  plays.length = 0;
  t.mock.timers.setTime(day(22, 1));
  restarted.tick(Date.now());
  await settle();
  assert.deepEqual(plays[0], { id: 'c', position: 3123 });
  assert.equal(restarted.playback.state, 'playing');
  assert.equal(restarted.playback.mode, 'repeat-all');
  assert.equal(restarted.playback.deadline, day(22, 1) + 3_000_000);
});

test('每个计划独立保存断点，手动播放既不写入也不借用断点', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: time(1) });
  const plays = [];
  const { engine } = fixture(t, { audio: playingAudio(plays) });
  t.after(() => engine.stop());
  engine.edit(item, time(0));
  engine.edit({ ...item, minute: 3, durationMinutes: 30, ids: ['a'] }, time(0));
  const [first, second] = engine.data.schedules;

  engine.tick(time(1));
  await settle();
  engine.control('pick', 'b');
  await settle();
  engine.control('seek', 42);
  await settle();
  engine.stop();
  const saved = engine.data.scheduleProgress[first.id];
  assert.deepEqual(saved, { key: engine.progressKey(item.ids), index: 1, position: 42 });

  // A manual queue that looks like the plan never becomes the plan's run.
  void engine.start(['a', 'b', 'c'], null, false, { index: 1, position: 9 });
  engine.stop();
  assert.deepEqual(engine.data.scheduleProgress[first.id], saved);
  assert.equal(engine.data.scheduleProgress[second.id], undefined);

  // The other plan starts at its own head and keeps its own point.
  plays.length = 0;
  engine.tick(time(3));
  await settle();
  assert.deepEqual(plays[0], { id: 'a', position: 0 });
  assert.equal(engine.data.scheduleProgress[second.id], undefined);
  assert.deepEqual(engine.data.scheduleProgress[first.id], saved);
});

test('DLNA 计划暂停、恢复、切歌和定位都不丢归属，暂停时间不计入进度', async t => {
  const plays = [];
  const { engine } = fixture(t, { audio: {}, output: fakeDlna(plays), speaker: dlna });
  t.after(() => engine.stop());
  engine.edit(item, time(0));
  const [schedule] = engine.data.schedules;
  engine.tick(time(1));
  await settle();
  assert.equal(engine.playback.state, 'playing');

  // A NAS pause freezes the plan's point and keeps the renderer session.
  engine.control('pause');
  await settle();
  assert.equal(plays[0].pauses, 1);
  assert.equal(engine.playback.state, 'paused');
  const frozen = engine.data.scheduleProgress[schedule.id];
  assert.equal(frozen.index, 0);
  const paused = engine.status().playback.position;
  await delay(40);
  assert.equal(engine.status().playback.position, paused);
  assert.ok(Math.abs(paused - frozen.position) < 1);
  assert.deepEqual(engine.data.scheduleProgress[schedule.id], frozen);

  // Resume, then a track change and a seek still report into the same plan.
  engine.control('resume');
  await settle();
  assert.equal(plays[0].resumes, 1);
  assert.equal(engine.playback.state, 'playing');
  engine.control('next');
  await settle();
  assert.equal(plays.length, 2);
  assert.equal(plays[1].id, 'b');
  engine.control('seek', 77);
  await settle();
  assert.equal(plays.at(-1).position, 77);
  await delay(20);

  // The speaker's own pause is recorded for the plan as well.
  plays.at(-1).onState('paused');
  await settle();
  assert.equal(engine.playback.state, 'paused');
  assert.equal(engine.data.scheduleProgress[schedule.id].index, 1);
  assert.ok(engine.data.scheduleProgress[schedule.id].position >= 77);

  engine.stop();
  const stopped = engine.data.scheduleProgress[schedule.id];
  assert.equal(stopped.index, 1);

  // Late reports from the released session must not rewrite the point.
  plays[0].onState('paused');
  plays[0].onState('playing');
  await settle();
  assert.deepEqual(engine.data.scheduleProgress[schedule.id], stopped);
});

test('整单自然播完清空断点，下次触发仍从第一首开始', async t => {
  const plays = [];
  const { engine } = fixture(t, { audio: {
    connect: async () => {},
    play: async (track, _address, _volume, _signal, _seconds, position) => {
      plays.push({ id: track.id, position });
    },
  } });
  t.after(() => engine.stop());
  engine.edit({ ...item, ids: ['a', 'b'], durationMinutes: null }, time(0));
  const [schedule] = engine.data.schedules;

  engine.tick(time(1));
  await settle();
  assert.deepEqual(plays, [{ id: 'a', position: 0 }, { id: 'b', position: 0 }]);
  assert.equal(engine.playback.state, 'idle');
  assert.match(engine.data.events[0].message, /播放完毕/);
  assert.equal(engine.data.scheduleProgress[schedule.id], undefined);

  plays.length = 0;
  engine.tick(day(22, 1));
  await settle();
  assert.deepEqual(plays, [{ id: 'a', position: 0 }, { id: 'b', position: 0 }]);
});

test('相同选曲改时间、时长或停用启用保留断点，并按新时长重新计算', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: time(1) });
  const { engine } = fixture(t, { audio: playingAudio() });
  t.after(() => engine.stop());
  engine.edit(item, time(0));
  const [schedule] = engine.data.schedules;
  engine.tick(time(1));
  await settle();
  engine.control('pick', 'b');
  await settle();
  engine.control('seek', 42);
  await settle();
  engine.stop();
  engine.edit({ ...item, id: schedule.id, minute: 5, durationMinutes: 30 }, time(0));
  engine.edit({ op: 'toggle', id: schedule.id }, day(22, 0));
  engine.edit({ op: 'toggle', id: schedule.id }, day(22, 0));
  assert.deepEqual(engine.data.scheduleProgress[schedule.id],
    { key: engine.progressKey(item.ids), index: 1, position: 42 });
  assert.equal(engine.data.schedules[0].updatedAt, day(22, 0));

  t.mock.timers.setTime(day(22, 5));
  engine.tick(Date.now());
  await settle();
  assert.equal(engine.playback.state, 'playing');
  assert.equal(engine.playback.index, 1);
  assert.equal(engine.playback.offset, 42);
  assert.equal(engine.playback.deadline, day(22, 5) + 1_800_000);
});

test('首次快照前只改时间、时长或停用启用，本轮进度照常记录', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: time(1) });
  const edits = {
    '改时间': (engine, id) => engine.edit({ ...item, id, minute: 5 }, time(1)),
    '改时长': (engine, id) => engine.edit({ ...item, id, durationMinutes: 30 }, time(1)),
    '停用启用': (engine, id) => {
      engine.edit({ op: 'toggle', id }, time(1));
      engine.edit({ op: 'toggle', id }, time(1));
    },
  };
  for (const [name, edit] of Object.entries(edits)) {
    t.mock.timers.setTime(time(1));
    const plays = [];
    const { engine, reload } = fixture(t, { audio: playingAudio(plays) });
    engine.edit(item, time(0));
    const [schedule] = engine.data.schedules;
    engine.tick(time(1));
    await settle();
    assert.equal(engine.playback.state, 'playing', name);

    // Five seconds in the run has not written its first snapshot yet, so the
    // edit must decide ownership from the plan rather than from the disk.
    t.mock.timers.tick(5_000);
    assert.equal(engine.data.scheduleProgress[schedule.id], undefined, name);
    edit(engine, schedule.id);
    assert.equal(engine.playback.state, 'playing', name);
    engine.control('pick', 'b');
    await settle();
    engine.control('seek', 42);
    await settle();
    engine.stop();
    assert.deepEqual(engine.data.scheduleProgress[schedule.id],
      { key: engine.progressKey(item.ids), index: 1, position: 42 }, name);

    // The edited plan's next occurrence continues from that point.
    const restarted = reload();
    plays.length = 0;
    const next = restarted.status(day(22, 0)).schedules[0].next;
    t.mock.timers.setTime(next);
    restarted.tick(next);
    await settle();
    assert.deepEqual(plays[0], { id: 'b', position: 42 }, name);
    restarted.stop();
  }
});

test('换曲目或顺序、改非播放或删除时清理断点，旧会话不会再写回', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: time(1) });
  const cases = [
    ['换顺序', ids => ({ ...item, ids: [...ids].reverse(), minute: 1, durationMinutes: 50 })],
    ['换曲目', ids => ({ ...item, ids: [ids[0], ids[2]], minute: 1, durationMinutes: 50 })],
    ['改非播放', () => ({ ...item, action: 'pause', minute: 1 })],
    ['删除', () => ({ op: 'delete' })],
  ];
  for (const [name, change] of cases) {
    const plays = [];
    const { engine } = fixture(t, { audio: playingAudio(plays) });
    engine.edit(item, time(0));
    const [schedule] = engine.data.schedules;
    engine.tick(time(1));
    await settle();
    engine.control('pick', 'b');
    await settle();
    engine.control('seek', 42);
    await settle();
    engine.stop();
    assert.equal(engine.data.scheduleProgress[schedule.id].index, 1, name);

    // The plan is running again while it gets edited.
    engine.tick(day(22, 1));
    await settle();
    assert.equal(engine.playback.state, 'playing', name);
    engine.edit({ ...change(item.ids), id: schedule.id }, day(22, 0));
    assert.equal(engine.data.scheduleProgress[schedule.id], undefined, name);
    // The old run must not resurrect the point its plan no longer owns.
    engine.stop();
    assert.equal(engine.data.scheduleProgress[schedule.id], undefined, name);
  }
});

test('缺少、越界或损坏的断点都从第一首开始并清理', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: time(1) });
  const make = async (entry, { legacy = false } = {}) => {
    const plays = [];
    const { engine, reload } = fixture(t, { audio: {
      connect: async () => {},
      play: (track, _a, _v, signal) => { plays.push({ id: track.id, position: 0 }); return once(signal, 'abort'); },
    } });
    engine.edit(item, time(0));
    const [schedule] = engine.data.schedules;
    if (legacy) {
      const { scheduleProgress, ...older } = engine.data;
      writeFileSync(engine.path, JSON.stringify(older));
    } else {
      engine.save({ scheduleProgress: { [schedule.id]: entry(engine.progressKey(item.ids)) } });
    }
    const fresh = reload();
    t.after(() => fresh.stop());
    fresh.tick(time(1));
    await settle();
    return { engine: fresh, plays, schedule };
  };

  const legacy = await make(null, { legacy: true });
  assert.deepEqual(legacy.engine.data.scheduleProgress, {});
  assert.deepEqual(legacy.plays, [{ id: 'a', position: 0 }]);

  for (const entry of [
    key => ({ key: 'stale', index: 2, position: 99 }),
    key => ({ key, index: 3, position: 30 }),
    key => ({ key, index: -1, position: 30 }),
    key => ({ key, index: 1, position: -5 }),
    key => ({ key, index: 1, position: 'abc' }),
  ]) {
    const { engine, plays, schedule } = await make(entry);
    assert.deepEqual(plays, [{ id: 'a', position: 0 }]);
    assert.equal(engine.data.scheduleProgress[schedule.id], undefined);
  }
});

test('连接失败不会破坏已有断点，恢复后仍从断点继续', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: time(1) });
  const { engine, reload } = fixture(t, { audio: playingAudio() });
  engine.edit(item, time(0));
  const [schedule] = engine.data.schedules;
  engine.tick(time(1));
  await settle();
  engine.control('pick', 'b');
  await settle();
  engine.control('seek', 42);
  await settle();
  engine.stop();
  const saved = engine.data.scheduleProgress[schedule.id];
  assert.deepEqual(saved, { key: engine.progressKey(item.ids), index: 1, position: 42 });

  const offline = reload();
  offline.audio = { connect: async () => { throw new Error('音箱断开'); } };
  offline.tick(day(22, 1));
  await settle();
  assert.equal(offline.playback.state, 'error');
  assert.match(offline.playback.message, /音箱断开/);
  assert.deepEqual(offline.data.scheduleProgress[schedule.id], saved);

  const plays = [];
  const online = reload();
  online.audio = playingAudio(plays);
  t.after(() => online.stop());
  online.tick(day(23, 1));
  await settle();
  assert.deepEqual(plays[0], { id: 'b', position: 42 });
  assert.equal(online.playback.state, 'playing');
});

test('播放中低频写入快照，异常重启最多丢失一个快照间隔', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: time(1) });
  const { engine, reload } = fixture(t, { audio: playingAudio() });
  t.after(() => engine.stop());
  engine.edit(item, time(0));
  const [schedule] = engine.data.schedules;
  engine.tick(time(1));
  await settle();
  assert.equal(engine.playback.state, 'playing');

  // Ten seconds in is still inside the interval: nothing is written yet.
  t.mock.timers.tick(10_000);
  engine.tick(Date.now());
  assert.equal(engine.data.scheduleProgress[schedule.id], undefined);

  t.mock.timers.tick(15_000);
  engine.tick(Date.now());
  assert.deepEqual(engine.data.scheduleProgress[schedule.id], {
    key: engine.progressKey(item.ids), index: 0, position: 25 });

  // The next interval keeps the file unchanged until it passes.
  t.mock.timers.tick(5_000);
  engine.tick(Date.now());
  assert.equal(reload().data.scheduleProgress[schedule.id].position, 25);
  t.mock.timers.tick(16_000);
  engine.tick(Date.now());
  assert.equal(reload().data.scheduleProgress[schedule.id].position, 46);
});

test('重复计划改成单次后从头播放且不再保存断点', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: time(1) });
  const plays = [];
  const { engine } = fixture(t, { audio: playingAudio(plays) });
  t.after(() => engine.stop());
  engine.edit(item, time(0));
  const [schedule] = engine.data.schedules;
  engine.tick(time(1));
  await settle();
  // Seventy seconds into the run it stops, so the plan holds a point.
  t.mock.timers.tick(70_000);
  engine.stop();
  assert.deepEqual(engine.data.scheduleProgress[schedule.id],
    { key: engine.progressKey(item.ids), index: 0, position: 70 });

  // The same selection tomorrow, but as a single run: the point is dropped.
  engine.edit({ ...item, id: schedule.id, repeat: 'once', date: '2026-12-22' }, day(22, 0));
  assert.equal(engine.data.scheduleProgress[schedule.id], undefined);

  plays.length = 0;
  t.mock.timers.setTime(day(22, 1));
  engine.tick(Date.now());
  await settle();
  assert.deepEqual(plays, [{ id: 'a', position: 0 }]);
  engine.stop();
  assert.equal(engine.data.scheduleProgress[schedule.id], undefined);
});

test('暂停中定位立刻保存新位置，意外重启后从新位置继续', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: time(1) });
  const plays = [];
  const { engine, reload } = fixture(t, { audio: playingAudio(plays) });
  t.after(() => engine.stop());
  engine.edit(item, time(0));
  const [schedule] = engine.data.schedules;
  engine.tick(time(1));
  await settle();
  t.mock.timers.tick(70_000);
  engine.control('pause');
  await settle();
  assert.equal(engine.playback.state, 'paused');
  assert.deepEqual(engine.data.scheduleProgress[schedule.id],
    { key: engine.progressKey(item.ids), index: 0, position: 70 });

  // Seeking while paused is saved at once, without resuming first.
  engine.control('seek', 91);
  assert.equal(engine.playback.state, 'paused');
  assert.equal(engine.position(), 91);
  assert.deepEqual(engine.data.scheduleProgress[schedule.id],
    { key: engine.progressKey(item.ids), index: 0, position: 91 });

  const restarted = reload();
  t.after(() => restarted.stop());
  plays.length = 0;
  t.mock.timers.setTime(day(22, 1));
  restarted.tick(Date.now());
  await settle();
  assert.deepEqual(plays[0], { id: 'a', position: 91 });
});

test('播放中改选曲、顺序、动作或单次会解除旧归属，改回来也不复活断点', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: time(1) });
  const cases = [
    ['换顺序', ids => ({ ids: [...ids].reverse() })],
    ['改非播放', () => ({ action: 'pause' })],
    ['改单次', () => ({ repeat: 'once', date: '2026-12-22' })],
    ['删除', () => ({ op: 'delete' })],
  ];
  for (const [name, change] of cases) {
    const plays = [];
    const { engine } = fixture(t, { audio: playingAudio(plays) });
    engine.edit(item, time(0));
    const [schedule] = engine.data.schedules;
    engine.tick(time(1));
    await settle();
    engine.control('seek', 42);
    await settle();
    engine.stop();
    assert.equal(engine.data.scheduleProgress[schedule.id].position, 42, name);

    // The plan runs again while it gets edited.
    t.mock.timers.setTime(day(22, 1));
    engine.tick(Date.now());
    await settle();
    assert.deepEqual(plays.at(-1), { id: 'a', position: 42 }, name);
    engine.edit({ ...item, ...change(item.ids), id: schedule.id, minute: 1 }, day(22, 0));
    assert.equal(engine.data.scheduleProgress[schedule.id], undefined, name);
    // Editing never interrupts the queue that is already playing.
    assert.equal(engine.playback.state, 'playing', name);

    // Editing back to the same selection must not resurrect the old point.
    if (name !== '删除') {
      engine.edit({ ...item, id: schedule.id, minute: 1 }, day(22, 0));
      assert.equal(engine.data.scheduleProgress[schedule.id], undefined, name);
      assert.equal(engine.playback.state, 'playing', name);
    }
    engine.stop();
    assert.equal(engine.data.scheduleProgress[schedule.id], undefined, name);
  }
});

test('同一计划再次触发时先取最新位置，不会退回上一次快照', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: time(1) });
  const plays = [];
  const { engine } = fixture(t, { audio: playingAudio(plays) });
  t.after(() => engine.stop());
  engine.edit({ ...item, durationMinutes: null }, time(0));
  const [schedule] = engine.data.schedules;
  engine.tick(time(1));
  await settle();
  assert.equal(engine.playback.state, 'playing');

  // The low-frequency snapshot lands 12 seconds before the next trigger, so its
  // value is stale when the plan fires again.
  t.mock.timers.setTime(day(22, 0, 48));
  engine.tick(Date.now());
  assert.equal(engine.data.scheduleProgress[schedule.id].position, 86_388);
  t.mock.timers.setTime(day(22, 1));
  engine.tick(Date.now());
  await settle();
  assert.deepEqual(plays.at(-1), { id: 'a', position: 86_400 });
  assert.equal(engine.playback.offset, 86_400);
});

test('重投失败保留可重试队列时继续保留进度归属，重试成功后照常记录', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: time(1) });
  const plays = [];
  let failing = false;
  const output = {
    connect: async () => ({ id: 'renderer' }),
    play: (track, _renderer, _volume, signal, _seconds, position, _speed, onState, controls) => {
      const entry = { id: track.id, position, controls };
      plays.push(entry);
      if (failing) throw new Error('定位失败');
      controls.pause = async () => onState('paused');
      controls.resume = async () => { throw Object.assign(new Error('播放失败'), { position: 30 }); };
      onState('playing');
      return once(signal, 'abort');
    },
  };
  const { engine } = fixture(t, { audio: {}, output, speaker: dlna });
  t.after(() => engine.stop());
  engine.edit(item, time(0));
  const [schedule] = engine.data.schedules;
  engine.tick(time(1));
  await settle();
  engine.control('pause');
  await settle();
  assert.deepEqual(engine.data.scheduleProgress[schedule.id],
    { key: engine.progressKey(item.ids), index: 0, position: 0 });

  // The renderer accepts Play but stays paused, so the engine re-casts once.
  failing = true;
  engine.control('resume');
  for (let i = 0; i < 5; i += 1) await settle();
  assert.equal(engine.playback.state, 'error');
  assert.match(engine.playback.message, /定位失败/);
  // The failed re-cast keeps the queue and the plan ownership, and never
  // overwrites the point that was already saved.
  assert.equal(engine.playback.progress?.id, schedule.id);
  assert.deepEqual(engine.data.scheduleProgress[schedule.id],
    { key: engine.progressKey(item.ids), index: 0, position: 30 });

  // A successful retry keeps reporting into the same plan.
  failing = false;
  engine.control('resume');
  await settle();
  assert.equal(engine.playback.state, 'playing');
  assert.equal(plays.at(-1).position, 30);
  t.mock.timers.tick(7_000);
  engine.stop();
  assert.deepEqual(engine.data.scheduleProgress[schedule.id],
    { key: engine.progressKey(item.ids), index: 0, position: 37 });
});
