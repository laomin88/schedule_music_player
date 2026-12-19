import assert from 'node:assert/strict';
import test from 'node:test';
import { checkedUrl, extractShareUrl, resolveShare } from '../src/share/resolver.ts';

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
