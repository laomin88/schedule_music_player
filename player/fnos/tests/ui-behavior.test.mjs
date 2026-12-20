import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, normalize, resolve } from 'node:path';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import { chromium } from '@playwright/test';

// Real-browser regressions for the fnos shell. The UI is built once as the
// production bundle and served from a temporary directory; Chromium runs
// headless and muted, and the media route serves silent WAV bytes, so nothing
// reaches a speaker. The NAS API is mocked in the browser, so no real service
// is contacted either.
const player = resolve(import.meta.dirname, '../..');
const dir = resolve(import.meta.dirname, '..');
const HANDOFF = /改播本机队列|在 NAS 接着播放|转到本机接着听/;
const mime = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json',
};

let out;
let server;
let browser;
let base;

before(async () => {
  out = mkdtempSync(join(tmpdir(), 'tingyu-fnos-ui-'));
  await build({
    configFile: false, root: resolve(dir, 'ui'), base: '/app/tingyu/', publicDir: false,
    logLevel: 'error',
    plugins: [react(), {
      name: 'fnos-mobile-controls', enforce: 'pre',
      resolveId(source, importer) {
        if (source === './mobile' && importer === resolve(dir, '../src/Prototype.tsx')) {
          return resolve(dir, '../src/native/runtime.tsx');
        }
      },
    }],
    build: { outDir: out, emptyOutDir: true },
  });
  server = createServer((request, response) => {
    let path = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    if (path.startsWith('/app/tingyu/')) path = path.slice('/app/tingyu'.length);
    if (path === '' || path === '/') path = '/index.html';
    const file = join(out, normalize(path));
    if (!existsSync(file) || !statSync(file).isFile()) {
      response.writeHead(404);
      response.end();
      return;
    }
    response.writeHead(200, { 'Content-Type': mime[extname(file)] ?? 'application/octet-stream' });
    response.end(readFileSync(file));
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  base = 'http://127.0.0.1:' + server.address().port + '/';
  browser = await chromium.launch({
    args: ['--mute-audio', '--autoplay-policy=no-user-gesture-required'],
  });
});

after(async () => {
  await browser?.close();
  await new Promise(done => server?.close(done));
  if (out) rmSync(out, { recursive: true, force: true });
});

function wav(seconds) {
  const rate = 8000;
  const samples = rate * seconds;
  const file = Buffer.alloc(44 + samples);
  file.write('RIFF', 0);
  file.writeUInt32LE(36 + samples, 4);
  file.write('WAVE', 8);
  file.write('fmt ', 12);
  file.writeUInt32LE(16, 16);
  file.writeUInt16LE(1, 20);
  file.writeUInt16LE(1, 22);
  file.writeUInt32LE(rate, 24);
  file.writeUInt32LE(rate, 28);
  file.writeUInt16LE(1, 32);
  file.writeUInt16LE(8, 34);
  file.write('data', 36);
  file.writeUInt32LE(samples, 40);
  file.fill(128, 44);
  return file;
}

const id = char => char.repeat(64);
const track = (char, title) => ({ id: id(char), title, folder: '根', video: false });

async function openApp(t, options = {}) {
  const {
    playback = { state: 'idle' },
    tracks = [track('a', '第一首'), track('b', '第二首'), track('c', '第三首')],
    playlists = [],
    durations = {},
    clockTime,
    schedule,
    viewport = { width: 1100, height: 1000 },
  } = options;
  const controls = [];
  const posts = [];
  const status = {
    now: Date.now(), date: '2026-12-20', zone: 'Asia/Shanghai',
    speaker: { type: 'dlna', id: 'renderer', name: '客厅音箱' }, volume: 40,
    events: [], sleep: null, libraryVersion: 1, playback, schedules: [],
  };
  const library = { version: 1, live: false, warnings: [], folders: [], playlists, tracks, fnos: false };
  const context = await browser.newContext({ viewport, timezoneId: 'Asia/Shanghai' });
  t.after(() => context.close());
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.route('**/app/tingyu/**', route => {
    const request = route.request();
    const url = new URL(request.url());
    const sub = url.pathname.replace('/app/tingyu', '');
    if (sub.startsWith('/media/')) {
      const media = sub.slice('/media/'.length);
      return route.fulfill({ contentType: 'audio/wav', body: wav(durations[media] ?? 30) });
    }
    if (sub === '/status') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(status) });
    }
    if (sub === '/library') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(library) });
    }
    if (request.method() === 'POST') {
      let body = {};
      try { body = request.postDataJSON() ?? {}; } catch { /* no JSON body */ }
      posts.push({ route: sub, body });
      if (sub === '/control') controls.push(body);
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(status) });
    }
    if (request.method() !== 'POST') return route.continue();
    return route.fulfill({ contentType: 'application/json', body: '{}' });
  });

  if (clockTime) await page.clock.install({ time: clockTime });
  if (schedule) {
    await page.addInitScript(payload => {
      localStorage.setItem('ty-play-schedule-v1', JSON.stringify(payload));
    }, schedule);
  }
  await page.goto(base, { waitUntil: 'networkidle' });
  await page.locator('.fn-top').waitFor();
  assert.deepEqual(pageErrors, [], 'the app must load without page errors');
  const video = page.locator('.ty-root video');
  return { page, video, controls, posts };
}

