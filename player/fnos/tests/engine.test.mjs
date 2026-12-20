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
  weekdays: [], durationMinutes: null, ids: ['track-a'] };

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tingyu-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function fixture(t, audio) {
  const path = join(temp(t), 'state.json');
  const reload = () => {
    const engine = new Engine(path, audio);
    engine.files.set('track-a', { title: '潮汐' });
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
  const { files } = await scan([dir]);
  assert.equal(files.size,1);
  assert.deepEqual([...files.keys()], [...(await scan([dir])).files.keys()]);
  assert.equal([...files.values()][0].title, '一首歌');
});

test('旧配置可新建 NAS 歌单，重启后保留顺序，编辑和删除不改变已保存的计划', t => {
  const { engine, reload } = fixture(t, {});
  const { playlists, ...legacy } = engine.data;
  writeFileSync(engine.path, JSON.stringify(legacy));
  const upgraded = reload();
  assert.deepEqual(upgraded.data.playlists, []);
  upgraded.files.set('track-b', { title:'星光' });
  const ids = ['track-b', 'track-a'];
  upgraded.editPlaylist({op:'save', name:'  夜曲  ', ids});
  const restored = reload();
  assert.deepEqual(restored.data.speaker, speaker);
  const [list] = restored.data.playlists;
  assert.equal(list.name, '夜曲');
  assert.deepEqual(list.ids, ids);
  assert.throws(() => restored.editPlaylist({...list, op:'save'}), /有效/);
  restored.files = upgraded.files;
  restored.edit({...item, ids:list.ids, playlistName:list.name}, time(0));
  restored.editPlaylist({...list, op:'save', name:'晚安', ids:['track-a']});
  const [changed] = restored.data.playlists;
  assert.equal(changed.id, list.id);
  assert.equal(changed.name, '晚安');
  assert.throws(() => restored.editPlaylist({...list, op:'save'}), /已更改/);
  assert.throws(() => restored.editPlaylist({...list, op:'delete'}), /已更改/);
  restored.editPlaylist({...changed, op:'delete'});
  assert.throws(() => restored.editPlaylist({...changed, op:'save'}), /删除/);
  const { data } = reload();
  assert.deepEqual(data.playlists, []);
  assert.equal(data.schedules[0].playlistName, '夜曲');
  assert.deepEqual(data.schedules[0].ids, ids);
});

test('NAS 歌单允许先建空歌单，拒绝重名、无效或重复曲目，最多 500 首', t => {
  const { engine, reload } = fixture(t, {});
  const create = (name, ids = []) => engine.editPlaylist({op:'save', name, ids});
  create('收藏');
  for (const name of [' ', ' 收藏 ', '长'.repeat(61), 42]) assert.throws(() => create(name));
  const ids = Array.from({length:501}, (_,i) => 'track-' + i);
  for (const id of ids) engine.files.set(id, {title:id});
  for (const bad of [ids, null, 'track-a', ['track-a','track-a'], ['file:///song'], ['https://example.com/song']]) {
    assert.throws(() => create('新歌', bad), /有效/);
  }
  create('新歌', ids.slice(0,500));
  assert.deepEqual(reload().data.playlists.map(list => list.ids.length), [0, 500]);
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
  const music = temp(t);
  let sample;
  const { server, shutdown } = await application({ home, data: home, roots: [music],
    audio: { inspect: async () => ({ speakers:[speaker], issues: [] }), connect: async () => {},
      play: async track => { sample = track.title; } } });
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
  assert.equal((await post('play',{id:'track-a'})).status,400);
  assert.equal((await post('inspect',{})).status,200);
  assert.equal((await post('output',{address:speaker.address,volume:15})).status,200);
  assert.equal((await post('output',{address:'fake',volume:15})).status,400);
  assert.deepEqual((await (await fetch(base+'library',{headers})).json()).tracks, []);
  assert.equal((await post('sample',{})).status,400);
  writeFileSync(join(music,'测试音频.m4a'),'');
  const library = await (await post('refresh',{})).json();
  assert.equal(library.tracks.length,1);
  const [{ id, path }] = library.tracks;
  assert.equal(path,undefined);
  const playlist = { op:'save', name:'我的歌单', ids:[id], path:music };
  assert.equal((await post('playlist',playlist,{'X-Trim-Isadmin':'false'})).status,403);
  assert.equal((await post('playlist',playlist,{'Sec-Fetch-Site':'cross-site'})).status,403);
  const saved = await (await post('playlist',playlist)).json();
  assert.equal(saved.playlists.length,1);
  assert.equal(saved.playlists[0].path,undefined);
  assert.deepEqual(saved.playlists[0].ids,[id]);
  const another = await fetch(base+'library',{headers:{...headers,'X-Trim-Userid':'1001'}});
  assert.deepEqual((await another.json()).playlists,saved.playlists);
  assert.deepEqual((await (await post('refresh',{})).json()).playlists,saved.playlists);
  assert.equal((await post('sample',{id})).status,200);
  assert.equal(sample,'测试音频');
  assert.equal((await post('plan',{...item,ids:[id],repeat:'daily'})).status,200);
  const status = await (await fetch(base+'status',{headers})).json();
  assert.equal(status.schedules.length,1);
});

