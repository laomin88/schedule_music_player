import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setImmediate as settle, setTimeout as delay } from 'node:timers/promises';
import { Engine } from '../engine.mjs';
import { application } from '../server.mjs';
import * as dlnaModule from '../dlna.mjs';

const time = (minute, seconds = 0) => new Date(2026, 11, 21, 9, minute, seconds).getTime();
const secondsOf = value => String(value).split(':').reduce((total, part) => total * 60 + Number(part), 0);
const bluetooth = { address: 'AA:BB:CC:DD:EE:FF', name: '测试音箱' };
const device = { id: 'uuid:tv-1', name: '客厅电视', address: '192.168.1.20' };
const dlna = { type: 'dlna', ...device };
const item = { op: 'save', hour: 9, minute: 1, action: 'play', repeat: 'once', date: '2026-12-21',
  weekdays: [], durationMinutes: null, ids: ['track-a'] };

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tingyu-dlna-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeDlna({ discover, connect, play } = {}) {
  const calls = { discover: 0, connect: [], play: [] };
  return {
    calls,
    discover: async signal => {
      calls.discover++;
      signal?.throwIfAborted();
      return discover ? discover(signal) : [device];
    },
    connect: async (id, signal) => {
      calls.connect.push(id);
      signal?.throwIfAborted();
      return connect ? connect(id, signal) : { id };
    },
    play: (...args) => {
      calls.play.push(args);
      return play ? play(...args) : Promise.resolve();
    },
  };
}

function fixture(t, { audio = {}, output = null, speaker = bluetooth } = {}) {
  const path = join(temp(t), 'state.json');
  const reload = () => {
    const engine = new Engine(path, audio, output);
    engine.files.set('track-a', { id: 'track-a', title: '潮汐', rootId: 'root', folder: '音乐' });
    engine.files.set('track-b', { id: 'track-b', title: '林间来信' });
    return engine;
  };
  const engine = reload();
  engine.save({ speaker });
  return { engine, reload };
}

test('DLNA 连接与开播前不虚报播放，自然结束收尾', async t => {
  let release, renderer;
  const output = fakeDlna({
    connect: async id => (renderer = { id }),
    play: async (track, current) => {
      assert.equal(current, renderer);
      await new Promise(done => { release = done; });
    },
  });
  const { engine, reload } = fixture(t, { output, speaker: dlna });
  const started = engine.start(['track-a']);
  await settle();
  assert.equal(engine.status().playback.state, 'connecting');
  assert.equal(engine.status().playback.outputType, 'dlna');
  assert.equal(engine.status().playback.speaker, '客厅电视');
  assert.equal(output.calls.connect[0], dlna.id);
  assert.equal(output.calls.play.length, 1);
  release();
  await started;
  assert.equal(engine.status().playback.state, 'idle');
  assert.match(reload().data.events[0].message, /播放完毕/);
});

test('DLNA 在渲染器确认后进入播放并按队列自然播完', async t => {
  const played = [];
  const output = fakeDlna({
    play: async (track, _renderer, volume, _signal, seconds, position, speed, onPlaying) => {
      played.push({ title: track.title, volume, seconds, position, speed });
      onPlaying();
    },
  });
  const { engine } = fixture(t, { output, speaker: dlna });
  await engine.start(['track-a', 'track-b']);
  assert.deepEqual(played.map(p => p.title), ['潮汐', '林间来信']);
  assert.equal(played.every(p => p.seconds === null && p.speed === 1 && p.position === 0), true);
  assert.equal(played[0].volume, 20);
  assert.equal(engine.status().playback.state, 'idle');
});

test('刷新撤销正在播放的 DLNA 曲目时立即中止会话并记录错误', async t => {
  const signals = [];
  const played = [];
  const output = fakeDlna({
    play: (track, _r, _v, signal, _s, _p, _sp, onPlaying) => {
      played.push(track.id);
      signals.push(signal);
      onPlaying();
      return once(signal, 'abort');
    },
  });
  const { engine, reload } = fixture(t, { output, speaker: dlna });
  void engine.start(['track-a', 'track-b']);
  await settle();
  assert.equal(engine.playback.state, 'playing');
  engine.updateCatalog({ files: new Map(), folders: [] });
  await settle();
  assert.equal(signals[0].aborted, true);
  assert.equal(engine.playback.state, 'error');
  assert.match(engine.playback.message, /当前曲目已移出曲库/);
  assert.match(engine.playback.message, /DLNA/);
  assert.deepEqual(played, ['track-a']);
  assert.match(reload().data.events[0].message, /当前曲目已移出曲库/);
});

test('连接中撤销当前 DLNA 曲目时不再投放并释放会话', async t => {
  const output = fakeDlna({
    connect: async (_id, signal) => {
      await once(signal, 'abort');
      signal.throwIfAborted();
    },
  });
  const { engine } = fixture(t, { output, speaker: dlna });
  void engine.start(['track-a']);
  await settle();
  assert.equal(engine.playback.state, 'connecting');
  engine.updateCatalog({ files: new Map(), folders: [] });
  await settle();
  assert.equal(output.calls.play.length, 0);
  assert.equal(engine.playback.state, 'error');
  assert.match(engine.playback.message, /当前曲目已移出曲库/);
});

test('仅下一首被撤销时当前曲目继续，轮到时不发送给接收器', async t => {
  const signals = [];
  const played = [];
  let release;
  const output = fakeDlna({
    play: (track, _r, _v, signal, _s, _p, _sp, onPlaying) => {
      played.push(track.id);
      signals.push(signal);
      onPlaying();
      return new Promise(done => { release = done; });
    },
  });
  const { engine, reload } = fixture(t, { output, speaker: dlna });
  const started = engine.start(['track-a', 'track-b']);
  await settle();
  engine.updateCatalog({ files: new Map([['track-a', { id: 'track-a', title: '潮汐', rootId: 'root', folder: '音乐' }]]), folders: [] });
  await settle();
  assert.equal(signals[0].aborted, false);
  assert.equal(engine.playback.state, 'playing');
  release();
  await started;
  assert.deepEqual(played, ['track-a']);
  assert.equal(output.calls.play.length, 1);
  assert.equal(engine.playback.state, 'error');
  assert.match(engine.playback.message, /曲目已移出曲库/);
  assert.match(reload().data.events[0].message, /曲目已移出曲库/);
});

test('有效刷新不打断当前 DLNA 曲目，后续曲目使用最新曲库', async t => {
  const signals = [];
  const played = [];
  let release;
  const output = fakeDlna({
    play: (track, _r, _v, signal, _s, _p, _sp, onPlaying) => {
      played.push(track.title);
      signals.push(signal);
      onPlaying();
      if (played.length > 1) return Promise.resolve();
      return new Promise(done => { release = done; });
    },
  });
  const { engine } = fixture(t, { output, speaker: dlna });
  const started = engine.start(['track-a', 'track-b']);
  await settle();
  engine.updateCatalog({ files: new Map([
    ['track-a', { id: 'track-a', title: '潮汐', rootId: 'root', folder: '音乐' }],
    ['track-b', { id: 'track-b', title: '林间来信（新）', rootId: 'root', folder: '音乐' }],
  ]), folders: [] });
  await settle();
  assert.equal(signals[0].aborted, false);
  assert.equal(engine.playback.state, 'playing');
  release();
  await started;
  assert.deepEqual(played, ['潮汐', '林间来信（新）']);
  assert.equal(engine.playback.state, 'idle');
});

