import assert from 'node:assert/strict';
import test from 'node:test';
import { checkedUrl, extractShareUrl, isShareCollection, recognizeShare, resolveShare } from '../src/share/resolver.ts';

const id = 'abcdef0123456789abcdef01';
const xhs = 'https://www.xiaohongshu.com/discovery/item/' + id;
const douyin = 'https://www.douyin.com/video/1234567890123456789';
const video = 'https://sns-video-v4.xhscdn.com/clip.mp4';

test('extract a share from Chinese prose without treating ordinary direct links as posts', () => {
  assert.equal(extractShareUrl('看看【小红书】 https://xhslink.com/o/Test，复制这段话'), 'https://xhslink.com/o/Test');
  assert.equal(extractShareUrl('抖音 v.douyin.com/abc/。'), 'https://v.douyin.com/abc/');
  assert.equal(extractShareUrl('其他 https://example.org/ 后面 ' + xhs + '?xsec_token=A%2BB&src=web。'), xhs + '?xsec_token=A%2BB&src=web');
  assert.equal(extractShareUrl('https://example.org/test.mp3'), null);
});

test('reject lookalikes, credentials, private targets and unexpected redirects', async () => {
  for (const url of ['https://douyin.com.bad.test/abc', 'https://notdouyin.com/abc', 'https://user@douyin.com/foo',
    'https://www.xiaohongshu.com:444/abc', 'https://xhslink.com@localhost/private']) {
    assert.equal(extractShareUrl(url), null);
  }
  for (const raw of ['http://127.0.0.1/', 'file:///etc/hosts', 'https://aweme.snssdk.com/other',
    'https://fakeidouyinvod.com/clip', 'https://cdn.xhscdn.com:999/clip']) {
    assert.throws(() => checkedUrl(raw, true));
  }
  assert.equal(checkedUrl('http://v13.idouyinvod.com/clip', true).protocol, 'https:');
  await assert.rejects(resolveShare(xhs, async () => ({ url: douyin, html: '' })), { code: 'UNSUPPORTED_PLATFORM' });
});

test('both mobile note layouts select the requested H.264 stream and preserve backup order', async () => {
  const noteData = {
    title: '听力 undefined', user: { nickname: '作者' }, noteId: id,
    video: { media: { stream: {
      h265: [{ masterUrl: video + '?hevc' }],
      h264: [{ masterUrl: video.replace('https:', 'http:'), backupUrls: [video, video + '?backup', 'http://localhost/'] }],
    } } },
  };
  for (const [marker, state] of [
    ['__INITIAL_STATE__', { noteData: { data: { noteData } } }],
    ['__SETUP_SERVER_STATE__', { LAUNCHER_SSR_STORE_PAGE_DATA: { noteData } }],
  ]) {
    const html = 'window.' + marker + '=' + JSON.stringify({ missing: null, ...state }).replace(':null', ':undefined');
    const item = await resolveShare('分享 https://xhslink.com/o/Test', async () => ({ url: xhs, html }));
    assert.equal(item.key, 'xiaohongshu:' + id);
    assert.equal(item.title, '听力 undefined');
    assert.equal(item.author, '作者');
    assert.deepEqual(item.candidates.map(c => c.url), [video, video + '?backup', video + '?hevc']);
  }
});

test('Douyin copy text with a numeric prefix, date and app code resolves the short link only', async () => {
  const text = '8.71 复制打开抖音，看看【示例作者的作品】慢英语｜公园里的桥... https://v.douyin.com/Ab1Cd2Ef3Gh/ 09/16 :8pm x@y.zz anD:/';
  const clip = 'https://v1.douyinvod.com/park.mp4';
  const item = await resolveShare(text, async url => {
    assert.equal(url, 'https://v.douyin.com/Ab1Cd2Ef3Gh/');
    return {
      url: 'https://www.iesdouyin.com/share/video/1234567890123456789/?region=CN',
      html: 'window._ROUTER_DATA=' + JSON.stringify({ item_list: [{
        aweme_id: '1234567890123456789', desc: '慢英语｜公园里的桥', author: { nickname: '示例作者' },
        video: { play_addr: { url_list: [clip] } },
      }] }),
    };
  });
  assert.equal(item.key, 'douyin:1234567890123456789');
  assert.equal(item.author, '示例作者');
  assert.equal(item.title, '慢英语｜公园里的桥');
  assert.equal(item.candidates[0].url, clip);
});

