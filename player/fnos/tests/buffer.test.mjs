import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import { needsNasBuffer, waitForNasBuffer } from '../../src/nasBuffer.ts';

function player(ranges) {
  return Object.assign(new EventTarget(), {
    currentTime: 0, duration: 60, playbackRate: 1, NETWORK_IDLE: 1, networkState: 2,
    buffered: { length: ranges.length, start: i => ranges[i][0], end: i => ranges[i][1] },
  });
}

test('只计算播放位置所在的连续区间，倍速、拖动和短曲按实际可播时长判断', () => {
  const media = player([[0, 2], [20, 35], [50, 59.98]]);
  assert.equal(needsNasBuffer(media), true);
  media.currentTime = 12;
  assert.equal(needsNasBuffer(media), true);
  media.currentTime = 25;
  assert.equal(needsNasBuffer(media), false);
  media.playbackRate = 2;
  assert.equal(needsNasBuffer(media), true);
  media.currentTime = 52;
  assert.equal(needsNasBuffer(media), false);
  const short = player([[0, 3]]);
  short.duration = 3;
  assert.equal(needsNasBuffer(short), false);
});

test('音频刚能解码时继续缓冲，积累足够数据后立即放行', async () => {
  const ranges = [[0, 2]];
  const media = player(ranges);
  const { signal } = new AbortController();
  const ready = waitForNasBuffer(media, signal);
  media.dispatchEvent(new Event('canplay'));
  assert.equal(getEventListeners(media, 'progress').length, 1);
  ranges[0][1] = 12;
  media.dispatchEvent(new Event('progress'));
  assert.equal(await ready, true);
  assert.equal(getEventListeners(media, 'progress').length, 0);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});

test('暂停、切歌或加载失败后，迟到的数据不会重启播放', async () => {
  for (const reason of ['abort', 'error']) {
    const media = player([[0, 1]]);
    const controller = new AbortController();
    const ready = waitForNasBuffer(media, controller.signal);
    if (reason === 'abort') controller.abort();
    else media.dispatchEvent(new Event('error'));
    media.dispatchEvent(new Event('progress'));
    assert.equal(await ready, false);
    assert.equal(getEventListeners(media, 'progress').length, 0);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  }
});

test('浏览器暂停预加载时交还原生播放，慢速连接额外等待不超过 5 秒', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const media = player([]);
  const { signal } = new AbortController();
  const startup = waitForNasBuffer(media, signal);
  media.networkState = media.NETWORK_IDLE;
  media.dispatchEvent(new Event('suspend'));
  assert.equal(await startup, true);
  media.networkState = 2;
  const stalled = waitForNasBuffer(media, signal);
  t.mock.timers.tick(4999);
  assert.equal(getEventListeners(media, 'progress').length, 1);
  t.mock.timers.tick(1);
  assert.equal(await stalled, true);
  assert.equal(getEventListeners(media, 'progress').length, 0);
});
