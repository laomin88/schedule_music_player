import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { nasDirectories, sharedFolders } from '../folders.mjs';
import { application } from '../server.mjs';
import { scan } from '../engine.mjs';
import { folderOptions, inside } from '../ui/folders.mjs';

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
  const {files,folders} = await scan([first,second,deeper,empty],'demo');
  const tracks = [...files.values()];
  const options = folderOptions({folders,tracks});
  const byLabel = label => options.find(o=>o.label===label);
  assert.equal(byLabel('Music').count,4);
  assert.equal(byLabel('Music (2)').count,1);
  assert.equal(byLabel('空目录').count,0);
  assert.equal(byLabel('听屿内置').count,1);
  const pop = byLabel('Music/Pop');
  assert.equal(pop.count,2);
  assert.deepEqual(tracks.filter(t=>inside(t,pop)).map(t=>t.title),['c','d']);
});

test('刷新仅从飞牛重新读取授权，忽略前端路径，及时移除失去访问权的曲目', async t=>{
  const {home,make}=fixture(t);
  const shared = make('共享');
  const newRoot = make('新目录','新歌.mp3');
  const other = make('私人','其他.mp3');
  writeFileSync(join(home,'tide.m4a'),'tide');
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
  assert.equal((await refresh()).tracks.length,1);
  grants=[newRoot];
  const library=await refresh();
  assert.equal(library.tracks.length,2);
  assert.equal(library.tracks[1].title,'新歌');
  assert.equal(JSON.stringify(library).includes(home),false);
  assert.equal(library.folders[1].name,'新目录');
  grants=[];
  assert.equal((await refresh()).tracks.length,1);
  assert.equal((await fetch(base+'media/'+library.tracks[1].id,{headers})).status,404);
});
