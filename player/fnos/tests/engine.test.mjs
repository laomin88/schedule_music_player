import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, writeFileSync, symlinkSync, mkdirSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { setImmediate as settle } from 'node:timers/promises';
import { Engine, scan } from '../engine.mjs';
import { application } from '../server.mjs';
import { devices, ffmpegArgs } from '../audio.mjs';

const time = (minute, seconds = 0) => new Date(2026, 11, 21, 9, minute, seconds).getTime();
const speaker = { address: 'AA:BB:CC:DD:EE:FF', name: '测试音箱' };
const item = { op: 'save', hour: 9, minute: 1, action: 'play', repeat: 'once', date: '2026-12-21',
  weekdays: [], durationMinutes: null, ids: ['demo-tide'] };

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tingyu-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function fixture(t, audio) {
  const path = join(temp(t), 'state.json');
  const reload = () => {
    const engine = new Engine(path, audio);
    engine.files.set('demo-tide', { title: '潮汐' });
    return engine;
  };
  const engine = reload();
  engine.save({ speaker });
  return { engine, reload };
}

test('音乐目录忽略符号链接、隐藏文件及非媒体，刷新后 ID 稳定', async t => {
  const dir = temp(t);
  mkdirSync(join(dir,'原声'));
  writeFileSync(join(dir,'原声','一首歌.MP3'), '');
  writeFileSync(join(dir,'.private.m4a'),'');
  writeFileSync(join(dir,'private.env'),'');
  symlinkSync(join(dir,'private.env'),join(dir,'fake.mp3'));
  symlinkSync(dir,join(dir,'loop'));
  const { files } = await scan([dir], 'demo');
  assert.equal(files.size,2);
  assert.deepEqual([...files.keys()], [...(await scan([dir], 'demo')).files.keys()]);
  assert.equal([...files.values()][1].title, '一首歌');
});

test('无浏览器时服务重启后按计划播放，单次停用，重复计划当天不重播', async t => {
  const out = [];
  const { engine, reload } = fixture(t, { connect: async addr => assert.equal(addr, speaker.address),
    play: async track => out.push(track.title) });
  engine.edit(item, time(0));
  engine.edit({ ...item, repeat:'weekdays', minute:2 }, time(0));
  const restarted = reload();
  restarted.tick(time(1));
  await settle();
  assert.equal(restarted.data.schedules[0].enabled, false);
  restarted.tick(time(2,10));
  await settle();
  reload().tick(time(2, 15));
  await settle();
  assert.deepEqual(out, ['潮汐','潮汐']);
});

test('迟到超过 60 秒跳过，非法计划不会写入', async t => {
  const { engine } = fixture(t, {});
  for (const bad of [{ hour: 24 }, { minute: -1 }, { repeat: 'custom', weekdays: [7] },
    { ids: ['../secret'] }, { durationMinutes: 0 }, { date: '2026-02-30' }]) {
    assert.throws(() => engine.edit({ ...item, ...bad }, time(0)));
  }
  assert.equal(engine.data.schedules.length, 0);
  engine.edit(item, time(0));
  engine.tick(time(2, 1));
  assert.match(engine.data.events[0].message, /跳过/);
});

test('停止任务中断连接，过时回调不会触发播放', async t => {
  let release, played = false;
  const { engine } = fixture(t, {
    connect: () => new Promise(done => { release = done; }),
    play: () => { played = true; },
  });
  engine.edit({ ...item, action:'stop' }, time(0));
  const start = engine.start(item.ids);
  engine.tick(time(1));
  release();
  await start;
  assert.equal(engine.playback.state, 'idle');
  assert.equal(played, false);
});

test('时长到期时中止正在播放的任务，试听限制音量与时长', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: time(0) });
  let current;
  const { engine } = fixture(t, { connect: async () => {},
    play: async (track, addr, volume, signal, seconds) => {
      current = { volume, seconds, signal };
      if (!seconds) await once(signal, 'abort');
    } });
  await engine.start(item.ids, null, true);
  assert.equal(current.volume, 15);
  assert.equal(current.seconds, 5);
  const start = engine.start(item.ids, 1);
  await settle();
  assert.equal(current.signal.aborted, false);
  t.mock.timers.tick(60000);
  await start;
  assert.equal(current.signal.aborted, true);
  assert.equal(engine.playback.state, 'idle');
});

