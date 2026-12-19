import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { nasDirectories, sharedFolders } from '../folders.mjs';
import { application } from '../server.mjs';
import { Engine, scan } from '../engine.mjs';
import { filterTracks, folderOptions, folderPlaylistName, inside } from '../ui/folders.mjs';

function fixture(t) {
  const home = mkdtempSync('/tmp/tingyu-dir-');
  t.after(() => rmSync(home,{recursive:true,force:true}));
  const make = (name, file) => {
    const path = join(home,name);
    mkdirSync(path,{recursive:true});
    if (file) writeFileSync(join(path,file),'audio');
    return path;
  };
  return {home,make};
}

test('飞牛授权接口经 Unix Socket 获取目录，忽略根目录、无效路径和重复值', async t => {
  const {home} = fixture(t);
  const socketPath = join(home,'api.sock');
  let request;
  const server = createServer(async (req,res) => {
    let data = '';
    for await (const piece of req) data += piece;
    request = {url:req.url,method:req.method,header:req.headers.authorization,body:JSON.parse(data)};
    res.end(JSON.stringify({code:0,data:{paths:['/',null,'relative','/vol1/../other','/vol1/music','/vol1/music']}}));
  });
  server.listen(socketPath);
  t.after(()=>server.close());
  await once(server,'listening');
  assert.deepEqual(await sharedFolders({token:'example', socketPath}),['/vol1/music']);
  assert.equal(request.url,'/api/v1/trimapp');
  assert.equal(request.method,'POST');
  assert.equal(request.header,'Bearer example');
  assert.equal(request.body.appName,'tingyu');
  assert.equal(request.body.req,'trim.file.getSharedAccessibleFolders');
  assert.deepEqual(request.body.data,{});
  await assert.rejects(sharedFolders({token:'',socketPath}));
});

test('飞牛旧版可用启动目录，已撤销的目录不会在接口失败时恢复', async () => {
  let down = true;
  const read = nasDirectories({TRIM_DATA_SHARE_PATHS:'/music', TRIM_DATA_ACCESSIBLE_PATHS:'/vol1/old:/vol2/old'},
    async () => { if (down) throw new Error(); return []; });
  assert.deepEqual(await read(),{roots:['/music','/vol1/old','/vol2/old'],live:false});
  down = false;
  assert.deepEqual(await read(),{roots:['/music'],live:true});
  down = true;
  assert.deepEqual(await read(),{roots:['/music'],live:false});
});

test('同名授权目录可区分，文件夹包含嵌套作品，排除相似名称和重复授权',async t=>{
  const {make} = fixture(t);
  const first = make('A/Music','a.m4a');
  const second = make('B/Music','b.m4a');
  make('A/Music/Pop','c.m4a');
  const deeper = make('A/Music/Pop/Sub','d.m4a');
  make('A/Music/Pop2','e.m4a');
  const empty = make('空目录');
  const {files,folders} = await scan([first,second,deeper,empty]);
  const tracks = [...files.values()];
  const options = folderOptions({folders,tracks});
  const byLabel = label => options.find(o=>o.label===label);
  assert.equal(byLabel('Music').count,4);
  assert.equal(byLabel('Music (2)').count,1);
  assert.equal(byLabel('空目录').count,0);
  assert.equal(tracks.length,5);
  const pop = byLabel('Music/Pop');
  assert.equal(pop.count,2);
  assert.deepEqual(tracks.filter(t=>inside(t,pop)).map(t=>t.title),['c','d']);
  assert.equal(folderPlaylistName(pop), 'Pop');
  assert.deepEqual(filterTracks(tracks,pop,' SUB ').map(t=>t.title),['d']);
});

test('按文件夹创建歌单包含未显示的曲目，保留曲库顺序，排除其他授权根和相似路径', () => {
  const tracks = Array.from({ length: 125 }, (_, i) => ({
    rootId:'a', folder:i % 2 ? 'Music/原声/钢琴' : 'Music/原声', title:'曲目' + i,
  }));
  const catalog = [...tracks, {rootId:'b',folder:'Music/原声',title:'其他根'},
    {rootId:'a',folder:'Music/原声集',title:'其他文件夹'}];
  const folder = folderOptions({tracks:catalog}).find(d => d.rootId === 'a' && d.label === 'Music/原声');
  assert.equal(folderPlaylistName(folder), '原声');
  assert.deepEqual(filterTracks(catalog,folder,''),tracks);
  assert.deepEqual(filterTracks(catalog,folder,'曲目124'),[tracks[124]]);
});

