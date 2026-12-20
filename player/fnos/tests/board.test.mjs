import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';

// Render the real fnos components so these checks exercise the shipped UI
// instead of grepping source text. SSR keeps the test headless and silent.
const dir = resolve(import.meta.dirname, '..');
const vite = await createServer({
  configFile: false, root: resolve(dir, 'ui'), logLevel: 'silent',
  server: { middlewareMode: true, hmr: false }, appType: 'custom',
  plugins: [react(), {
    name: 'fnos-mobile-controls', enforce: 'pre',
    resolveId(source, importer) {
      if (source === './mobile' && importer === resolve(dir, '../src/Prototype.tsx')) {
        return resolve(dir, '../src/native/runtime.tsx');
      }
    },
  }],
});
after(() => vite.close());

const load = path => vite.ssrLoadModule(path);
const { Switch, RemoteControls } = await load('/Player.jsx');
const { nasPlaylists, sampleTrackFor } = await load('/board.mjs');

const render = (type, props) => renderToStaticMarkup(createElement(type, props));
const id = char => char.repeat(64);
const NO_HANDOFF = /改播本机队列|在 NAS 接着播放|转到本机|接着听|本机队列/;

function status(playback, extra = {}) {
  return { playback, sleep: null, zone: 'Asia/Shanghai', ...extra };
}
const queue = {
  state: 'paused', ids: [id('a'), id('b')], index: 0, position: 42, speed: 1,
  mode: 'normal', outputType: 'dlna', title: '第一首', speaker: '客厅',
};
const controls = { control() {}, stop() {}, busy: false, title: () => '曲目', clock: () => '' };

test('NAS 各播放状态都没有接力入口，只保留 NAS 自己的控制', () => {
  for (const playback of [
    { state: 'idle' },
    { ...queue, state: 'connecting' },
    { ...queue, state: 'playing' },
    { ...queue, state: 'paused' },
    { ...queue, state: 'error', message: '设备未响应' },
  ]) {
    const html = render(RemoteControls, { status: status(playback), ...controls });
    assert.doesNotMatch(html, NO_HANDOFF, `state ${playback.state} leaked a handoff entry`);
    if (playback.state === 'idle') {
      assert.doesNotMatch(html, /上一首|下一首/);
      assert.match(html, /睡眠定时/);
      continue;
    }
    assert.match(html, /aria-label="上一首"/);
    assert.match(html, /aria-label="下一首"/);
    assert.match(html, /aria-label="停止播放"/);
    assert.match(html, /aria-label="(继续播放|暂停)"/);
    assert.match(html, /aria-label="后台播放队列"/);
    assert.match(html, /aria-label="后台播放模式"/);
    assert.match(html, /aria-label="后台倍速"/);
    assert.match(html, /睡眠定时/);
    // Four transport buttons share one compact row instead of a full-width
    // primary squeezing the others out.
    const row = html.match(/<div class="spread fn-transport">([\s\S]*?)<\/div>/);
    assert.ok(row, 'transport row missing');
    assert.equal((row[1].match(/<button/g) ?? []).length, 4);
  }
});

test('试听状态仍然可以停止，不出现 NAS 队列控制或接力按钮', () => {
  const html = render(RemoteControls, {
    status: status({ state: 'playing', sample: true, ids: [id('a')], index: 0, position: 3, speed: 1, mode: 'normal' }),
    ...controls,
  });
  assert.match(html, /停止试听/);
  assert.doesNotMatch(html, NO_HANDOFF);
  assert.doesNotMatch(html, /aria-label="上一首"/);
});

test('顶部只切换界面，同时保留本机和 NAS 的状态指示', () => {
  const local = render(Switch, { background: false, toggle() {}, playing: true, remote: false });
  assert.match(local, /本机播放/);
  assert.match(local, /NAS 后台/);
  assert.match(local, /aria-pressed="true"[^>]*>.*?本机播放.*?<i>/s);
  assert.doesNotMatch(local, NO_HANDOFF);

  const nas = render(Switch, { background: true, toggle() {}, playing: false, remote: true });
  assert.match(nas, /本机播放/);
  assert.match(nas, /NAS 后台/);
  assert.match(nas, /aria-pressed="true"[^>]*>.*?NAS 后台.*?<i>/s);
  assert.doesNotMatch(nas, NO_HANDOFF);
});

test('NAS 板只映射 NAS 歌单，试听取 NAS 当前曲目或曲库首曲', () => {
  const available = new Map([[id('a'), { id: id('a'), title: '甲' }], [id('b'), { id: id('b'), title: '乙' }]]);
  const library = { playlists: [
    { id: 'one', name: '晚间', ids: [id('a'), id('b')] },
    { id: 'empty', name: '空', ids: [] },
    { id: 'old', name: '旧', ids: [id('a'), id('z')] },
  ] };
  // The helper only receives NAS data; there is no local playlist parameter.
  const lists = nasPlaylists(library, available);
  assert.deepEqual(lists.map(l => l.name), ['晚间', '空', '旧']);
  assert.deepEqual(lists.map(l => l.reason), ['', '空歌单', '含失效曲目']);
  assert.ok(lists.every(l => l.source === 'NAS' && l.key.startsWith('NAS')));

  assert.equal(sampleTrackFor(available, { ids: [id('a'), id('b')], index: 1 }, [{ id: id('a') }]).id, id('b'));
  assert.equal(sampleTrackFor(available, { ids: [id('z')], index: 0 }, [{ id: id('a') }]).id, id('a'));
  assert.equal(sampleTrackFor(available, { state: 'idle' }, [{ id: id('a') }]).id, id('a'));
});