const playing = page => page.evaluate(() => {
  const media = document.querySelector('video');
  return media ? { paused: media.paused, src: media.src, time: media.currentTime } : null;
});

test('切到 NAS 后台不暂停本机，也不请求任何 NAS 控制接口', async t => {
  const { page, video, controls } = await openApp(t);
  await page.locator('.fn-collection .fn-track').first().click();
  await page.waitForFunction(() => { const media = document.querySelector('video'); return !!media && !media.paused; });
  const before = await playing(page);
  assert.equal(before.paused, false);

  await page.getByRole('button', { name: /NAS 后台/ }).click();
  // Wait for real progress instead of a fixed wall-clock slice: under a loaded
  // CI machine media decoding can lag well past 900 ms without ever pausing.
  await page.waitForFunction(start => {
    const media = document.querySelector('video');
    return !!media && !media.paused && media.currentTime > start;
  }, before.time, { timeout: 6000 });
  const after = await playing(page);
  assert.equal(after.paused, false, 'switching must not pause local playback');
  assert.ok(after.time > before.time, 'local progress must keep running');
  assert.deepEqual(controls, [], 'switching must not control the NAS queue');
  assert.equal(await page.getByText(HANDOFF).count(), 0);

  await page.getByRole('button', { name: /本机播放/ }).click();
  await page.waitForTimeout(400);
  assert.equal((await playing(page)).paused, false, 'switching back must not pause either');
  assert.deepEqual(controls, []);
  await video.evaluate(media => media.pause());
});

test('本机自动下一首在 NAS 后台显示时仍然生效', async t => {
  const { page, controls } = await openApp(t, {
    durations: { [id('a')]: 1, [id('b')]: 30, [id('c')]: 30 },
  });
  await page.locator('.fn-collection .fn-track').first().click();
  await page.waitForFunction(() => { const media = document.querySelector('video'); return !!media && !media.paused; });
  await page.getByRole('button', { name: /NAS 后台/ }).click();

  await page.waitForFunction(next => document.querySelector('video')?.src.includes(next), id('b'), { timeout: 10_000 });
  await page.waitForTimeout(500);
  const after = await playing(page);
  assert.match(after.src, new RegExp(id('b')));
  assert.equal(after.paused, false, 'auto-advance must still start the next local track');
  assert.deepEqual(controls, []);
  await page.evaluate(() => document.querySelector('video').pause());
});

test('本机定时任务在 NAS 后台显示时仍然执行', async t => {
  const time = Date.UTC(2026, 11, 20, 2, 0, 30); // 10:00:30 Asia/Shanghai
  const schedule = {
    version: 1, fired: {}, sleep: null,
    schedules: [{
      id: 'sched-test', hour: 10, minute: 1, repeat: 'once', date: '2026-12-20',
      action: 'play-track',
      target: { kind: 'track', trackId: 'nas-' + id('a'), trackTitle: '第一首' },
      durationMinutes: null, enabled: true, createdAt: time - 120_000, updatedAt: time - 120_000,
    }],
  };
  const { page, controls } = await openApp(t, { clockTime: time, schedule });
  await page.getByRole('button', { name: /NAS 后台/ }).click();
  await page.clock.fastForward(45_000);
  await page.waitForTimeout(1500);

  const played = await playing(page);
  assert.match(played.src, new RegExp(id('a')));
  assert.equal(played.paused, false, 'the local schedule must not be skipped while hidden');
  assert.deepEqual(controls, [], 'the local schedule must not touch the NAS queue');
  const fired = await page.evaluate(() => JSON.parse(localStorage.getItem('ty-play-schedule-v1')).fired);
  assert.ok(fired['sched-test'], 'the occurrence should be consumed');
  await page.evaluate(() => document.querySelector('video').pause());
});