test('自动同步保留顺序和手动排除，匹配子文件夹及搜索词，重启和同名根排序不影响来源', async t => {
  const {home, make} = fixture(t);
  const root = make('A/Music/原声','夜雨.mp3');
  const other = make('B/原声','夜风.mp3');
  make('A/Music/原声','夜曲.mp3');
  make('A/Music/原声','星光.mp3');
  const state = join(home,'state.json');
  const engine = new Engine(state);
  engine.updateCatalog(await scan([root,other]));
  const key = [...engine.folderIndex.values()].find(f => f.label === '原声').key;
  const sources = [{folder:key, query:'夜'}];
  const first = [...engine.files.values()].find(t => t.title === '夜雨');
  assert.throws(() => engine.editPlaylist({op:'save', name:'伪造路径', ids:[],
    sources:[{folder:other,query:''}]}), /同步文件夹不可用/);
  engine.editPlaylist({op:'save', name:'夜间', ids:[first.id], sources});
  engine.editPlaylist({op:'save', name:'固定', ids:[first.id]});
  make('A/Music/原声/钢琴','夜晚.mp3');
  make('A/Music/原声/钢琴','清晨.mp3');
  make('B/原声','夜空.mp3');
  const restarted = new Engine(state);
  const refresh = async roots => restarted.updateCatalog(await scan(roots));
  await refresh([other]);
  assert.deepEqual(restarted.data.playlists[0].ids,[first.id]);
  await refresh([other,root]);
  const [list, fixed] = restarted.data.playlists;
  assert.deepEqual(list.ids.map(id => restarted.files.get(id).title), ['夜雨','夜晚']);
  assert.deepEqual(fixed.ids,[first.id]);
  const version = restarted.libraryVersion;
  await refresh([other,root]);
  assert.equal(restarted.libraryVersion,version);
  assert.deepEqual(new Engine(state).data.playlists[0],list);
  restarted.editPlaylist({...list,op:'save',ids:[list.ids[1]]});
  make('A/Music/原声','夜色.mp3');
  await refresh([other,root]);
  const updated = restarted.data.playlists[0];
  assert.deepEqual(updated.ids.map(id => restarted.files.get(id).title), ['夜晚','夜色']);
  restarted.editPlaylist({...updated,op:'save',sources:[]});
  make('A/Music/原声','夜空.mp3');
  await refresh([other,root]);
  assert.deepEqual(restarted.data.playlists[0].ids,updated.ids);
});

test('没有页面连接时每分钟同步一次，取消关联和关闭服务后不再扫描', async t => {
  t.mock.timers.enable({apis:['setInterval']});
  const {home, make} = fixture(t);
  const root = make('Music','a.mp3');
  let scans = 0;
  const {engine, shutdown} = await application({home,data:home,directories:async () => {
    scans++;
    return {roots:[root], live:true};
  }});
  t.after(shutdown);
  t.mock.timers.tick(60_000);
  assert.equal(scans,1);
  const folder = [...engine.folderIndex.keys()][0];
  engine.editPlaylist({op:'save', name:'后台', ids:[...engine.files.keys()], sources:[{folder, query:''}]});
  const version = engine.status().libraryVersion;
  const {promise, resolve} = Promise.withResolvers();
  const update = engine.updateCatalog.bind(engine);
  t.mock.method(engine, 'updateCatalog', result => { update(result); resolve(); });
  make('Music/子目录','b.mp3');
  t.mock.timers.tick(60_000);
  assert.equal(scans,2);
  await promise;
  assert.ok(engine.status().libraryVersion > version);
  const [list] = engine.data.playlists;
  assert.equal(list.ids.length,2);
  engine.editPlaylist({...list,op:'save',sources:[]});
  t.mock.timers.tick(60_000);
  assert.equal(scans,2);
  engine.editPlaylist({...engine.data.playlists[0],op:'save',sources:list.sources});
  shutdown();
  t.mock.timers.tick(60_000);
  assert.equal(scans,2);
});

test('多目录重叠只追加一次，达到上限后保留原顺序，空出位置可继续同步', t => {
  const {home} = fixture(t);
  const engine = new Engine(join(home,'state.json'));
  const tracks = Array.from({length:501}, (_,i) => ({
    id:String(i), title:String(i), folder:'Music/Pop', rootId:'a',
  }));
  const scanCount = count => engine.updateCatalog({
    folders:[{id:'a',name:'Music'}], files:new Map(tracks.slice(0,count).map(t => [t.id,t])),
  });
  scanCount(498);
  const ids = [...engine.files.keys()].reverse();
  const sources = [...engine.folderIndex.keys()].map(folder => ({folder, query:''}));
  engine.editPlaylist({op:'save',name:'整组',ids,sources});
  scanCount(501);
  const [list] = engine.data.playlists;
  assert.deepEqual(list.ids,[...ids,'498','499']);
  engine.editPlaylist({...list,op:'save',ids:list.ids.slice(1)});
  scanCount(501);
  assert.deepEqual(engine.data.playlists[0].ids,[...ids.slice(1),'498','499','500']);
});

test('刷新仅从飞牛重新读取授权，忽略前端路径，及时移除失去访问权的曲目', async t=>{
  const {home,make}=fixture(t);
  const shared = make('共享');
  const newRoot = make('新目录','新歌.mp3');
  const other = make('私人','其他.mp3');
  let grants=[];
  const {server,shutdown}=await application({home,data:home,directories:nasDirectories({
    TRIM_DATA_SHARE_PATHS:shared,
  },async()=>grants)});
  t.after(shutdown);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const base='http://127.0.0.1:'+server.address().port+'/app/tingyu/';
  const headers={'X-Trim-Userid':'1','X-Trim-Isadmin':'true','Content-Type':'application/json','X-Tingyu':'1'};
  const refresh=async()=> (await fetch(base+'refresh',{method:'POST',headers,
    body:JSON.stringify({paths:[other],roots:[other]})})).json();
  assert.equal((await refresh()).tracks.length,0);
  grants=[newRoot];
  const library=await refresh();
  assert.equal(library.tracks.length,1);
  assert.equal(library.tracks[0].title,'新歌');
  assert.equal(JSON.stringify(library).includes(home),false);
  assert.equal(library.folders[1].name,'新目录');
  grants=[];
  assert.equal((await refresh()).tracks.length,0);
  assert.equal((await fetch(base+'media/'+library.tracks[0].id,{headers})).status,404);
});