test('音箱不可用时不切换设备，错误写入历史', async t => {
  let played = false;
  const { engine, reload } = fixture(t, { connect: async () => { throw new Error('音箱断开'); },
    play: () => { played = true; } });
  await engine.start(item.ids);
  assert.equal(played, false);
  assert.match(reload().data.events[0].message, /音箱断开/);
});

test('蓝牙输出参数仅允许有效地址与有限音量', () => {
  assert.deepEqual(devices('Device AA:BB:CC:DD:EE:FF 测试音箱\nDevice invalid test'), [speaker]);
  assert.throws(() => ffmpegArgs('bad', 30));
  assert.throws(() => ffmpegArgs(speaker.address, 101));
  assert.equal(ffmpegArgs(speaker.address, 20).at(-1), 'bluealsa:DEV=AA:BB:CC:DD:EE:FF,PROFILE=a2dp');
});

test('网关仅限管理员，私有文件不可访问，跨站请求拒绝，曲库不暴露文件路径', async t => {
  const home = temp(t);
  writeFileSync(join(home,'tide.m4a'),'');
  const { server, shutdown } = await application({ home, data: home, roots: [],
    audio: { inspect: async () => ({ speakers:[speaker], issues: [] }) } });
  t.after(shutdown);
  server.listen(0,'127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port + '/app/tingyu/';
  const headers = { 'X-Trim-Userid':'1000', 'X-Trim-Isadmin':'true', 'X-Tingyu':'1', 'Content-Type':'application/json' };
  const post = (path, body, extra) => fetch(base + path, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  assert.equal((await fetch(base+'status')).status,403);
  assert.equal((await fetch(base+'status',{headers:{...headers,'X-Trim-Isadmin':'false'}})).status,403);
  assert.equal((await fetch(base+'state.json',{headers})).status,404);
  assert.equal((await post('plan',item,{'Sec-Fetch-Site':'cross-site'})).status,403);
  assert.equal((await post('play',{id:'demo-tide'})).status,400);
  assert.equal((await post('inspect',{})).status,200);
  assert.equal((await post('output',{address:speaker.address,volume:15})).status,200);
  assert.equal((await post('output',{address:'fake',volume:15})).status,400);
  const library = await (await fetch(base+'library',{headers})).json();
  assert.equal(library.tracks[0].path,undefined);
  assert.equal((await post('plan',{...item,repeat:'daily'})).status,200);
  const status = await (await fetch(base+'status',{headers})).json();
  assert.equal(status.schedules.length,1);
});

test('只有本次搜索的管理员可在两分钟内配对，连接成功不改动保存的输出', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: time(0) });
  const home = temp(t);
  writeFileSync(join(home, 'tide.m4a'), '');
  const calls = [];
  let ready = false;
  const { engine, server, shutdown } = await application({ home, data: home, roots: [], audio: {
    discover: async () => [speaker],
    pair: async address => { calls.push('pair ' + address); },
    connect: async address => { calls.push('connect ' + address); ready = true; },
    inspect: async () => ({ speakers: ready ? [{ ...speaker, connected: true }] : [], issues: [] }),
  } });
  t.after(shutdown);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const post = (route, body = {}, user = 'a') => fetch('http://127.0.0.1:' + server.address().port + '/app/tingyu/' + route, {
    method:'POST', headers:{'x-trim-userid':user, 'x-trim-isadmin':'true', 'x-tingyu':'1', 'content-type':'application/json'},
    body: JSON.stringify(body),
  });
  const data = { address:speaker.address, pair:true };
  assert.equal((await post('connect', data)).status, 400);
  assert.deepEqual(await (await post('discover')).json(), [speaker]);
  assert.equal((await post('connect', data, 'b')).status, 400);
  assert.equal((await post('connect', { ...data, address: '00:00:00:00:00:01' })).status, 400);
  t.mock.timers.tick(120001);
  assert.equal((await post('connect', data)).status, 400);
  assert.deepEqual(calls, []);
  await post('discover');
  assert.equal((await post('connect', data)).status, 200);
  assert.equal((await post('connect', data)).status, 400);
  assert.equal((await post('connect', { address: speaker.address })).status, 200);
  assert.deepEqual(calls, ['pair ' + data.address, 'connect ' + data.address, 'connect ' + data.address]);
  assert.equal(engine.data.speaker, null);
  assert.equal((await post('output', { address: speaker.address, volume: 12 })).status, 200);
  assert.deepEqual(engine.data.speaker, speaker);
});