test('DLNA 播放中可暂停、恢复、跳转、切歌，全部经由中止旧任务完成', async t => {
  const plays = [];
  const output = fakeDlna({
    play: (track, _renderer, _volume, signal, _seconds, position, speed, onPlaying) => {
      plays.push({ title: track.title, position, speed, signal });
      onPlaying();
      return once(signal, 'abort');
    },
  });
  const { engine } = fixture(t, { output, speaker: dlna });
  t.after(() => engine.stop());
  void engine.start(['track-a', 'track-b']);
  await settle();
  assert.equal(engine.status().playback.state, 'playing');
  await delay(25);
  const before = engine.position();
  assert.ok(before > 0 && before < 1);

  engine.control('pause', 'track-a');
  assert.equal(plays[0].signal.aborted, true);
  assert.equal(engine.status().playback.state, 'paused');

  engine.control('seek', 30);
  assert.equal(engine.status().playback.offset, 30);
  engine.control('resume');
  await settle();
  assert.equal(plays[1].position, 30);
  assert.equal(plays[1].speed, 1);
  assert.equal(engine.status().playback.state, 'playing');

  engine.control('seek', 45);
  await settle();
  assert.equal(plays[1].signal.aborted, true);
  assert.equal(plays[2].position, 45);

  engine.control('next');
  await settle();
  assert.equal(plays[3].title, '林间来信');
  assert.equal(plays[3].position, 0);

  engine.control('prev');
  await settle();
  assert.equal(plays[4].title, '潮汐');
  engine.stop();
  assert.equal(plays[4].signal.aborted, true);
  assert.equal(engine.status().playback.state, 'idle');
});

test('DLNA 仅原速，禁止试听，暂停后续播自动回到 1 倍速', async t => {
  const plays = [];
  const output = fakeDlna({
    play: (track, _r, _v, signal, _s, position, speed, onPlaying) => {
      plays.push({ position, speed, signal });
      onPlaying();
      return once(signal, 'abort');
    },
  });
  const { engine } = fixture(t, { output, speaker: dlna });
  t.after(() => engine.stop());
  assert.throws(() => engine.start(['track-a'], null, false, { speed: 1.25 }), /原速/);
  assert.throws(() => engine.start(['track-a'], null, true), /试听/);
  assert.equal(output.calls.play.length, 0);

  void engine.start(['track-a']);
  await settle();
  assert.throws(() => engine.control('speed', 1.5), /倍速/);
  assert.equal(engine.playback.speed, 1);
  engine.control('pause', 'track-a');
  engine.playback.speed = 1.5;
  engine.control('resume');
  await settle();
  assert.equal(plays[1].speed, 1);
  assert.ok(plays[1].position >= 0 && plays[1].position < 1);
  engine.stop();
});

test('DLNA 故障写入记录且不回退蓝牙，重启后仍按计划投放', async t => {
  const bt = { connect: async () => { throw new Error('不应回退蓝牙'); }, play: async () => { throw new Error('不应回退蓝牙'); } };
  const failure = fakeDlna({
    play: async (_track, _r, _v, _s, _s2, _p, _sp, onPlaying) => {
      onPlaying();
      throw new Error('电视已关机');
    },
  });
  const { engine, reload } = fixture(t, { audio: bt, output: failure, speaker: dlna });
  await engine.start(['track-a']);
  assert.equal(engine.playback.state, 'error');
  assert.match(engine.playback.message, /电视已关机/);
  assert.equal(engine.data.speaker.type, 'dlna');
  assert.match(reload().data.events[0].message, /电视已关机/);

  const played = [];
  const output = fakeDlna({
    play: (track, _r, _v, signal, _s, _p, _s3, onPlaying) => {
      played.push(track.title);
      onPlaying();
      return once(signal, 'abort');
    },
  });
  const { engine: scheduled, reload: restart } = fixture(t, { output, speaker: dlna });
  scheduled.edit(item, time(0));
  const restarted = restart();
  restarted.tick(time(1));
  await settle();
  assert.deepEqual(played, ['潮汐']);
  assert.equal(restarted.playback.outputType, 'dlna');
  assert.equal(restarted.playback.state, 'playing');
  assert.equal(restarted.data.schedules[0].enabled, false);
  restarted.stop();
});

test('DLNA 睡眠到时中止播放，播放时长到期同样中止', async t => {
  const signals = [];
  const output = fakeDlna({
    play: (_track, _r, _v, signal, _s, _p, _sp, onPlaying) => {
      signals.push(signal);
      onPlaying();
      return once(signal, 'abort');
    },
  });
  const { engine } = fixture(t, { output, speaker: dlna });
  void engine.start(['track-a']);
  await settle();
  engine.control('sleep', 1);
  engine.tick(engine.status().sleep);
  assert.equal(signals[0].aborted, true);
  assert.equal(engine.status().playback.state, 'idle');
  assert.equal(engine.status().sleep, null);
  assert.match(engine.data.events[0].message, /睡眠/);

  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: time(0) });
  const second = fakeDlna({
    play: (_track, _r, _v, signal, _s, _p, _sp, onPlaying) => {
      signals.push(signal);
      onPlaying();
      return once(signal, 'abort');
    },
  });
  const timed = fixture(t, { output: second, speaker: dlna }).engine;
  const started = timed.start(['track-a'], 1);
  await settle();
  assert.equal(signals[1].aborted, false);
  t.mock.timers.tick(60000);
  await started;
  assert.equal(signals[1].aborted, true);
  assert.equal(timed.playback.state, 'idle');
});

test('旧蓝牙配置仍按蓝牙播放，新保存 DLNA 后状态保持原格式', async t => {
  const played = [];
  const bt = {
    connect: async address => played.push('connect ' + address),
    play: (track, address, _v, signal) => {
      played.push(track.title + ' @ ' + address);
      return once(signal, 'abort');
    },
  };
  const output = fakeDlna();
  const { engine, reload } = fixture(t, { audio: bt, output, speaker: bluetooth });
  void engine.start(['track-a']);
  await settle();
  assert.deepEqual(played, ['connect ' + bluetooth.address, '潮汐 @ ' + bluetooth.address]);
  assert.equal(engine.playback.outputType, 'bluetooth');
  assert.equal(engine.playback.state, 'playing');
  engine.stop();
  engine.save({ speaker: dlna });
  const restored = reload();
  assert.deepEqual(restored.status().speaker, dlna);
  assert.equal(output.calls.play.length, 0);
  assert.equal(restored.data.version, 1);
});