test('只有本次搜索的管理员可在两分钟内配对，连接成功不改动保存的输出', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: time(0) });
  const home = temp(t);
  const calls = [];
  let ready = false;
  const nearby = [
    { ...speaker, kind: 'audio' },
    { address: '00:00:00:00:00:02', name: '键盘', kind: 'other' },
    { address: '00:00:00:00:00:03', name: '手环', kind: 'paired' },
    { address: '00:00:00:00:00:04', name: '无法读取', kind: 'unavailable' },
  ];
  const { engine, server, shutdown } = await application({ home, data: home, roots: [], audio: {
    discover: async () => nearby,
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
  assert.deepEqual(await (await post('discover')).json(), nearby);
  for (const device of nearby.slice(1)) {
    assert.equal((await post('connect', { ...data, address: device.address })).status, 400);
  }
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

test('NAS 播放器按队列、进度和倍速交接，暂停期间可定位，睡眠到期终止播放', async t => {
  const plays = [];
  const { engine } = fixture(t, {
    connect: async () => {},
    play: (track, address, volume, signal, seconds, position, speed) => {
      plays.push({ title:track.title, position, speed, signal });
      return once(signal, 'abort');
    },
  });
  const ids = ['track-a','track-b'];
  engine.files.set(ids[1], {title:'林间来信'});
  t.after(() => engine.stop());
  void engine.start(ids, null, false, {index:1, position:12, speed:1.25, mode:'repeat-all'});
  await settle();
  assert.equal(plays[0].title, '林间来信');
  assert.equal(plays[0].position, 12);
  assert.equal(engine.position(engine.playback.began+2000), 14.5);
  assert.throws(() => engine.control('pause',ids[0]));
  engine.control('pause',ids[1]);
  assert.equal(plays[0].signal.aborted, true);
  assert.equal(engine.status().playback.state, 'paused');
  engine.control('seek',30);
  engine.control('speed',1.75);
  assert.equal(plays.length, 1);
  engine.control('resume');
  await settle();
  assert.equal(plays[1].speed, 1.75);
  assert.equal(plays[1].position, 30);
  engine.control('next');
  await settle();
  assert.equal(plays[2].title,'潮汐');
  assert.equal(plays[2].position,0);
  engine.control('prev');
  await settle();
  assert.equal(plays[3].title,'林间来信');
  engine.control('mode','repeat-one');
  assert.equal(engine.playback.mode,'repeat-one');
  engine.control('pick',ids[0]);
  await settle();
  assert.equal(plays[4].title,'潮汐');
  engine.control('sleep',1);
  engine.tick(engine.status().sleep);
  assert.equal(plays[4].signal.aborted,true);
  assert.equal(engine.status().playback.state,'idle');
  assert.equal(engine.status().sleep,null);
});

test('拒绝临时文件链接和无效控制参数，解码器仅接收已校验的进度和倍速', t => {
  const {engine} = fixture(t, {});
  for (const ids of [[], ['file:///tmp/a'], ['blob:abc'], ['https://example.com'],[...item.ids,...item.ids]]) {
    assert.throws(() => engine.start(ids));
  }
  for (const options of [{speed:3}, {mode:'bad'}, {position:-1}, {position:Infinity}, {index:1}]) {
    assert.throws(() => engine.start(item.ids,null,false,options));
  }
  assert.throws(() => engine.control('sleep',1441));
  assert.throws(() => ffmpegArgs(speaker.address,30,5,0,0));
  const args = ffmpegArgs(speaker.address,30,null,9,1.5);
  assert.equal(args[args.indexOf('-ss')+1],'9');
  assert.equal(args[args.indexOf('-af')+1],'volume=0.3,atempo=1.5');
});

test('歌单计划保留独立快照，定时暂停可续播，旧版停止任务仍结束队列', async t => {
  const {engine,reload} = fixture(t, { connect:async()=>{}, play:(_t,_a,_v,signal) => once(signal,'abort') });
  const ids = [...item.ids];
  engine.edit({...item,ids,playlistName:'睡前'},time(0));
  ids[0] = 'changed';
  engine.edit({...item,minute:2,action:'pause'},time(0));
  engine.edit({...item,minute:3,action:'play-current'},time(0));
  engine.edit({...item,minute:4,action:'stop'},time(0));
  const schedules = engine.data.schedules;
  delete schedules[3].pauseOnly;
  engine.save({schedules});
  const restarted = reload();
  t.after(()=>restarted.stop());
  assert.equal(restarted.data.schedules[0].playlistName,'睡前');
  restarted.tick(time(1));
  await settle();
  assert.equal(restarted.playback.state,'playing');
  restarted.tick(time(2));
  assert.equal(restarted.playback.state,'paused');
  restarted.tick(time(3));
  await settle();
  assert.equal(restarted.playback.state,'playing');
  restarted.tick(time(4));
  assert.equal(restarted.playback.state,'idle');
});

test('管理员可按范围读取 NAS 音视频，拒绝越界、替换链接、非法分享与未授权访问',async t=>{
  const home = temp(t);
  const dir = join(home,'Music');
  mkdirSync(dir);
  const path = join(dir,'球场.mp4');
  writeFileSync(path,'0123456789');
  writeFileSync(join(home,'private.m4a'),'private');
  const {server,shutdown} = await application({home,data:home,roots:[dir]});
  t.after(shutdown);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const base='http://127.0.0.1:'+server.address().port+'/app/tingyu/';
  const headers={'X-Trim-Userid':'1','X-Trim-Isadmin':'true'};
  const {tracks} = await (await fetch(base+'library',{headers})).json();
  const track = tracks.find(t=>t.title==='球场');
  assert.equal(track.video,true);
  const url=base+'media/'+track.id;
  const range = Range=>fetch(url,{headers:{...headers,Range}});
  assert.equal((await fetch(url)).status,403);
  assert.equal((await fetch(base+'media/demo-tide',{headers})).status,404);
  assert.equal((await fetch(base+'media/unlisted',{headers})).status,404);
  const head=await fetch(url,{headers,method:'HEAD'});
  assert.equal(head.headers.get('Content-Length'),'10');
  assert.equal(head.headers.get('Content-Type'),'video/mp4');
  assert.equal(await head.text(),'');
  const chunk=await range('bytes=2-4');
  assert.equal(chunk.status,206);
  assert.equal(chunk.headers.get('Content-Range'),'bytes 2-4/10');
  assert.equal(await chunk.text(),'234');
  assert.equal(await (await range('bytes=-2')).text(),'89');
  assert.equal(await (await range('bytes=7-')).text(),'789');
  for (const r of ['bytes=11-','bytes=9-4','bytes=0-1,4-5','bytes=-']) {
    assert.equal((await range(r)).status,416);
  }
  rmSync(path);
  symlinkSync(join(home,'private.m4a'),path);
  assert.equal((await fetch(url,{headers})).status,404);
  const share=extra=>fetch(base+'share',{method:'POST',headers:{...headers,'Content-Type':'application/json',...extra},
    body:JSON.stringify({url:'http://127.0.0.1/',media:true})});
  assert.equal((await share({})).status,403);
  assert.equal((await share({'X-Tingyu':'1'})).status,400);
});

test('仅试听使用已连接的蓝牙音箱，保留 DLNA 设置，拒绝未连接地址和占用中的队列', async t => {
  const home = temp(t);
  const calls = [];
  const pending = { address:'11:22:33:44:55:66', name:'等待验证的音箱' };
  const { engine, server, shutdown } = await application({ home, data: home, roots: [], audio: {
    inspect: async () => ({ speakers: [{ ...speaker, connected: true }], pendingSpeakers: [pending], issues: [] }),
    connect: async address => { calls.push(address); },
    play: async (_track, address, volume, _signal, seconds) => { calls.push([address, volume, seconds]); },
  } });
  t.after(shutdown);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const post = (route, data = {}) => fetch('http://127.0.0.1:' + server.address().port + '/app/tingyu/' + route, {
    method: 'POST', headers: { 'x-trim-userid':'a', 'x-trim-isadmin':'true', 'x-tingyu':'1', 'content-type':'application/json' },
    body: JSON.stringify(data),
  });
  const dlna = { type:'dlna', id:'uuid:tv', name:'电视', address:'192.168.1.10' };
  engine.save({speaker:dlna, volume:40});
  engine.files.set('song', {title:'示例'});
  const data = {id:'song', address:speaker.address, volume:57};
  assert.equal((await post('sample',data)).status,400);
  assert.equal((await post('inspect')).status,200);
  assert.equal((await post('sample',{...data,address:pending.address})).status,400);
  assert.equal((await post('output',{address:pending.address,volume:15})).status,400);
  assert.equal((await post('connect',{address:pending.address,pair:true})).status,400);
  assert.equal((await post('connect',{address:pending.address,pair:false})).status,400);
  assert.deepEqual(calls.splice(0),[pending.address]);
  assert.equal((await post('sample',data)).status,200);
  assert.deepEqual(engine.data.speaker,dlna);
  assert.equal(engine.data.volume,40);
  assert.equal(engine.playback.state,'idle');
  engine.playback={state:'paused', ids:['song'], offset:20};
  assert.equal((await post('sample',data)).status,400);
  assert.equal(engine.playback.offset,20);
  assert.deepEqual(calls,[speaker.address,[speaker.address,15,5]]);
});