test('NAS 控制条全部可用、不溢出左栏，并且没有接力入口', async t => {
  const { page, controls, posts } = await openApp(t, {
    playback: {
      state: 'paused', ids: [id('a'), id('b')], index: 0, position: 42, speed: 1,
      mode: 'normal', outputType: 'dlna', title: '第一首', speaker: '客厅音箱',
    },
    playlists: [{ id: 'one', name: '晚间', ids: [id('a'), id('b')], revision: 1 }],
  });
  await page.getByRole('button', { name: /NAS 后台/ }).click();
  await page.locator('.fn-transport').waitFor();
  assert.equal(await page.getByText(HANDOFF).count(), 0);

  // The NAS catalog and its group actions only offer NAS playback; the old
  // headphone entry that switched back to local playback is gone.
  await page.locator('nav').getByRole('button', { name: 'NAS 曲库' }).click();
  await page.locator('button[aria-label="NAS 播放 第一首"]').waitFor();
  assert.equal(await page.locator('button[title="本机播放"]').count(), 0);
  assert.equal(await page.locator('button[aria-label^="本机播放 "]').count(), 0);
  assert.ok(await page.locator('button[aria-label="NAS 播放 第一首"]').count());

  await page.locator('select[aria-label="筛选文件夹"]').selectOption(':根');
  const actions = page.locator('.fn-folder-actions');
  await actions.waitFor();
  const actionText = await actions.innerText();
  assert.doesNotMatch(actionText, /本机播放/);
  assert.match(actionText, /NAS 播放/);
  assert.match(actionText, /新建歌单/);
  assert.match(actionText, /新建计划/);

  await page.locator('nav').getByRole('button', { name: '歌单' }).click();
  await page.locator('button[aria-label="播放歌单 晚间"]').waitFor();
  assert.equal(await page.locator('button[title="本机播放"]').count(), 0);

  const boxes = await page.locator('.fn-transport button').evaluateAll(buttons => {
    const controls = buttons[0]?.closest('.fn-controls')?.getBoundingClientRect();
    return { controls, buttons: buttons.map(button => button.getBoundingClientRect()) };
  });
  assert.equal(boxes.buttons.length, 4);
  assert.ok(boxes.buttons.every(box => box.width > 24), 'every transport button must keep a usable width');
  assert.ok(boxes.buttons.every(box => box.right <= boxes.controls.right + 1), 'transport buttons must stay inside the column');
  assert.equal(new Set(boxes.buttons.map(box => Math.round(box.top))).size, 1, 'buttons must share one row');

  await page.getByRole('button', { name: '继续播放' }).click();
  await page.getByRole('button', { name: '下一首' }).click();
  await page.getByRole('button', { name: '停止播放' }).click();
  assert.deepEqual(controls.map(entry => entry.action), ['resume', 'next']);
  assert.ok(posts.some(post => post.route === '/stop'), 'stop must go to the NAS service');
});

test('681px 中窄宽度改用单栏，输出卡片文字不换行且保留设备名', async t => {
  const { page } = await openApp(t, {
    viewport: { width: 681, height: 900 },
    playback: {
      state: 'paused', ids: [id('a'), id('b')], index: 0, position: 42, speed: 1,
      mode: 'normal', outputType: 'dlna', title: '第一首', speaker: '客厅音箱',
    },
  });
  await page.getByRole('button', { name: /NAS 后台/ }).click();
  await page.locator('.output').waitFor();

  const layout = await page.locator('.nas-board .layout').evaluate(node =>
    getComputedStyle(node).gridTemplateColumns.trim().split(/\s+/).length);
  assert.equal(layout, 1, 'the NAS board must stack into one column at 681px');

  const card = await page.locator('.output .output-text').evaluate(node => {
    const small = node.querySelector('small');
    const name = node.querySelector('b');
    return { small: small.textContent, smallHeight: small.getBoundingClientRect().height, name: name.textContent };
  });
  assert.equal(card.small, '播放输出 · DLNA');
  assert.ok(card.smallHeight < 20, 'the output caption must stay on one line');
  assert.equal(card.name, '客厅音箱', 'the device name must keep its own line without the type prefix');

  const boxes = await page.locator('.fn-transport button').evaluateAll(buttons => {
    const controls = buttons[0]?.closest('.fn-controls')?.getBoundingClientRect();
    return { controls, buttons: buttons.map(button => button.getBoundingClientRect()) };
  });
  assert.equal(boxes.buttons.length, 4);
  assert.ok(boxes.buttons.every(box => box.width > 24 && box.right <= boxes.controls.right + 1));
  assert.equal(new Set(boxes.buttons.map(box => Math.round(box.top))).size, 1);
});