test('DLNA 搜索与输出选择仅限管理员本人，两分钟内有效且地址不由客户端提供', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: time(0) });
  const home = temp(t);
  const output = fakeDlna();
  const audio = { inspect: async () => ({ speakers: [bluetooth], issues: [] }) };
  const { engine, server, shutdown } = await application({ home, data: home, roots: [], audio, dlna: output });
  t.after(shutdown);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port + '/app/tingyu/';
  const post = (route, body = {}, user = 'a', extra = {}) => fetch(base + route, {
    method: 'POST',
    headers: { 'x-trim-userid': user, 'x-trim-isadmin': 'true', 'x-tingyu': '1',
      'content-type': 'application/json', ...extra },
    body: JSON.stringify(body),
  });
  assert.equal((await fetch(base + 'status')).status, 403);
  assert.equal((await post('dlna/discover', {}, 'a', { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.deepEqual(await (await post('dlna/discover')).json(), [device]);

  assert.equal((await post('output', { type: 'dlna', id: 'forged', volume: 20 })).status, 400);
  assert.equal((await post('output', { type: 'dlna', id: dlna.id, volume: 20 }, 'b')).status, 400);
  t.mock.timers.tick(120001);
  assert.equal((await post('output', { type: 'dlna', id: dlna.id, volume: 20 })).status, 400);

  await post('dlna/discover');
  const forged = { type: 'dlna', id: dlna.id, volume: 20, address: '10.0.0.9', name: '伪造' };
  const saved = await (await post('output', forged)).json();
  assert.deepEqual(engine.data.speaker, dlna);
  assert.equal(saved.speaker.type, 'dlna');
  assert.equal(engine.data.volume, 20);

  // A saved DLNA renderer can change volume without another search.
  t.mock.timers.tick(120001);
  assert.equal((await post('output', { type: 'dlna', id: dlna.id, volume: 44 })).status, 200);
  assert.equal(engine.data.volume, 44);
  assert.equal((await post('output', { type: 'dlna', id: dlna.id, volume: 0 })).status, 400);
  assert.equal((await post('output', { type: 'chromecast', id: dlna.id, volume: 20 })).status, 400);
  assert.equal((await post('sample', { id: 'track-a' })).status, 400);
});

test('DLNA 未确认开播即失败时不记录开始播放', async t => {
  const output = fakeDlna({ play: async () => { throw new Error('音箱未响应'); } });
  const { engine, reload } = fixture(t, { output, speaker: dlna });
  await engine.start(['track-a']);
  assert.equal(engine.playback.state, 'error');
  assert.equal(engine.data.events.some(event => /开始播放/.test(event.message)), false);
  assert.match(reload().data.events[0].message, /音箱未响应/);
});

test('DLNA 重新搜索到的同一设备新地址优先于已保存选择', async t => {
  const home = temp(t);
  let found = [device];
  const output = fakeDlna({ discover: async () => found });
  const audio = { inspect: async () => ({ speakers: [bluetooth], issues: [] }) };
  const { engine, server, shutdown } = await application({ home, data: home, roots: [], audio, dlna: output });
  t.after(shutdown);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port + '/app/tingyu/';
  const post = (route, body = {}) => fetch(base + route, {
    method: 'POST',
    headers: { 'x-trim-userid': 'a', 'x-trim-isadmin': 'true', 'x-tingyu': '1', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  await post('dlna/discover');
  assert.equal((await post('output', { type: 'dlna', id: device.id, volume: 20 })).status, 200);
  assert.deepEqual(engine.data.speaker, dlna);

  found = [{ id: device.id, name: '书房电视', address: '192.168.1.99' }];
  assert.deepEqual(await (await post('dlna/discover')).json(), found);
  assert.equal((await post('output', { type: 'dlna', id: device.id, volume: 33 })).status, 200);
  assert.deepEqual(engine.data.speaker, { type: 'dlna', id: device.id, name: '书房电视', address: '192.168.1.99' });
  assert.equal(engine.data.volume, 33);
});

test('DLNA 搜索限制并发，旧蓝牙输出保存仍兼容', async t => {
  const home = temp(t);
  let release, started;
  const began = new Promise(done => { started = done; });
  const output = fakeDlna({ discover: () => {
    started();
    return new Promise(done => { release = done; });
  } });
  const audio = { inspect: async () => ({ speakers: [bluetooth], issues: [] }) };
  const { engine, server, shutdown } = await application({ home, data: home, roots: [], audio, dlna: output });
  t.after(shutdown);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port + '/app/tingyu/';
  const post = (route, body = {}) => fetch(origin + route, {
    method: 'POST',
    headers: { 'x-trim-userid': 'a', 'x-trim-isadmin': 'true', 'x-tingyu': '1',
      'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const first = post('dlna/discover');
  await began;
  assert.equal((await post('dlna/discover')).status, 400);
  release([device]);
  assert.deepEqual(await (await first).json(), [device]);
  assert.equal(output.calls.discover, 1);

  assert.equal((await post('inspect')).status, 200);
  assert.equal((await post('output', { address: bluetooth.address, volume: 12 })).status, 200);
  assert.deepEqual(engine.data.speaker, bluetooth);
  assert.equal(engine.data.volume, 12);
  assert.equal((await post('output', { address: 'fake', volume: 12 })).status, 400);
});

test('等待 DLNA 恢复时可搜索并配对蓝牙，改选输出后仅在手动继续时播放', async t => {
  const home = temp(t);
  const plays = [];
  let rejectResume;
  const output = fakeDlna({
    play: (_track, _renderer, _volume, signal, _seconds, _position, _speed, onState, controls) => {
      controls.resume = () => new Promise((_, reject) => { rejectResume = reject; });
      onState('playing');
      onState('paused', 18);
      return once(signal, 'abort');
    },
  });
  const audio = {
    discover: async () => [{ ...bluetooth, kind: 'unknown' }],
    pair: async address => assert.equal(address, bluetooth.address),
    connect: async address => assert.equal(address, bluetooth.address),
    inspect: async () => ({ speakers: [{ ...bluetooth, connected: true }], issues: [] }),
    play: (track, address, volume, signal, _seconds, position) => {
      plays.push({ id: track.id, address, volume, position });
      return once(signal, 'abort');
    },
  };
  const { engine, server, shutdown } = await application({ home, data: home, audio, dlna: output });
  t.after(shutdown);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const post = async (route, body = {}) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/app/tingyu/' + route, {
      method: 'POST', headers: { 'x-trim-userid': 'a', 'x-trim-isadmin': 'true',
        'x-tingyu': '1', 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 200, route);
    return response.json();
  };
  engine.files.set('track-a', { id: 'track-a', title: '潮汐' });
  engine.save({ speaker: dlna });
  void engine.start(['track-a']);
  await settle();
  assert.equal((await post('control', { action: 'resume' })).playback.resuming, true);
  const [found] = await post('discover');
  await post('connect', { address: found.address, pair: true });
  assert.deepEqual(engine.data.speaker, dlna);
  const saved = await post('output', { address: found.address, volume: 24 });
  assert.deepEqual(saved.speaker, bluetooth);
  assert.equal(saved.playback.resuming, true);
  rejectResume(new Error('设备未继续播放'));
  await settle();
  const { playback } = engine.status();
  assert.equal(playback.resuming, undefined);
  assert.equal(playback.state, 'paused');
  assert.equal(playback.position, 18);
  assert.deepEqual(playback.ids, ['track-a']);
  assert.equal(output.calls.play.length, 1);
  assert.deepEqual(plays, []);
  await post('control', { action: 'resume' });
  assert.deepEqual(plays, [{ id: 'track-a', address: bluetooth.address, volume: 24, position: 18 }]);
});

test('DLNA 接手本机队列时自动使用 1 倍速并在状态中标记输出', async t => {
  const home = temp(t);
  const music = temp(t);
  writeFileSync(join(music, '夜航.mp3'), '');
  const plays = [];
  let started;
  const began = new Promise(done => { started = done; });
  const output = fakeDlna({
    play: (track, _r, _v, signal, _s, position, speed, onPlaying) => {
      plays.push({ title: track.title, position, speed });
      started();
      onPlaying();
      return once(signal, 'abort');
    },
  });
  const { server, shutdown } = await application({ home, data: home, roots: [music], dlna: output });
  t.after(shutdown);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port + '/app/tingyu/';
  const headers = { 'x-trim-userid': 'a', 'x-trim-isadmin': 'true', 'x-tingyu': '1',
    'content-type': 'application/json' };
  const post = (route, body = {}) => fetch(base + route, { method: 'POST', headers, body: JSON.stringify(body) });
  await post('dlna/discover');
  await post('output', { type: 'dlna', id: dlna.id, volume: 30 });
  const { tracks } = await (await fetch(base + 'library', { headers })).json();
  const [{ id }] = tracks;
  assert.equal((await post('play', { id, speed: 1.5 })).status, 200);
  await Promise.race([began, delay(2000).then(() => { throw new Error('DLNA 播放未开始'); })]);
  assert.deepEqual(plays[0], { title: '夜航', position: 0, speed: 1 });
  const status = await (await fetch(base + 'status', { headers })).json();
  assert.equal(status.playback.outputType, 'dlna');
  assert.equal(status.playback.speaker, '客厅电视');
  assert.equal(status.speaker.type, 'dlna');
  assert.equal((await post('control', { action: 'speed', value: 1.25 })).status, 400);
  await post('stop');
});

test('损坏的 DLNA 发现结果与缺失字段不会写入选择', async t => {
  const home = temp(t);
  const output = fakeDlna({ discover: async () => [null, { id: 'x' }, { id: '', name: '空', address: '1.2.3.4' },
    { id: 'ok', name: '电视', address: '192.168.1.30', extra: 'ignored' }] });
  const { engine, server, shutdown } = await application({ home, data: home, roots: [], dlna: output });
  t.after(shutdown);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port + '/app/tingyu/';
  const post = (route, body = {}) => fetch(base + route, {
    method: 'POST',
    headers: { 'x-trim-userid': 'a', 'x-trim-isadmin': 'true', 'x-tingyu': '1', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.deepEqual(await (await post('dlna/discover')).json(), [{ id: 'ok', name: '电视', address: '192.168.1.30' }]);
  assert.equal((await post('output', { type: 'dlna', id: 'ok', volume: 10 })).status, 200);
  assert.deepEqual(engine.data.speaker, { type: 'dlna', id: 'ok', name: '电视', address: '192.168.1.30' });
});

test('DLNA 发现失败不覆盖已保存输出，状态保留播放队列字段', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: time(0) });
  const home = temp(t);
  const output = fakeDlna({ discover: async () => { throw new Error('网络不可达'); } });
  const { engine, server, shutdown } = await application({ home, data: home, roots: [], dlna: output });
  t.after(shutdown);
  engine.save({ speaker: dlna, volume: 25 });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port + '/app/tingyu/';
  const post = (route, body = {}) => fetch(base + route, {
    method: 'POST',
    headers: { 'x-trim-userid': 'a', 'x-trim-isadmin': 'true', 'x-tingyu': '1', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal((await post('dlna/discover')).status, 400);
  assert.deepEqual(engine.data.speaker, dlna);
  const status = await (await fetch(base + 'status', {
    headers: { 'x-trim-userid': 'a', 'x-trim-isadmin': 'true' },
  })).json();
  assert.deepEqual(status.speaker, dlna);
  assert.equal(status.volume, 25);
  assert.equal(status.playback.state, 'idle');
  assert.equal(status.playback.position, 0);
});

test('音箱实体键暂停同步为 NAS 暂停，恢复复用同一会话并冻结进度', async t => {
  const sessions = [];
  let confirm;
  const output = fakeDlna({
    play: (_track, _r, _v, signal, _s, position, _sp, onState, controls) => {
      const session = { position, resumes: 0, onState };
      sessions.push(session);
      controls.resume = () => {
        session.resumes++;
        // The device only confirms PLAYING on its next transport poll.
        return new Promise(done => { confirm = () => { onState('playing'); done(); }; });
      };
      onState('playing');
      return once(signal, 'abort');
    },
  });
  const { engine } = fixture(t, { output, speaker: dlna });
  t.after(() => engine.stop());
  void engine.start(['track-a']);
  await settle();
  assert.equal(engine.playback.state, 'playing');
  assert.equal(output.calls.play.length, 1);
  // Repeated confirmations must not restart the progress or log again.
  sessions[0].onState('playing');
  sessions[0].onState('playing');
  const before = engine.position();

  sessions[0].onState('paused');
  assert.equal(engine.playback.state, 'paused');
  const frozen = engine.status().playback.position;
  assert.ok(frozen >= before - 0.001);
  await delay(30);
  assert.equal(engine.status().playback.position, frozen);

  engine.control('resume');
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].resumes, 1);
  // Not before the device answers.
  assert.equal(engine.playback.state, 'paused');
  confirm();
  await settle();
  assert.equal(engine.playback.state, 'playing');
  assert.equal(output.calls.play.length, 1);
  assert.equal(sessions[0].position, 0);
  const resumed = engine.position();
  await delay(20);
  assert.ok(engine.position() > resumed);
  engine.stop();
  assert.equal(engine.data.events.filter(event => /开始播放/.test(event.message)).length, 1);
});

test('NAS 暂停走同一会话的 AVTransport Pause，设备端恢复播放同步', async t => {
  let session;
  const output = fakeDlna({
    play: (_track, _r, _v, signal, _s, position, _sp, onState, controls) => {
      session = { position, pauses: 0, resumes: 0, signal, onState };
      controls.pause = async () => { session.pauses++; onState('paused'); };
      controls.resume = async () => { session.resumes++; onState('playing'); };
      onState('playing');
      return once(signal, 'abort');
    },
  });
  const { engine } = fixture(t, { output, speaker: dlna });
  t.after(() => engine.stop());
  void engine.start(['track-a', 'track-b']);
  await settle();

  engine.control('pause');
  await settle();
  assert.equal(session.pauses, 1);
  assert.equal(session.signal.aborted, false);
  assert.equal(engine.playback.state, 'paused');

  // The listener resumes on the speaker itself: no NAS Play is sent.
  session.onState('playing');
  assert.equal(engine.playback.state, 'playing');
  assert.equal(output.calls.play.length, 1);

  // Pause and resume from the NAS keeps using the same session.
  engine.control('pause');
  await settle();
  assert.equal(session.pauses, 2);
  engine.control('resume');
  await settle();
  assert.equal(session.resumes, 1);
  assert.equal(engine.playback.state, 'playing');
  assert.equal(output.calls.play.length, 1);
  assert.equal(session.signal.aborted, false);

  // The "转到本机接着听" handoff (pause with a track id) still releases it.
  engine.control('pause', 'track-a');
  assert.equal(session.signal.aborted, true);
  assert.equal(engine.playback.state, 'paused');
});

test('暂停中定位会释放旧会话，恢复时按新位置重新投放', async t => {
  const plays = [];
  const output = fakeDlna({
    play: (track, _r, _v, signal, _s, position, _sp, onState, controls) => {
      const entry = { id: track.id, position, signal, onState, resumed: false };
      plays.push(entry);
      controls.resume = async () => { entry.resumed = true; };
      onState('playing');
      return once(signal, 'abort');
    },
  });
  const { engine } = fixture(t, { output, speaker: dlna });
  t.after(() => engine.stop());
  void engine.start(['track-a']);
  await settle();
  plays[0].onState('paused');
  assert.equal(engine.playback.state, 'paused');

  engine.control('seek', 30);
  assert.equal(plays[0].signal.aborted, true);
  assert.equal(engine.playback.state, 'paused');
  assert.equal(engine.status().playback.position, 30);

  engine.control('resume');
  await settle();
  assert.equal(plays.length, 2);
  assert.equal(plays[0].resumed, false);
  assert.equal(plays[1].position, 30);
  assert.equal(engine.playback.state, 'playing');
});

test('暂停中切歌与停止释放旧会话，旧状态回调不影响下一首', async t => {
  const plays = [];
  const output = fakeDlna({
    play: (track, _r, _v, signal, _s, _p, _sp, onState) => {
      const entry = { id: track.id, signal, onState };
      plays.push(entry);
      onState('playing');
      if (track.id === 'track-a') onState('paused');
      return once(signal, 'abort');
    },
  });
  const { engine } = fixture(t, { output, speaker: dlna });
  t.after(() => engine.stop());
  void engine.start(['track-a', 'track-b']);
  await settle();
  assert.equal(engine.playback.state, 'paused');

  engine.control('next');
  await settle();
  assert.equal(plays[0].signal.aborted, true);
  assert.equal(engine.playback.title, '林间来信');
  assert.equal(engine.playback.state, 'playing');

  // A late report from the released session must not touch the new track.
  plays[0].onState('playing');
  plays[0].onState('paused');
  assert.equal(engine.playback.state, 'playing');
  assert.equal(engine.playback.title, '林间来信');
  assert.equal(engine.playback.index, 1);

  engine.stop();
  assert.equal(plays[1].signal.aborted, true);
  assert.equal(engine.status().playback.state, 'idle');
});

test('音箱暂停后恢复命令失败时按记录位置自动重新投放', async t => {
  const plays = [];
  const output = fakeDlna({
    play: (_track, _r, _v, signal, _s, position, _sp, onState, controls) => {
      plays.push({ position, signal });
      controls.resume = async () => { throw new Error('设备未响应'); };
      onState('playing');
      if (plays.length === 1) onState('paused');
      return once(signal, 'abort');
    },
  });
  const { engine } = fixture(t, { output, speaker: dlna });
  t.after(() => engine.stop());
  void engine.start(['track-a'], null, false, { position: 25 });
  await settle();
  engine.control('resume');
  await delay(20);
  assert.equal(plays[0].signal.aborted, true);
  assert.match(engine.data.events.find(event => /恢复播放失败/.test(event.message)).message, /恢复播放失败/);
  assert.equal(plays.length, 2);
  assert.ok(plays[1].position >= 25 && plays[1].position < 26);
  assert.equal(engine.playback.state, 'playing');
});

test('过时的恢复失败不会停止下一首', async t => {
  const signals = [];
  let rejectOld;
  const output = fakeDlna({
    play: (track, _r, _v, signal, _s, _p, _sp, onState, controls) => {
      signals.push(signal);
      controls.resume = () => new Promise((_, fail) => { rejectOld = fail; });
      onState('playing');
      if (track.id === 'track-a') onState('paused');
      return once(signal, 'abort');
    },
  });
  const { engine } = fixture(t, { output, speaker: dlna });
  t.after(() => engine.stop());
  void engine.start(['track-a', 'track-b']);
  await settle();
  engine.control('resume');
  engine.control('next');
  await settle();
  assert.equal(engine.playback.title, '林间来信');
  rejectOld(new Error('迟到的失败'));
  await settle();
  assert.equal(signals[0].aborted, true);
  assert.equal(signals[1].aborted, false);
  assert.equal(engine.playback.state, 'playing');
});

test('跨曲共用控制器时，上一首迟到的暂停失败不会释放下一首', async t => {
  const plays = [];
  let rejectPause, releaseFirst;
  const output = fakeDlna({
    play: (track, _r, _v, signal, _s, _p, _sp, onState, controls) => {
      const entry = { id: track.id, signal };
      plays.push(entry);
      if (track.id === 'track-a') {
        controls.pause = () => new Promise((_, fail) => { rejectPause = fail; });
        onState('playing');
        return new Promise(done => { releaseFirst = done; });
      }
      onState('playing');
      return once(signal, 'abort');
    },
  });
  const { engine } = fixture(t, { output, speaker: dlna });
  t.after(() => engine.stop());
  void engine.start(['track-a', 'track-b']);
  await settle();
  engine.control('pause');
  await settle();
  assert.equal(engine.playback.state, 'paused');
  // The first track runs out and the next track reuses the same controller.
  releaseFirst();
  await settle();
  assert.equal(engine.playback.state, 'playing');
  assert.equal(engine.playback.index, 1);
  rejectPause(new Error('迟到的暂停失败'));
  await settle();
  assert.equal(plays.length, 2);
  assert.equal(plays[1].signal.aborted, false);
  assert.equal(engine.playback.state, 'playing');
  assert.equal(engine.playback.index, 1);
});

test('跨曲共用控制器时，上一首迟到的恢复失败不会重新投放下一首', async t => {
  const plays = [];
  let rejectResume, releaseFirst;
  const output = fakeDlna({
    play: (track, _r, _v, signal, _s, _p, _sp, onState, controls) => {
      plays.push({ id: track.id, signal });
      if (track.id === 'track-a') {
        controls.resume = () => new Promise((_, fail) => { rejectResume = fail; });
        onState('playing');
        onState('paused');
        return new Promise(done => { releaseFirst = done; });
      }
      onState('playing');
      return once(signal, 'abort');
    },
  });
  const { engine } = fixture(t, { output, speaker: dlna });
  t.after(() => engine.stop());
  void engine.start(['track-a', 'track-b']);
  await settle();
  assert.equal(engine.playback.state, 'paused');
  engine.control('resume');
  releaseFirst();
  await settle();
  assert.equal(engine.playback.state, 'playing');
  assert.equal(engine.playback.index, 1);
  rejectResume(new Error('迟到的恢复失败'));
  await settle();
  assert.equal(plays.length, 2);
  assert.equal(plays[1].signal.aborted, false);
  assert.equal(engine.playback.state, 'playing');
  assert.equal(engine.playback.index, 1);
});

test('恢复失败后的重新投放同步异常被收住，不产生未处理拒绝', async t => {
  const unhandled = [];
  const onUnhandled = error => unhandled.push(error);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  let rejectResume;
  const output = fakeDlna({
    play: (_track, _r, _v, signal, _s, _p, _sp, onState, controls) => {
      controls.resume = () => new Promise((_, fail) => { rejectResume = fail; });
      onState('playing');
      onState('paused');
      return once(signal, 'abort');
    },
  });
  const { engine } = fixture(t, { output, speaker: dlna });
  t.after(() => engine.stop());
  void engine.start(['track-a']);
  await settle();
  engine.control('resume');
  // The queued track is gone, so the re-cast validates and throws synchronously.
  engine.files.delete('track-a');
  rejectResume(new Error('设备未响应'));
  await delay(30);
  assert.deepEqual(unhandled, []);
  assert.match(engine.data.events[0].message, /恢复播放失败/);
});

test('音箱被其他来源接管时保留暂停队列，重新投放不触碰对方', async t => {
  const plays = [];
  const output = fakeDlna({
    play: (_track, _r, _v, signal, _s, position, _sp, onState) => {
      plays.push({ position, signal });
      onState('playing');
      if (plays.length === 1) {
        onState('paused');
        return new Promise((_, reject) => {
          setTimeout(() => {
            const error = new Error('设备已切换到其他播放内容，已停止投放。');
            error.takeover = true;
            error.position = 139;
            reject(error);
          }, 10);
        });
      }
      return once(signal, 'abort');
    },
  });
  const { engine } = fixture(t, { output, speaker: dlna });
  t.after(() => engine.stop());
  void engine.start(['track-a'], null, false, { position: 5 });
  await delay(40);
  assert.equal(engine.playback.state, 'paused');
  assert.equal(engine.playback.title, '潮汐');
  assert.equal(engine.playback.index, 0);
  assert.equal(engine.playback.offset, 139);
  assert.match(engine.data.events[0].message, /其他播放内容/);

  engine.control('resume');
  await delay(20);
  assert.equal(plays.length, 2);
  assert.ok(plays[1].position >= 139 && plays[1].position < 140);
  assert.equal(engine.playback.state, 'playing');
});

test('单曲循环与列表循环下，设备暂停都不会自动重播', async t => {
  for (const mode of ['repeat-one', 'repeat-all']) {
    const plays = [];
    const output = fakeDlna({
      play: (_track, _r, _v, signal, _s, _p, _sp, onState) => {
        plays.push(signal);
        onState('playing');
        onState('paused');
        return once(signal, 'abort');
      },
    });
    const { engine } = fixture(t, { output, speaker: dlna });
    void engine.start(['track-a'], null, false, { mode });
    await settle();
    assert.equal(engine.playback.state, 'paused');
    await delay(30);
    assert.equal(plays.length, 1, mode);
    assert.equal(engine.playback.index, 0, mode);
    engine.stop();
  }
});

test('暂停中的活跃 DLNA 会话仍受撤销授权与睡眠限制', async t => {
  const revoked = [];
  const first = fakeDlna({
    play: (_t, _r, _v, signal, _s, _p, _sp, onState) => {
      revoked.push(signal);
      onState('playing');
      onState('paused');
      return once(signal, 'abort');
    },
  });
  const a = fixture(t, { output: first, speaker: dlna }).engine;
  void a.start(['track-a']);
  await settle();
  assert.equal(a.playback.state, 'paused');
  a.updateCatalog({ files: new Map(), folders: [] });
  await settle();
  assert.equal(revoked[0].aborted, true);
  assert.equal(a.playback.state, 'error');
  assert.match(a.playback.message, /当前曲目已移出曲库/);

  const slept = [];
  const second = fakeDlna({
    play: (_t, _r, _v, signal, _s, _p, _sp, onState) => {
      slept.push(signal);
      onState('playing');
      onState('paused');
      return once(signal, 'abort');
    },
  });
  const b = fixture(t, { output: second, speaker: dlna }).engine;
  void b.start(['track-a']);
  await settle();
  assert.equal(b.playback.state, 'paused');
  b.control('sleep', 1);
  b.tick(b.status().sleep);
  assert.equal(slept[0].aborted, true);
  assert.equal(b.status().playback.state, 'idle');
});

// A SOAP renderer whose Play may be acknowledged with 200 while the transport
// stays on the paused/stopped track, as observed on 0.2.8.
async function soapFixture(t, options = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tingyu-dlna-soap-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mediaPath = join(dir, '夜航.mp3');
  writeFileSync(mediaPath, '0123456789');
  let clock = 0;
  const device = {
    transport: 'STOPPED', commands: [], seeks: [], urls: [], uri: '', uploads: 0,
    played: false, plays: 0, progress: false, relTime: options.relTime ?? '00:00:13',
    duration: options.duration ?? '00:30:36',
    ignoreResume: options.ignoreResume ?? false,
    // Simulate real position movement from a NAS resume on. `stallPlay` makes
    // only that Play report PLAYING while frozen; `stallFrom` freezes from
    // that Play on, so a re-cast can be stuck too.
    advance: options.advance ?? 0,
    advanceFromPlay: options.advanceFromPlay ?? 2,
    stallPlay: options.stallPlay ?? 0,
    stallFrom: options.stallFrom ?? 0,
    pauseToStopped: options.pauseToStopped ?? false,
  };
  const envelope = inner => '<?xml version="1.0"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>' +
    inner + '</s:Body></s:Envelope>';
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const action = /<u:([A-Za-z0-9]+)/.exec(body)?.[1] ?? '';
    const value = tag => dlnaModule._internals.xmlValue(body, tag);
    const respond = xml => {
      res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' });
      res.end(xml);
    };
    if (action === 'SetAVTransportURI') {
      device.commands.push(action);
      device.uri = value('CurrentURI') ?? '';
      device.urls.push(device.uri);
      device.uploads++;
      device.transport = 'STOPPED';
      respond(envelope('<u:SetAVTransportURIResponse/>'));
    } else if (action === 'Play') {
      device.commands.push(action);
      device.plays++;
      const ignored = device.played && (device.ignoreResume === true ||
        (device.ignoreResume === 'same-uri' && device.uploads === 1));
      if (!ignored) {
        device.transport = 'PLAYING';
        device.played = true;
        device.progress = !((device.stallPlay && device.plays === device.stallPlay) ||
          (device.stallFrom && device.plays >= device.stallFrom));
      }
      respond(envelope('<u:PlayResponse/>'));
    } else if (action === 'Pause') {
      device.commands.push(action);
      device.transport = device.pauseToStopped ? 'STOPPED' : 'PAUSED_PLAYBACK';
      respond(envelope('<u:PauseResponse/>'));
    } else if (action === 'Stop') {
      device.commands.push(action);
      device.transport = 'STOPPED';
      respond(envelope('<u:StopResponse/>'));
    } else if (action === 'Seek') {
      device.commands.push(action);
      device.seeks.push(value('Target'));
      device.relTime = device.seeks.at(-1);
      respond(envelope('<u:SeekResponse/>'));
    } else if (action === 'GetPositionInfo') {
      if (device.advance && device.progress && device.transport === 'PLAYING' &&
          device.plays >= device.advanceFromPlay) {
        device.relTime = dlnaModule._internals.formatTime(secondsOf(device.relTime) + device.advance);
      }
      respond(envelope('<u:GetPositionInfoResponse>' +
        '<TrackDuration>' + device.duration + '</TrackDuration>' +
        '<RelTime>' + device.relTime + '</RelTime>' +
        '<TrackURI>' + dlnaModule._internals.escapeXml(device.uri) + '</TrackURI>' +
        '</u:GetPositionInfoResponse>'));
    } else if (action === 'GetTransportInfo') {
      respond(envelope('<u:GetTransportInfoResponse>' +
        '<CurrentTransportState>' + device.transport + '</CurrentTransportState>' +
        '<CurrentTransportStatus>OK</CurrentTransportStatus>' +
        '</u:GetTransportInfoResponse>'));
    } else {
      respond(envelope('<u:OK/>'));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const renderer = {
    id: dlna.id, name: dlna.name, address: '127.0.0.1',
    av: { url: base + '/av', type: 'urn:schemas-upnp-org:service:AVTransport:1' },
    rc: { url: base + '/rc', type: 'urn:schemas-upnp-org:service:RenderingControl:1' },
  };
  dlnaModule._setAdapters({ localAddress: () => '127.0.0.1', now: () => clock,
    pause: async ms => { clock += ms; } });
  t.after(() => dlnaModule._resetAdapters());
  const output = { ...dlnaModule, connect: async () => renderer };
  const engine = new Engine(join(temp(t), 'state.json'), {}, output);
  engine.files.set('track-a', { id: 'track-a', title: '潮汐', path: mediaPath });
  engine.files.set('track-b', { id: 'track-b', title: '林间来信', path: mediaPath });
  engine.save({ speaker: dlna });
  return { engine, device, advance: ms => { clock += ms; } };
}

async function waitPlayback(engine, check, message, rounds = 400) {
  for (let i = 0; i < rounds; i++) {
    if (check()) return;
    await delay(5);
  }
  throw new Error(message + ' ' + JSON.stringify(engine.playback));
}

test('真实 SOAP 音箱暂停再恢复：同一会话、无 Stop 与重投，随后正常曲终', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tingyu-dlna-soap-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mediaPath = join(dir, '夜航.mp3');
  writeFileSync(mediaPath, '0123456789');

  let clock = 0;
  const device = { transport: 'STOPPED', commands: [], polls: 0, stopAfterPolls: 0 };
  const envelope = inner => '<?xml version="1.0"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>' +
    inner + '</s:Body></s:Envelope>';
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const action = /<u:([A-Za-z0-9]+)/.exec(body)?.[1] ?? '';
    const value = tag => dlnaModule._internals.xmlValue(body, tag);
    const respond = xml => {
      res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' });
      res.end(xml);
    };
    if (action === 'SetAVTransportURI') {
      device.commands.push(action);
      device.transport = 'STOPPED';
      respond(envelope('<u:SetAVTransportURIResponse/>'));
    } else if (action === 'Play') {
      device.commands.push(action);
      device.transport = 'PLAYING';
      device.polls = 0;
      respond(envelope('<u:PlayResponse/>'));
    } else if (action === 'Pause') {
      device.commands.push(action);
      device.transport = 'PAUSED_PLAYBACK';
      respond(envelope('<u:PauseResponse/>'));
    } else if (action === 'Stop') {
      device.commands.push(action);
      device.transport = 'STOPPED';
      respond(envelope('<u:StopResponse/>'));
    } else if (action === 'Seek') {
      device.commands.push(action);
      respond(envelope('<u:SeekResponse/>'));
    } else if (action === 'GetTransportInfo') {
      if (device.transport === 'PLAYING' && device.stopAfterPolls &&
          ++device.polls >= device.stopAfterPolls) {
        device.transport = 'STOPPED';
      }
      respond(envelope('<u:GetTransportInfoResponse>' +
        '<CurrentTransportState>' + device.transport + '</CurrentTransportState>' +
        '<CurrentTransportStatus>OK</CurrentTransportStatus>' +
        '</u:GetTransportInfoResponse>'));
    } else {
      respond(envelope('<u:OK/>'));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const renderer = {
    id: dlna.id, name: dlna.name, address: '127.0.0.1',
    av: { url: base + '/av', type: 'urn:schemas-upnp-org:service:AVTransport:1' },
    rc: { url: base + '/rc', type: 'urn:schemas-upnp-org:service:RenderingControl:1' },
  };
  dlnaModule._setAdapters({ localAddress: () => '127.0.0.1', now: () => clock,
    pause: async ms => { clock += ms; } });
  t.after(() => dlnaModule._resetAdapters());
  const output = { ...dlnaModule, connect: async () => renderer };
  const engine = new Engine(join(temp(t), 'state.json'), {}, output);
  engine.files.set('track-a', { id: 'track-a', title: '潮汐', path: mediaPath });
  engine.save({ speaker: dlna });
  const done = engine.start(['track-a']);
  for (let i = 0; i < 400 && engine.playback.state !== 'playing'; i++) await delay(5);
  assert.equal(engine.playback.state, 'playing');

  // A NAS pause uses AVTransport Pause and keeps the same session.
  engine.control('pause');
  for (let i = 0; i < 200 && !device.commands.includes('Pause'); i++) await delay(5);
  assert.equal(engine.playback.state, 'paused');
  assert.equal(device.commands.filter(name => name === 'Pause').length, 1);
  assert.equal(device.commands.includes('Stop'), false);
  // The listener resumes playback on the speaker itself.
  device.transport = 'PLAYING';
  device.polls = 0;
  for (let i = 0; i < 400 && engine.playback.state !== 'playing'; i++) await delay(5);
  assert.equal(engine.playback.state, 'playing');
  assert.equal(device.commands.filter(name => name === 'Play').length, 1);

  // The speaker's own pause key reports PAUSED_PLAYBACK and stays paused well
  // past the 15 second start timeout.
  device.transport = 'PAUSED_PLAYBACK';
  for (let i = 0; i < 400 && engine.playback.state !== 'paused'; i++) await delay(5);
  assert.equal(engine.playback.state, 'paused');
  const longPause = clock + 16000;
  for (let i = 0; i < 800 && clock < longPause; i++) await delay(5);
  assert.ok(clock >= longPause, '设备暂停后仍应继续轮询，而不是启动超时');
  assert.equal(engine.playback.state, 'paused');
  const frozen = engine.position();
  await delay(20);
  assert.equal(engine.position(), frozen);

  engine.control('resume');
  for (let i = 0; i < 400 && engine.playback.state !== 'playing'; i++) await delay(5);
  assert.equal(engine.playback.state, 'playing');
  assert.equal(device.commands.filter(name => name === 'SetAVTransportURI').length, 1);
  assert.equal(device.commands.filter(name => name === 'Play').length, 2);
  assert.equal(device.commands.includes('Stop'), false);
  assert.equal(device.commands.includes('Seek'), false);

  device.stopAfterPolls = 1;
  await Promise.race([done, delay(5000).then(() => { throw new Error('投放未按预期结束'); })]);
  assert.equal(engine.playback.state, 'idle');
  assert.match(engine.data.events.find(event => /开始播放/.test(event.message)).message, /潮汐/);
  assert.match(engine.data.events[0].message, /播放完毕/);
});

test('显式 NAS 继续被设备忽略时按暂停进度重投一次，保留队列与时限', async t => {
  // The first resume is ignored. Only the fresh cast advances after its Seek,
  // and that real movement is what makes it report playing.
  const { engine, device, advance } = await soapFixture(t, {
    ignoreResume: 'same-uri', advance: 1, advanceFromPlay: 3,
  });
  t.after(() => engine.stop());
  const deadline = Date.now() + 600000;
  void engine.start(['track-a', 'track-b'], null, false, { mode: 'repeat-all', deadline });
  await waitPlayback(engine, () => engine.playback.state === 'playing', '未开始播放');

  device.transport = 'PAUSED_PLAYBACK';
  await waitPlayback(engine, () => engine.playback.state === 'paused', '未进入暂停');
  await waitPlayback(engine, () => engine.playback.offset === 13, '暂停进度未校准');
  const ids = [...engine.playback.ids];
  assert.equal(device.commands.filter(name => name === 'SetAVTransportURI').length, 1);
  assert.equal(device.commands.filter(name => name === 'Play').length, 1);

  engine.control('resume');
  await waitPlayback(engine, () => engine.playback.state === 'playing', '设备忽略继续后未重新投放');

  // Same track and queue at the frozen progress, with one Seek; the queue's
  // mode, index and deadline are untouched.
  assert.deepEqual(engine.playback.ids, ids);
  assert.equal(engine.playback.index, 0);
  assert.equal(engine.playback.mode, 'repeat-all');
  assert.equal(engine.playback.speed, 1);
  assert.equal(engine.playback.deadline, deadline);
  assert.equal(device.commands.filter(name => name === 'SetAVTransportURI').length, 2);
  assert.deepEqual(device.seeks, ['00:00:13']);
  assert.ok(secondsOf(device.relTime) > 13);
  // Initial Play, the ignored resume Play, then the re-cast Play.
  assert.equal(device.commands.filter(name => name === 'Play').length, 3);
  assert.match(engine.data.events.find(event => /恢复播放失败/.test(event.message)).message,
    /未继续播放/);
  // The abandoned cast is released before the new one.
  await assert.rejects(fetch(device.urls[0]));

  // Only one re-cast, even after more time passes.
  advance(60000);
  await delay(50);
  assert.equal(device.commands.filter(name => name === 'SetAVTransportURI').length, 2);
  assert.equal(device.commands.filter(name => name === 'Play').length, 3);
});

test('重投后设备仍忽略 Play 时只重投一次并以可见错误结束', async t => {
  const { engine, device, advance } = await soapFixture(t, { ignoreResume: true });
  t.after(() => engine.stop());
  void engine.start(['track-a', 'track-b']);
  await waitPlayback(engine, () => engine.playback.state === 'playing', '未开始播放');

  device.transport = 'PAUSED_PLAYBACK';
  await waitPlayback(engine, () => engine.playback.state === 'paused', '未进入暂停');
  await waitPlayback(engine, () => engine.playback.offset === 13, '暂停进度未校准');

  engine.control('resume');
  await waitPlayback(engine, () => engine.playback.state === 'error', '重投卡住时未报错');
  assert.match(engine.playback.message, /未开始播放/);
  // The failed recovery keeps the original queue and frozen progress.
  assert.deepEqual(engine.playback.ids, ['track-a', 'track-b']);
  assert.equal(engine.playback.index, 0);
  assert.equal(engine.playback.offset, 13);
  assert.equal(engine.playback.mode, 'normal');
  assert.equal(engine.status().playback.position, 13);
  assert.match(engine.data.events.find(event => /未继续播放/.test(event.message)).message,
    /恢复播放失败/);
  assert.equal(device.commands.filter(name => name === 'SetAVTransportURI').length, 2);
  // Initial Play, the ignored resume Play and the one ignored re-cast Play.
  assert.equal(device.commands.filter(name => name === 'Play').length, 3);
  assert.deepEqual(device.seeks, ['00:00:13']);

  // No retry loop after the visible failure.
  advance(120000);
  await delay(80);
  assert.equal(device.commands.filter(name => name === 'SetAVTransportURI').length, 2);
  assert.equal(device.commands.filter(name => name === 'Play').length, 3);
});

test('继续尚未确认时再次暂停会取消等待，不会因设备忽略继续而重投', async t => {
  const { engine, device, advance } = await soapFixture(t, { ignoreResume: 'same-uri' });
  t.after(() => engine.stop());
  void engine.start(['track-a', 'track-b']);
  await waitPlayback(engine, () => engine.playback.state === 'playing', '未开始播放');

  device.transport = 'PAUSED_PLAYBACK';
  await waitPlayback(engine, () => engine.playback.state === 'paused', '未进入暂停');
  await waitPlayback(engine, () => engine.playback.offset === 13, '暂停进度未校准');

  // The 0.2.8 report: resume is still unconfirmed and the NAS pauses again.
  engine.control('resume');
  engine.control('pause');
  advance(60000);
  await delay(80);

  assert.equal(engine.playback.state, 'paused');
  assert.equal(engine.playback.offset, 13);
  assert.equal(device.commands.filter(name => name === 'SetAVTransportURI').length, 1);
  assert.equal(device.commands.filter(name => name === 'Play').length, 2);
  assert.equal(device.commands.filter(name => name === 'Pause').length, 1);
  assert.equal(engine.data.events.some(event => /恢复播放失败/.test(event.message)), false);
});

test('恢复等待期间改选播放输出时保留暂停队列，不向新设备重投', async t => {
  const { engine, device } = await soapFixture(t, { ignoreResume: 'same-uri' });
  t.after(() => engine.stop());
  void engine.start(['track-a', 'track-b']);
  await waitPlayback(engine, () => engine.playback.state === 'playing', '未开始播放');

  device.transport = 'PAUSED_PLAYBACK';
  await waitPlayback(engine, () => engine.playback.state === 'paused', '未进入暂停');
  await waitPlayback(engine, () => engine.playback.offset === 13, '暂停进度未校准');

  engine.control('resume');
  engine.save({ speaker: { type: 'dlna', id: 'uuid:other', name: '另一台电视', address: '127.0.0.1' } });
  await delay(120);

  assert.equal(engine.playback.state, 'paused');
  assert.equal(engine.playback.offset, 13);
  assert.deepEqual(engine.playback.ids, ['track-a', 'track-b']);
  assert.equal(device.commands.filter(name => name === 'SetAVTransportURI').length, 1);
  assert.equal(device.commands.filter(name => name === 'Play').length, 2);
  assert.equal(engine.data.events.some(event => /播放输出已更改/.test(event.message)), true);
});

test('NAS 继续遇到假 PLAYING 时按冻结进度重投一次，随后暂停续播都正常', async t => {
  for (const pauseToStopped of [false, true]) {
    const { engine, device, advance } = await soapFixture(t, {
      relTime: '00:00:18', duration: '00:10:00',
      stallPlay: 2, advance: 1, pauseToStopped,
    });
    t.after(() => engine.stop());
    const deadline = Date.now() + 600000;
    void engine.start(['track-a', 'track-b'], null, false, { mode: 'repeat-all', deadline });
    await waitPlayback(engine, () => engine.playback.state === 'playing', '未开始播放');
    const ids = [...engine.playback.ids];

    // Step 1: pause from the NAS; the renderer reports PAUSED or early STOPPED.
    engine.control('pause');
    await waitPlayback(engine, () => engine.playback.state === 'paused', '未进入暂停');
    await waitPlayback(engine, () => engine.playback.offset === 18, '暂停进度未校准');
    const frozen = engine.status().playback.position;

    // Step 2: first continue. The renderer answers PLAYING but stays at 0:18.
    // The interface stays paused and shows a pending resume.
    engine.control('resume');
    assert.equal(engine.playback.state, 'paused');
    assert.equal(engine.playback.resuming, true);
    assert.equal(engine.status().playback.position, frozen, '等待确认期间进度保持冻结');

    // Step 3: after the grace, the single guarded re-cast continues from the
    // frozen position with the same queue, index, mode and deadline.
    await waitPlayback(engine, () => engine.playback.state === 'playing', '假 PLAYING 未重投恢复');
    assert.deepEqual(engine.playback.ids, ids);
    assert.equal(engine.playback.index, 0);
    assert.equal(engine.playback.mode, 'repeat-all');
    assert.equal(engine.playback.deadline, deadline);
    assert.equal(device.commands.filter(name => name === 'SetAVTransportURI').length, 2);
    assert.deepEqual(device.seeks, ['00:00:18']);
    assert.equal(device.commands.filter(name => name === 'Play').length, 3);
    assert.ok(secondsOf(device.relTime) >= 18, '重投后应从暂停位置继续');
    // The abandoned cast is released before the new one.
    await assert.rejects(fetch(device.urls[0]));

    // Steps 4/5: pause and continue again on the recovered session are normal.
    engine.control('pause');
    await waitPlayback(engine, () => engine.playback.state === 'paused', '重投后再次暂停失败');
    engine.control('resume');
    await waitPlayback(engine, () => engine.playback.state === 'playing', '重投后再次继续失败');
    assert.equal(device.commands.filter(name => name === 'SetAVTransportURI').length, 2);
    assert.equal(device.commands.filter(name => name === 'Play').length, 4);
    assert.equal(engine.playback.resuming, undefined);

    // No extra re-cast or retry loop once playback is healthy again.
    advance(60000);
    await delay(40);
    assert.equal(device.commands.filter(name => name === 'SetAVTransportURI').length, 2);
  }
});

test('重投后设备持续假 PLAYING 时以可见错误结束并保留队列进度，不循环', async t => {
  const { engine, device, advance } = await soapFixture(t, { stallFrom: 2, advance: 1 });
  t.after(() => engine.stop());
  const deadline = Date.now() + 600000;
  void engine.start(['track-a', 'track-b'], null, false, { mode: 'repeat-all', deadline });
  await waitPlayback(engine, () => engine.playback.state === 'playing', '未开始播放');
  const ids = [...engine.playback.ids];

  engine.control('pause');
  await waitPlayback(engine, () => engine.playback.state === 'paused', '未进入暂停');
  await waitPlayback(engine, () => engine.playback.offset === 13, '暂停进度未校准');

  engine.control('resume');
  await waitPlayback(engine, () => engine.playback.state === 'error', '持续假 PLAYING 未报错');
  assert.match(engine.playback.message, /未继续播放/);
  assert.deepEqual(engine.playback.ids, ids);
  assert.equal(engine.playback.index, 0);
  assert.equal(engine.playback.offset, 13);
  assert.equal(engine.playback.mode, 'repeat-all');
  assert.equal(engine.playback.deadline, deadline);
  assert.equal(engine.status().playback.position, 13);
  assert.equal(device.commands.filter(name => name === 'SetAVTransportURI').length, 2);
  assert.equal(device.commands.filter(name => name === 'Play').length, 3);
  assert.deepEqual(device.seeks, ['00:00:13']);

  // No retry loop after the visible failure.
  advance(120000);
  await delay(80);
  assert.equal(device.commands.filter(name => name === 'SetAVTransportURI').length, 2);
  assert.equal(device.commands.filter(name => name === 'Play').length, 3);
  assert.equal(engine.playback.state, 'error');
});

test('连续点击继续只发送一次恢复请求，期间不会重复 Play', async t => {
  let finish;
  let resumes = 0;
  const output = fakeDlna({
    play: (_track, _r, _v, signal, _s, _p, _sp, onState, controls) => {
      controls.resume = () => {
        resumes++;
        return new Promise(done => { finish = done; });
      };
      onState('playing');
      onState('paused');
      return once(signal, 'abort');
    },
  });
  const { engine } = fixture(t, { output, speaker: dlna });
  t.after(() => engine.stop());
  void engine.start(['track-a']);
  await settle();
  assert.equal(engine.playback.state, 'paused');

  engine.control('resume');
  engine.control('resume');
  assert.equal(resumes, 1);
  finish(false);
  await settle();
  assert.equal(engine.playback.state, 'paused');
  assert.equal(output.calls.play.length, 1);
  engine.stop();
});

test('等待恢复时再次暂停并立即继续，旧的等待不会吞掉新的 Play', async t => {
  let finishOld;
  let finishNew;
  let resumes = 0;
  let report;
  const output = fakeDlna({
    play: (_track, _r, _v, signal, _s, _p, _sp, onState, controls) => {
      report = onState;
      controls.pause = async () => {};
      controls.resume = () => {
        resumes++;
        return new Promise(done => { if (resumes === 1) finishOld = done; else finishNew = done; });
      };
      onState('playing');
      onState('paused');
      return once(signal, 'abort');
    },
  });
  const { engine } = fixture(t, { output, speaker: dlna });
  t.after(() => engine.stop());
  void engine.start(['track-a']);
  await settle();
  assert.equal(engine.playback.state, 'paused');

  engine.control('resume');
  assert.equal(engine.playback.resuming, true);
  // A new pause invalidates the pending attempt at once; the next continue is
  // a fresh attempt with its own request, not a duplicate of the old one.
  engine.control('pause');
  engine.control('resume');
  assert.equal(resumes, 2, '新暂停后继续不能复用旧的恢复等待');
  assert.equal(engine.playback.resuming, true);

  // The old attempt settling late must not end the newer wait.
  finishOld(false);
  await settle();
  assert.equal(engine.playback.resuming, true);
  assert.equal(engine.playback.state, 'paused');

  finishNew(true);
  report('playing');
  await settle();
  assert.equal(engine.playback.state, 'playing');
  assert.equal(engine.playback.resuming, undefined);
  // The same session kept playing; no second cast was requested.
  assert.equal(output.calls.play.length, 1);
});

test('过期的继续忽略回调不会重投已经切换的下一首', async t => {
  const plays = [];
  let rejectResume;
  const output = fakeDlna({
    play: (track, _r, _v, signal, _s, _p, _sp, onState, controls) => {
      plays.push({ id: track.id, signal });
      controls.resume = () => new Promise((_, fail) => { rejectResume = fail; });
      onState('playing');
      if (track.id === 'track-a') onState('paused');
      return once(signal, 'abort');
    },
  });
  const { engine } = fixture(t, { output, speaker: dlna });
  t.after(() => engine.stop());
  void engine.start(['track-a', 'track-b']);
  await settle();
  assert.equal(engine.playback.state, 'paused');
  engine.control('resume');
  engine.control('next');
  await settle();
  assert.equal(engine.playback.title, '林间来信');

  const stale = new Error('设备未继续播放，正在按暂停位置重新投放。');
  stale.resumeIgnored = true;
  stale.position = 13;
  rejectResume(stale);
  await settle();
  assert.equal(plays.length, 2);
  assert.equal(plays[1].signal.aborted, false);
  assert.equal(engine.playback.state, 'playing');
  assert.equal(engine.playback.index, 1);
  assert.equal(output.calls.play.length, 2);
});