test('Douyin redirect gateway, fallback audio and artwork identity', async () => {
  const gateway = 'https://aweme.snssdk.com/aweme/v1/playwm/?v=123';
  const audio = 'https://music.douyinvod.com/song.mp3';
  const target = { aweme_id: '1234567890123456789', desc: '练习', author: { nickname: '演奏者' },
    video: { play_addr: { url_list: [gateway] } }, music: { play_url: { url_list: [audio] } } };
  const fetchPage = async () => ({ url: douyin, html: 'window._ROUTER_DATA = ' + JSON.stringify({
    loaderData: { 'video_(id)/page': { videoInfoRes: { item_list: [{ ...target, aweme_id: '888888' }, target] } } },
  }) });
  const item = await resolveShare('试试 https://v.douyin.com/a/', fetchPage);
  assert.equal(item.key, 'douyin:' + target.aweme_id);
  assert.deepEqual(item.candidates.map(c => c.url), [gateway, audio]);
  delete target.video;
  assert.equal((await resolveShare(douyin, fetchPage)).candidates[0].url, audio);
  target.aweme_id = '888888';
  await assert.rejects(resolveShare(douyin, fetchPage), { code: 'NO_MEDIA' });
});

test('audio notes skip empty entries and never import the recommended note instead', async () => {
  const audio = 'https://sns-video-v4.xhscdn.com/listen.m4a';
  const other = { noteId: '111111111111111111111111', audio: { url: audio + '?other' } };
  const fetchNote = note => resolveShare(xhs, async () => ({
    url: xhs, html: 'window.__INITIAL_STATE__=' + JSON.stringify({
      noteDetailMap: { [id]: note && { note }, [other.noteId]: { note: other } },
    }),
  }));
  const result = await fetchNote({ noteId: id, audio: { playUrl: audio } });
  assert.deepEqual(result.candidates.map(item => item.url), [audio]);
  for (const note of [null, other]) await assert.rejects(fetchNote(note), { code: 'NO_MEDIA' });
});

test('login, image-only and broken shares never turn into playable entries', async () => {
  for (const [html, code] of [
    ['请先登录', 'RESTRICTED'], ['请完成安全验证', 'RESTRICTED'], ['笔记已删除', 'NOT_FOUND'],
    ['window.__INITIAL_STATE__=' + JSON.stringify({ noteId: id, imageList: [{}] }), 'IMAGE_POST'],
    ['window.__INITIAL_STATE__={invalid}', 'NO_MEDIA'],
  ]) {
    await assert.rejects(resolveShare(xhs, async () => ({ url: xhs, html })), { code });
  }
});

const bvid = 'BV1GJ411x7h7';
const bili = 'https://m.bilibili.com/video/' + bvid;
const mp4 = 'https://cn.bilivideo.com/clip.mp4';
const script = (id, data) => '<script id="' + id + '" type="application/json">' + JSON.stringify(data) + '</script>';
const page = (url, html) => async () => ({ url, html });
const inline = (name, data) => 'window.' + name + ' = ' + JSON.stringify(data) + ';';

test('offline duplicate lookup uses stable work IDs, never a short code or an invalid part number', () => {
  assert.equal(recognizeShare('https://b23.tv/Test').key, null);
  assert.equal(recognizeShare(bili + '?p=1&from=share').key, 'bilibili:' + bvid);
  assert.equal(recognizeShare(bili + '?p=2').key, 'bilibili:' + bvid + ':p2');
  assert.equal(recognizeShare(bili + '?p=0').key, null);
  assert.equal(recognizeShare('https://music.163.com/#/song?id=123').key, 'netease:123');
  assert.equal(recognizeShare(xhs + '?xsec_token=abc').key, 'xiaohongshu:' + id);
  assert.equal(isShareCollection(new URL('https://music.163.com/#/playlist?id=123')), true);
  assert.equal(isShareCollection(new URL('https://www.xiaoyuzhoufm.com/podcast/' + id)), true);
  assert.equal(isShareCollection(new URL('https://example.org/playlist/stream')), false);
});