test('经典蓝牙搜索和普通搜索各自发起，结果可见且不更改播放输出', async t => {
  const { page, posts } = await openApp(t, { viewport: { width: 390, height: 844 } });
  await page.route('**/app/tingyu/inspect', route => route.fulfill({ json: {
    canSearch: true, speakers: [], issues: [], decoder: 'bundled', audioSource: true,
  }}));
  const queries = [];
  await page.route('**/app/tingyu/discover', route => {
    const query = route.request().postDataJSON();
    queries.push(query);
    return route.fulfill({ json: query.classic
      ? [{ name:'测试蓝牙音箱', address:'AA:BB:CC:DD:EE:01', kind:'audio' }] : [] });
  });
  const click = name => page.getByRole('button', { name }).click({ timeout: 3500 });
  await click(/NAS 后台/);
  await click(/播放输出设置/);
  await click('蓝牙音箱');
  await page.getByText(/静默检测通过/).waitFor({ timeout: 3500 });
  await click('只搜经典蓝牙音箱');
  await page.getByRole('button', { name: '配对并连接' }).waitFor({ timeout: 3500 });
  assert.ok(await page.getByText('测试蓝牙音箱').isVisible());
  assert.equal(await page.locator('dialog').evaluate(el => el.scrollWidth > el.clientWidth + 1), false);
  await click('重新搜索');
  await page.getByText(/本次未扫到/).waitFor({ timeout: 3500 });
  assert.deepEqual(queries, [{classic:true}, {}]);
  assert.deepEqual(posts, []);
});

test('已配对但缺少音频服务时仍可见，手动验证前不能保存或试听', async t => {
  const { page, posts } = await openApp(t, { viewport: { width: 390, height: 844 } });
  const device = { name:'客厅无线音箱', address:'AA:BB:CC:DD:EE:01' };
  const state = { canSearch:true, speakers:[], pendingSpeakers:[device], issues:[] };
  await page.route('**/app/tingyu/inspect', r => r.fulfill({ json:state }));
  const requests = [];
  await page.route('**/app/tingyu/connect', r => {
    requests.push(r.request().postDataJSON());
    return r.fulfill({ json: { ...state, speakers:[{ ...device, connected:true }], pendingSpeakers:[] } });
  });
  const button = name => page.getByRole('button', { name });
  await button(/NAS 后台/).click();
  await button(/播放输出设置/).click();
  await button('蓝牙音箱').click();
  await page.getByText(/已配对，待验证音频服务/).waitFor({ timeout:3500 });
  assert.ok(await page.getByText(device.name).isVisible());
  assert.equal(await page.getByText('未检测到已配对的音箱').count(), 0);
  assert.ok(await button('保存设置').isDisabled());
  assert.ok(await button('保存并试听').isDisabled());
  assert.equal(await button(/仅试听/).count(), 0);
  assert.deepEqual(requests, []);
  await button('验证并连接').click();
  await page.getByText(/已连接 客厅无线音箱/).waitFor({ timeout:3500 });
  assert.deepEqual(requests, [{ address:device.address, pair:false }]);
  assert.deepEqual(posts, []);
});

test('连接超时后只在重新检测到目标音箱已就绪时清除错误，且不保存或试听', async t => {
  const { page, posts } = await openApp(t, { viewport: { width: 390, height: 844 } });
  const device = { name:'书房音箱', address:'AA:BB:CC:DD:EE:01' };
  let attempts = 0;
  await page.route('**/app/tingyu/inspect', r => r.fulfill({ json: {
    canSearch:true, audioSource:true, issues:[], speakers:[
      { ...device, connected:attempts === 2 },
      { name:'客厅音箱', address:'AA:BB:CC:DD:EE:02', connected:true },
    ],
  }}));
  await page.route('**/app/tingyu/connect', r => {
    attempts++;
    return r.fulfill({ status:400, json:{error:'蓝牙连接超时'} });
  });
  const button = name => page.getByRole('button', { name, exact:typeof name === 'string' });
  await button(/NAS 后台/).click();
  await button(/播放输出设置/).click();
  await button('蓝牙音箱').click();
  await page.getByRole('combobox', { name:'蓝牙音箱' }).selectOption(device.address, { timeout:3500 });
  await button('连接').click();
  await page.getByText('蓝牙连接超时').waitFor({ timeout:3500 });
  await button('连接').click();
  await page.getByText(/已连接 书房音箱/).waitFor({ timeout:3500 });
  assert.equal(await page.getByText('蓝牙连接超时').count(), 0);
  assert.equal(attempts, 2);
  assert.deepEqual(posts, []);
});