test('recognize common short links and bare hosts without accepting a lookalike, profile or playlist', () => {
  for (const raw of ['b23.tv/AbCd', 'bili2233.cn/a1', 'v.kuaishou.com/Ju1', 'www.kuaishou.com/f/abc',
    'vm.tiktok.com/AbCd/', 'vt.tiktok.com/AbCd/', 'www.tiktok.com/t/clip/', '163cn.tv/abcd',
    'www.xiaoyuzhoufm.com/episode/' + id, 'music.163.com/song?id=1234&userid=123']) {
    assert.equal(extractShareUrl('分享【作品】' + raw + '，打开看看'), 'https://' + raw);
  }
  for (const raw of ['b23.tv.evil.org/foo', 'https://evil.test/b23.tv/foo', 'https://user@www.kuaishou.com/f/k',
    'https://b23.tv:8443/abc', 'www.tiktok.com/@person', 'music.163.com/playlist?id=12',
    'www.xiaoyuzhoufm.com/podcast/' + id, 'space.bilibili.com/123', 'https://media.xyzcdn.net/clip.m4a']) {
    assert.equal(extractShareUrl(raw), null, raw);
  }
  assert.equal(extractShareUrl('https://music.163.com/#/song?id=1234'), 'https://music.163.com/song?id=1234');
});

test('B站 mobile part number selects the right file, dedupes AV/BV links and ignores unrelated works', async () => {
  const viewInfo = { bvid, aid: 101, title: '现场', owner: { name: '乐队' }, cid: 1,
    pages: [{ page: 1, cid: 1, part: '开场' }, { page: 2, cid: 2, part: '返场' }] };
  const html = inline('__INITIAL_STATE__', { video: { p: 2, viewInfo, playUrlInfo: [
    { url: mp4, backup_url: [mp4, mp4 + '?backup', 'https://evil.org/clip', video] },
  ], related: [{ url: mp4 + '?other' }] } });
  const item = await resolveShare('播放 b23.tv/a1', page(bili + '?p=2', html));
  assert.equal(item.title, '现场 · 返场');
  assert.equal(item.author, '乐队');
  assert.equal(item.key, 'bilibili:' + bvid + ':p2');
  assert.deepEqual(item.candidates.map(c => c.url), [mp4, mp4 + '?backup']);
  assert.equal(item.candidates[0].referer, 'https://www.bilibili.com/');
  const av = 'https://www.bilibili.com/video/av101?p=2';
  assert.equal((await resolveShare(av, page(av, html))).key, item.key);
  await assert.rejects(resolveShare(bili + '?p=3', page(bili + '?p=2', html)), { code: 'NO_MEDIA' });
  await assert.rejects(resolveShare(bili, page(bili.replace(bvid, 'BV1xx411c7mD'), html)), { code: 'NOT_FOUND' });
});

test('B站 chooses one complete stream or DASH audio, never a silent track or first fragment', async () => {
  const audio = 'https://audio.bilivideo.cn/song.m4s';
  const data = { durl: [{ url: mp4 }, { url: mp4 + '?part=2' }], dash: {
    video: [{ baseUrl: mp4 }], audio: [
      { bandwidth: 1, base_url: audio + '?low' },
      { bandwidth: 2, baseUrl: audio, backupUrl: [audio + '?backup'] },
    ],
  } };
  const resolve = () => resolveShare(bili, page(bili, inline('__playinfo__', { data })));
  const item = await resolve();
  assert.equal(item.key, 'bilibili:' + bvid);
  assert.deepEqual(item.candidates.map(c => c.url), [audio, audio + '?backup', audio + '?low']);
  data.dash.audio = [];
  await assert.rejects(resolve(), { code: 'NO_MEDIA' });
  data.durl.pop();
  assert.equal((await resolve()).candidates[0].url, mp4);
  data.is_preview = true;
  await assert.rejects(resolve(), { code: 'RESTRICTED' });
});

test('快手 finds the public share ID, skips recommendations and prefers AVC over HEVC', async () => {
  const url = 'https://v.m.chenzhongtech.com/fw/photo/3xclip';
  const cdn = 'https://v1.kwaicdn.com/lesson.mp4';
  const backup = 'https://txmov2.a.kwimgs.com/lesson.mp4';
  const photo = { photoId: 123, share_info: 'userId=3xa&photoId=3xclip', userName: '小白', caption: '钢琴',
    mainMvUrls: [{ url: backup }], manifest: { adaptationSet: [{ representation: [
      { videoCodec: 'hevc', url: cdn + '?hevc' }, { videoCodec: 'avc', url: cdn, backupUrl: [backup] },
    ] }] } };
  const load = () => resolveShare('https://v.kuaishou.com/abc', page(url, inline('INIT_STATE', {
    suggested: { photo: { id: 'other', photoUrl: cdn + '?other' } }, current: { photo },
  })));
  const item = await load();
  assert.equal(item.key, 'kuaishou:3xclip');
  assert.equal(item.author, '小白');
  assert.deepEqual(item.candidates.map(c => c.url), [cdn, backup, cdn + '?hevc']);
  photo.share_info = 'photoId=other';
  await assert.rejects(load(), { code: 'NO_MEDIA' });
});

test('TikTok supports rehydration and SIGI state, refuses wrong item IDs and private posts', async () => {
  const tid = '7012345678901234567';
  const url = 'https://www.tiktok.com/@artist/video/' + tid;
  const clip = 'https://v16.tiktokcdn.com/music.mp4';
  const item = { id: tid, author: { nickname: 'Artist' }, desc: 'Live', video: {
    bitrateInfo: [{ PlayAddr: { UrlList: [clip, 'https://localhost/x'] } }],
    playAddr: [{ src: clip + '?backup' }], downloadAddr: clip,
  } };
  const universal = () => script('__UNIVERSAL_DATA_FOR_REHYDRATION__', {
    __DEFAULT_SCOPE__: { 'webapp.video-detail': { itemInfo: { itemStruct: item } } },
  });
  for (const html of [universal(), script('SIGI_STATE', { ItemModule: { [tid]: item } })]) {
    const result = await resolveShare('看看 https://vm.tiktok.com/link/', page(url, html));
    assert.equal(result.key, 'tiktok:' + tid);
    assert.equal(result.author, 'Artist');
    assert.deepEqual(result.candidates.map(c => c.url), [clip, clip + '?backup']);
  }
  item.privateItem = true;
  await assert.rejects(resolveShare(url, page(url, universal())), { code: 'RESTRICTED' });
  item.id = '77777777';
  await assert.rejects(resolveShare(url, page(url, universal())), { code: 'NO_MEDIA' });
});

test('小宇宙 imports a public episode only, including metadata fallback and signed URLs', async () => {
  const url = 'https://www.xiaoyuzhoufm.com/episode/' + id;
  const audio = 'https://media.xyzcdn.net/test.m4a?x=1&y=2';
  const episode = { eid: id, title: '访谈', podcast: { title: '电台' },
    media: { source: { mode: 'PUBLIC', url: audio } }, enclosure: { url: audio } };
  const meta = '<meta content="' + audio.replace('&', '&amp;') + '" property="og:audio">';
  const load = () => resolveShare(url, page(url, script('__NEXT_DATA__', { props: { pageProps: { episode } } }) + meta));
  const result = await load();
  assert.equal(result.key, 'xiaoyuzhou:' + id);
  assert.equal(result.author, '电台');
  assert.deepEqual(result.candidates.map(c => c.url), [audio]);
  assert.equal((await resolveShare(url, page(url, meta))).candidates[0].url, audio);
  episode.isPrivateMedia = true;
  await assert.rejects(load(), { code: 'RESTRICTED' });
  episode.eid = 'other';
  await assert.rejects(load(), { code: 'NO_MEDIA' });
});

test('网易云音乐 uses only the single song endpoint, never a different song or paid track', async () => {
  const song = { id: 301, name: '夜色', ar: [{ name: '甲' }, { name: '乙' }], fee: 8 };
  const url = 'https://y.music.163.com/m/song?id=301&share=abc';
  const load = () => resolveShare('分享单曲 https://163cn.tv/abc', page(url, inline('REDUX_STATE', { Song: song })));
  const item = await load();
  assert.equal(item.key, 'netease:301');
  assert.equal(item.author, '甲 / 乙');
  assert.equal(item.candidates[0].url, 'https://music.163.com/song/media/outer/url?id=301.mp3');
  assert.equal(checkedUrl('http://m801.music.126.net/clip.mp3', true, 'netease').protocol, 'https:');
  song.fee = 1;
  await assert.rejects(load(), { code: 'RESTRICTED' });
  song.id = 302;
  await assert.rejects(load(), { code: 'NO_MEDIA' });
});

test('page redirects, media redirects and gateways stay within each platform', async () => {
  for (const raw of ['https://music.163.com/404', 'https://music.163.com/song/media/outer/url/other',
    'https://sub.music.163.com/song/media/outer/url', 'https://cdn.bilivideo.com.evil.org/a',
    'https://b23.tv/abc', 'https://media.xyzcdn.net:444/episode']) {
    assert.throws(() => checkedUrl(raw, true), { code: 'UNSUPPORTED_PLATFORM' });
  }
  assert.throws(() => checkedUrl(mp4, true, 'tiktok'), { code: 'UNSUPPORTED_PLATFORM' });
  assert.throws(() => checkedUrl(bili, false, 'kuaishou'), { code: 'UNSUPPORTED_PLATFORM' });
  await assert.rejects(resolveShare('https://b23.tv/test', page(xhs, '')), { code: 'UNSUPPORTED_PLATFORM' });
});
