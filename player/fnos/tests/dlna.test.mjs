import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import {
  discover, connect, play, _internals, _setAdapters, _resetAdapters,
} from '../dlna.mjs';

const UDN = 'uuid:11111111-2222-3333-4444-555555555555';
const OTHER = 'uuid:99999999-8888-7777-6666-555555555555';
const ADDRESS = 'http://192.168.1.20:8090/desc.xml';
const LAN = [{ address: '192.168.1.5', netmask: '255.255.255.0', family: 'IPv4', internal: false }];
const nets = _internals.lanInterfaces(LAN);

function description(options = {}) {
  const {
    name = '客厅 &amp; 电视',
    udn = UDN,
    avType = 'urn:schemas-upnp-org:service:AVTransport:1',
    avControl = '/ctl/av',
    rcType = 'urn:schemas-upnp-org:service:RenderingControl:1',
    rcControl = '/ctl/rc',
    prefix = '',
    urlBase = null,
    deviceListFirst = false,
  } = options;
  const p = prefix ? prefix + ':' : '';
  const service = (type, control) => type === null ? '' :
    `<${p}service><${p}serviceType>${type}</${p}serviceType>` +
    `<${p}serviceId>urn:upnp-org:serviceId:test</${p}serviceId>` +
    `<${p}controlURL>${control}</${p}controlURL>` +
    `<${p}eventSubURL>/event</${p}eventSubURL><${p}SCPDURL>/scpd</${p}SCPDURL></${p}service>`;
  const services = '<serviceList>' + service(avType, avControl) + service(rcType, rcControl) + '</serviceList>';
  const embedded = '<deviceList><device><friendlyName>嵌入式</friendlyName>' +
    `<UDN>${OTHER}</UDN>${services}</device></deviceList>`;
  return '<?xml version="1.0"?><root xmlns="urn:schemas-upnp-org:device-1-0">' +
    '<device><deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType>' +
    `<friendlyName>${name}</friendlyName><manufacturer>Test</manufacturer>` +
    `<UDN>${udn}</UDN>` + (urlBase ? `<URLBase>${urlBase}</URLBase>` : '') +
    (deviceListFirst ? embedded + services : services + embedded) +
    '</device></root>';
}

function msResponse(host = '192.168.1.20:8090', usn = UDN) {
  return 'HTTP/1.1 200 OK\r\n' +
    'ST: urn:schemas-upnp-org:device:MediaRenderer:1\r\n' +
    `USN: ${usn}::urn:schemas-upnp-org:device:MediaRenderer:1\r\n` +
    `LOCATION: http://${host}/desc.xml\r\nSERVER: Test/1.0 UPnP/1.1\r\n\r\n`;
}

function use(t, overrides) {
  _setAdapters(overrides);
  t.after(() => _resetAdapters());
}

function track(t, name = '歌.mp3', data = '0123456789', title = 'A&B <C> "D\'') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tingyu-dlna-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, name);
  writeFileSync(path, data);
  return { id: 'track-1', title, path };
}

function rendererFor(fake, address = '127.0.0.1') {
  return {
    id: UDN, name: '测试电视', address,
    av: { url: fake.av, type: 'urn:schemas-upnp-org:service:AVTransport:1' },
    rc: { url: fake.rc, type: 'urn:schemas-upnp-org:service:RenderingControl:1' },
    lock: Promise.resolve(),
  };
}

const secondsOf = value => {
  const parts = String(value).split(':').map(Number);
  return parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : 0;
};

async function waitFor(check, timeout = 2000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('等待超时');
}

async function fakeDevice(t, options = {}) {
  const device = {
    commands: [], uri: '', meta: '', volume: null, seek: null, seekCount: 0,
    seekAttempts: [], mediaChecks: [], transport: 'STOPPED', polls: 0, pausedPolls: 0,
    stopDelay: options.stopDelay ?? 0,
    seekMode: options.seekMode ?? 'ok',
    failPlay: options.failPlay ?? false,
    offlinePolls: options.offlinePolls ?? false,
    neverPlays: options.neverPlays ?? false,
    transportStatus: options.transportStatus ?? 'OK',
    stuckAfterPlay: options.stuckAfterPlay ?? false,
    stopAfterPolls: options.stopAfterPolls ?? 2,
    resumeAfterPausedPolls: options.resumeAfterPausedPolls ?? 0,
    stoppedResumeAfterPolls: options.stoppedResumeAfterPolls ?? 0,
    stoppedPolls: 0,
    pauseFirstPoll: options.pauseFirstPoll ?? false,
    // A renderer can briefly report STOPPED while it switches input.
    stopFirstPoll: options.stopFirstPoll ?? false,
    firstPollDone: false,
    // Lose GetPositionInfo after a few reads following a NAS resume, which
    // simulates a device that stops exposing progress mid-confirmation.
    positionLossAfter: options.positionLossAfter ?? 0,
    resumePositionReads: 0,
    // The track reaches its end after this many reads following a NAS resume,
    // before a frozen resume would be judged ignored.
    finishAfterResumeReads: options.finishAfterResumeReads ?? 0,
    // A renderer that acknowledges Play with 200 but keeps the current track
    // paused ('same-uri') or never plays again (true).
    ignoreResume: options.ignoreResume ?? false,
    uploads: 0,
    played: false,
    // The resume verification read may answer TRANSITIONING or fail once
    // (network/HTTP), then the renderer starts playing.
    verifyReply: options.verifyReply ?? '',
    verifyArmed: '',
    verifyReady: '',
    positionInfoUnsupported: options.positionInfoUnsupported ?? false,
    clearPositionOnStop: options.clearPositionOnStop ?? false,
    // A NAS Pause answered with STOPPED, and a Play that restarts at 0:00.
    pauseToStopped: options.pauseToStopped ?? false,
    playResetsPosition: options.playResetsPosition ?? false,
    seekUpdatesPosition: options.seekUpdatesPosition ?? false,
    relTime: options.relTime ?? '00:00:00',
    trackDuration: options.trackDuration ?? '00:00:00',
    // Real renderers usually report the URI they are playing. Default to the
    // cast media so position evidence is attributable; tests override it to
    // simulate a takeover or an opaque/empty TrackURI.
    trackUri: options.trackUri,
    // A real renderer advances its position while playing. Successful resume
    // samples opt in so a stationary RelTime keeps its own meaning; a slow
    // start can hold the position for the first few reads after the resume.
    advance: options.advance ?? 0,
    advanceAfter: options.advanceAfter ?? 0,
    // A guarded recovery cast is the first Play of its own session, not a
    // second Play on an existing one.
    advanceFirstPlay: options.advanceFirstPlay ?? false,
    resumeReads: 0,
    finish() { device.transport = 'STOPPED'; },
    pause(state = 'PAUSED_PLAYBACK') { device.transport = state; device.pausedPolls = 0; device.stoppedPolls = 0; },
    resume() { device.transport = 'PLAYING'; device.polls = 0; device.pausedPolls = 0; device.stoppedPolls = 0; },
  };
  const envelope = inner => '<?xml version="1.0"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>' +
    inner + '</s:Body></s:Envelope>';
  const fault = envelope('<s:Fault><faultstring>rejected</faultstring></s:Fault>');
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405);
      res.end();
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const action = /<u:([A-Za-z0-9]+)/.exec(body)?.[1] ?? '';
    if (action !== 'GetTransportInfo' && action !== 'GetPositionInfo') device.commands.push(action);
    const value = tag => _internals.xmlValue(body, tag);
    const respond = (status, xml) => {
      res.writeHead(status, { 'Content-Type': 'text/xml; charset="utf-8"' });
      res.end(xml);
    };
    if (action === 'SetAVTransportURI') {
      device.uri = value('CurrentURI') ?? '';
      device.meta = value('CurrentURIMetaData') ?? '';
      device.uploads++;
      device.transport = 'STOPPED';
      respond(200, envelope('<u:SetAVTransportURIResponse/>'));
    } else if (action === 'Play') {
      if (device.failPlay) return respond(500, fault);
      if (device.uri) {
        try {
          const response = await fetch(device.uri, { headers: { Range: 'bytes=2-4' } });
          device.mediaChecks.push({ status: response.status, body: await response.text(),
            range: response.headers.get('content-range') });
        } catch (error) {
          device.mediaChecks.push({ error: String(error) });
        }
      }
      const resumeAttempt = device.played;
      const ignored = device.played && (device.ignoreResume === true ||
        (device.ignoreResume === 'same-uri' && device.uploads === 1));
      // The next verification read after an ignored resume may be unclear.
      if (ignored && resumeAttempt && device.verifyReply && !device.verifyArmed) {
        device.verifyArmed = device.verifyReply;
      }
      if (!ignored) {
        // Only a later Play (a NAS resume) restarts the file at 0:00.
        if (device.transport === 'STOPPED' && device.playResetsPosition &&
            device.commands.filter(name => name === 'Play').length > 1) device.relTime = '00:00:00';
        device.transport = device.neverPlays ? 'TRANSITIONING' : 'PLAYING';
        device.played = true;
        device.polls = 0;
        device.stoppedPolls = 0;
      }
      // Still an HTTP 200: the device claims it accepted Play.
      respond(200, envelope('<u:PlayResponse/>'));
    } else if (action === 'Pause') {
      if (device.pauseToStopped) {
        device.transport = 'STOPPED';
        device.stoppedPolls = 0;
      }
      respond(200, envelope('<u:PauseResponse/>'));
    } else if (action === 'Seek') {
      device.seekAttempts.push(device.transport);
      if (device.seekMode === 'always-fails' ||
          (device.seekMode === 'stopped-fails' && device.transport === 'STOPPED')) {
        return respond(500, fault);
      }
      device.seek = value('Target') ?? null;
      device.seekCount++;
      if (device.seekUpdatesPosition) device.relTime = device.seek;
      respond(200, envelope('<u:SeekResponse/>'));
    } else if (action === 'Stop') {
      if (device.stopDelay) await new Promise(resolve => setTimeout(resolve, device.stopDelay));
      device.transport = 'STOPPED';
      respond(200, envelope('<u:StopResponse/>'));
    } else if (action === 'GetPositionInfo') {
      if (device.verifyArmed) {
        device.verifyReady = device.verifyArmed;
        device.verifyArmed = '';
      }
      if (device.positionInfoUnsupported) return respond(500, fault);
      const resumed = device.transport === 'PLAYING' &&
        device.commands.filter(name => name === 'Play').length > 1;
      if (resumed) device.resumePositionReads++;
      if (device.positionLossAfter && resumed &&
          device.resumePositionReads > device.positionLossAfter) return respond(500, fault);
      // Simulated progress starts with the NAS resume, not the initial cast,
      // so the frozen pause position stays exact for the assertions below.
      const resumedPlay = device.advance && device.transport === 'PLAYING' &&
        (device.advanceFirstPlay ||
          device.commands.filter(name => name === 'Play').length > 1);
      if (resumedPlay) device.resumeReads++;
      if (resumedPlay && device.resumeReads > device.advanceAfter) {
        device.relTime = _internals.formatTime(secondsOf(device.relTime) + device.advance);
      }
      respond(200, envelope('<u:GetPositionInfoResponse>' +
        '<TrackDuration>' + device.trackDuration + '</TrackDuration>' +
        '<RelTime>' + device.relTime + '</RelTime>' +
        '<TrackURI>' + _internals.escapeXml(device.trackUri ?? device.uri) + '</TrackURI>' +
        '</u:GetPositionInfoResponse>'));
    } else if (action === 'GetTransportInfo') {
      if (device.offlinePolls) return respond(500, fault);
      // Reaching the end shows up as STOPPED on the transport poll, with the
      // final position read separately landing on the duration.
      if (device.finishAfterResumeReads && device.transport === 'PLAYING' &&
          device.resumePositionReads >= device.finishAfterResumeReads) {
        device.relTime = device.trackDuration;
        device.transport = 'STOPPED';
      }
      if (device.verifyReady) {
        const mode = device.verifyReady;
        device.verifyReady = '';
        // The renderer starts playing, but this read cannot prove it.
        device.transport = 'PLAYING';
        if (mode === 'error') return respond(500, fault);
        return respond(200, envelope('<u:GetTransportInfoResponse>' +
          '<CurrentTransportState>TRANSITIONING</CurrentTransportState>' +
          '<CurrentTransportStatus>OK</CurrentTransportStatus>' +
          '</u:GetTransportInfoResponse>'));
      }
      device.polls++;
      if (device.stopFirstPoll && !device.firstPollDone) {
        device.firstPollDone = true;
        device.transport = 'STOPPED';
        device.stoppedPolls = 0;
      } else if (device.pauseFirstPoll && !device.firstPollDone) {
        device.firstPollDone = true;
        device.transport = 'PAUSED_PLAYBACK';
        device.pausedPolls = 0;
      }
      if (device.transport === 'STOPPED' && device.stoppedResumeAfterPolls &&
          ++device.stoppedPolls >= device.stoppedResumeAfterPolls) {
        device.transport = 'PLAYING';
        device.polls = 0;
        device.stoppedPolls = 0;
      } else if ((device.transport === 'PAUSED_PLAYBACK' || device.transport === 'PAUSED') &&
          device.resumeAfterPausedPolls && ++device.pausedPolls >= device.resumeAfterPausedPolls) {
        device.resume();
      } else if (device.stuckAfterPlay && device.transport === 'PLAYING' && device.polls >= 2) {
        device.transport = 'TRANSITIONING';
      } else if (!device.stuckAfterPlay && device.transport === 'PLAYING' &&
          device.polls >= device.stopAfterPolls) {
        device.transport = 'STOPPED';
        if (device.clearPositionOnStop) {
          device.relTime = '00:00:00';
          device.trackDuration = '00:00:00';
        }
      }
      respond(200, envelope('<u:GetTransportInfoResponse>' +
        '<CurrentTransportState>' + device.transport + '</CurrentTransportState>' +
        '<CurrentTransportStatus>' + device.transportStatus + '</CurrentTransportStatus>' +
        '</u:GetTransportInfoResponse>'));
    } else if (action === 'SetVolume') {
      device.volume = Number(value('DesiredVolume'));
      respond(200, envelope('<u:SetVolumeResponse/>'));
    } else {
      respond(200, envelope('<u:OK/>'));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });
  return { device, base, av: base + '/av', rc: base + '/rc' };
}

test('解析设备描述的相对/绝对控制地址、服务版本与实体，忽略嵌入设备', () => {
  const xml = description({ name: '厨房 &amp; 音箱',
    avType: 'urn:schemas-upnp-org:service:AVTransport:3', avControl: 'control/av',
    rcType: 'urn:schemas-upnp-org:service:RenderingControl:2',
    rcControl: 'http://192.168.1.20:8090/abs/rc', prefix: 'd' });
  const device = _internals.parseDescription(xml, ADDRESS, nets, UDN);
  assert.equal(device.id, UDN);
  assert.equal(device.name, '厨房 & 音箱');
  assert.equal(device.address, '192.168.1.20');
  assert.equal(device.av.url, 'http://192.168.1.20:8090/control/av');
  assert.equal(device.av.type, 'urn:schemas-upnp-org:service:AVTransport:3');
  assert.equal(device.rc.url, 'http://192.168.1.20:8090/abs/rc');
  assert.equal(device.rc.type, 'urn:schemas-upnp-org:service:RenderingControl:2');
});

test('接受 RINCON、tv-1 等厂商 UDN，拒绝 URL、空白和超长标识', () => {
  for (const udn of ['uuid:RINCON_ABC123', 'uuid:tv-1', 'uuid:abc_DEF.1-2']) {
    assert.equal(_internals.parseDescription(description({ udn }), ADDRESS, nets).id, udn);
  }
  for (const udn of ['uuid:http://evil', 'uuid:abc def', 'uuid:' + 'a'.repeat(65),
    'uuid:abc/def', UDN + '?x']) {
    assert.equal(_internals.parseDescription(description({ udn }), ADDRESS, nets), null, udn);
  }
});

test('遵循同主机 URLBase，并在 deviceList 位于 serviceList 前时仍解析根设备', () => {
  const withBase = _internals.parseDescription(description({
    urlBase: 'http://192.168.1.20:8090/base/', avControl: 'ctl/av',
    rcControl: 'ctl/rc', deviceListFirst: true,
  }), ADDRESS, nets);
  assert.equal(withBase.id, UDN);
  assert.equal(withBase.name, '客厅 & 电视');
  assert.equal(withBase.av.url, 'http://192.168.1.20:8090/base/ctl/av');
  assert.equal(withBase.rc.url, 'http://192.168.1.20:8090/base/ctl/rc');
  for (const urlBase of ['http://192.168.1.99:8090/', 'http://user:pass@192.168.1.20:8090/',
    'https://192.168.1.20:8090/', 'http://192.168.1.5:8090/']) {
    assert.equal(_internals.parseDescription(description({ urlBase }), ADDRESS, nets), null, urlBase);
  }
});

test('拒绝回环、跨子网、自身、来源不一致、凭据、非 HTTP、非 IP 控制地址与外部实体', () => {
  const good = _internals.parseDescription(description(), ADDRESS, nets);
  assert.equal(good.name, '客厅 & 电视');
  assert.equal(good.id, UDN);

  assert.equal(_internals.validateLocation('http://192.168.1.20:8090/desc.xml', '192.168.1.20', nets),
    'http://192.168.1.20:8090/desc.xml');
  for (const [url, source] of [
    ['http://127.0.0.1:8090/desc.xml', '127.0.0.1'],
    ['http://192.168.1.20:8090/desc.xml', '127.0.0.1'],
    ['http://10.0.0.2:8090/desc.xml', '10.0.0.2'],
    ['http://192.168.1.20:8090/desc.xml', '192.168.1.21'],
    ['http://192.168.1.5:8090/desc.xml', '192.168.1.5'],
    ['http://user:pass@192.168.1.20:8090/desc.xml', '192.168.1.20'],
    ['https://192.168.1.20:8090/desc.xml', '192.168.1.20'],
    ['http://media.local:8090/desc.xml', '192.168.1.20'],
    ['http://[::1]:8090/desc.xml', '::1'],
  ]) assert.equal(_internals.validateLocation(url, source, nets), null, url);

  const reject = xml => assert.equal(_internals.parseDescription(xml, ADDRESS, nets), null);
  reject(description({ udn: 'not-a-uuid' }));
  reject(description({ avType: null }));
  reject('<!DOCTYPE root [<!ENTITY e "x">]>' + description());
  reject(description({ avControl: 'http://192.168.1.99:8090/av' }));
  reject(description({ avControl: 'http://192.168.1.5:8090/av' }));
  reject(description({ avControl: 'http://user:pass@192.168.1.20:8090/av' }));
  reject(description({ avControl: 'https://192.168.1.20:8090/av' }));
  reject(description({ avControl: 'http://media.local:8090/av' }));
});

test('SSDP 结果只保留同子网且 LOCATION 一致的设备，按 UDN 去重并只返回公开信息', async t => {
  const calls = [];
  use(t, {
    interfaces: () => LAN,
    now: () => 1000,
    search: async interfaces => {
      assert.deepEqual(interfaces, nets);
      return [
        { text: msResponse(), source: '192.168.1.20' },
        { text: msResponse(), source: '192.168.1.20' },
        { text: msResponse('192.168.1.30:8090'), source: '192.168.1.31' },
        { text: msResponse('127.0.0.1:8090'), source: '127.0.0.1' },
        { text: msResponse('10.0.0.9:8090'), source: '10.0.0.9' },
        { text: 'HTTP/1.1 200 OK\r\nLOCATION: about:blank\r\n\r\n', source: '192.168.1.20' },
        { text: 'garbage', source: '192.168.1.20' },
      ];
    },
    describe: async (candidate, signal, interfaces) => {
      calls.push(candidate.location);
      assert.deepEqual(interfaces, nets);
      return _internals.parseDescription(description(), candidate.location, interfaces, candidate.usn);
    },
  });
  const devices = await discover();
  assert.deepEqual(devices, [{ id: UDN, name: '客厅 & 电视', address: '192.168.1.20' }]);
  assert.deepEqual(calls, [ADDRESS]);
  const renderer = await connect(UDN);
  assert.equal(renderer.address, '192.168.1.20');
  assert.equal(renderer.av.url, 'http://192.168.1.20:8090/ctl/av');
  assert.equal(renderer.rc.url, 'http://192.168.1.20:8090/ctl/rc');
  assert.equal(calls.length, 1);
  await assert.rejects(connect(OTHER), /离线|重新搜索/);
  assert.equal(calls.length, 2);
});

test('短缓存过期后按稳定 UDN 重新发现同一设备的新地址', async t => {
  let clock = 0;
  let host = '192.168.1.20';
  let found = true;
  use(t, {
    interfaces: () => LAN,
    now: () => clock,
    search: async () => found ? [{ text: msResponse(host + ':8090'), source: host }] : [],
    describe: async candidate =>
      _internals.parseDescription(description(), candidate.location, nets, candidate.usn),
  });
  const [device] = await discover();
  assert.equal(device.address, '192.168.1.20');
  const first = await connect(UDN);
  assert.equal(first.address, '192.168.1.20');
  host = '192.168.1.21';
  clock += 60000;
  const second = await connect(UDN);
  assert.equal(second, first);
  assert.equal(second.address, '192.168.1.21');
  assert.equal(second.av.url, 'http://192.168.1.21:8090/ctl/av');
  found = false;
  clock += 60000;
  await assert.rejects(connect(UDN), /离线/);
});

test('单曲投放地址随机且仅允许接收设备 GET/HEAD，复用 Range 并在关闭后撤销', async t => {
  const item = track(t);
  const media = await _internals.openMedia(item, '127.0.0.1', '127.0.0.1');
  t.after(() => media.close());
  assert.match(media.url, /^http:\/\/127\.0\.0\.1:\d+\/d\/[0-9a-f]{48}\.mp3$/);
  assert.equal(await (await fetch(media.url)).text(), '0123456789');
  const part = await fetch(media.url, { headers: { Range: 'bytes=2-4' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 2-4/10');
  assert.equal(await part.text(), '234');
  assert.equal(await (await fetch(media.url, { headers: { Range: 'bytes=-2' } })).text(), '89');
  assert.equal(await (await fetch(media.url, { headers: { Range: 'bytes=7-' } })).text(), '789');
  assert.equal((await fetch(media.url, { headers: { Range: 'bytes=11-' } })).status, 416);
  const head = await fetch(media.url, { method: 'HEAD' });
  assert.equal(head.headers.get('content-length'), '10');
  assert.equal(await head.text(), '');
  const wrong = new URL(media.url);
  wrong.pathname = '/d/guess.mp3';
  assert.equal((await fetch(wrong)).status, 404);
  assert.equal((await fetch(media.url, { method: 'POST' })).status, 405);
  const second = await _internals.openMedia(item, '127.0.0.1', '127.0.0.1');
  assert.notEqual(second.url, media.url);
  second.close();
  const denied = await _internals.openMedia(item, '127.0.0.2', '127.0.0.1');
  const refused = await fetch(denied.url);
  assert.equal(refused.status, 403);
  await refused.text();
  denied.close();
  media.close();
  await assert.rejects(fetch(media.url));
});

test('投放按 SOAP 顺序设置音量、转义 DIDL、允许设备按范围读取并在自然结束后撤销', async t => {
  const item = track(t);
  const fake = await fakeDevice(t);
  use(t, { localAddress: () => '127.0.0.1', pause: async () => {} });
  let started = 0;
  await play(item, rendererFor(fake), 40, new AbortController().signal, null, 0, 1, () => started++);
  assert.equal(started, 1);
  assert.equal(fake.device.volume, 40);
  assert.deepEqual(fake.device.commands, ['SetVolume', 'SetAVTransportURI', 'Play']);
  assert.match(fake.device.uri, /^http:\/\/127\.0\.0\.1:\d+\/d\/[0-9a-f]{48}\.mp3$/);
  assert.ok(fake.device.meta.includes('<dc:title>A&amp;B &lt;C&gt; &quot;D&apos;</dc:title>'));
  assert.ok(fake.device.meta.includes('http-get:*:audio/mpeg:*'));
  assert.deepEqual(fake.device.mediaChecks, [{ status: 206, body: '234', range: 'bytes 2-4/10' }]);
  await assert.rejects(fetch(fake.device.uri));
});

test('无 RenderingControl 时使用设备自身音量且不阻断播放', async t => {
  const item = track(t);
  const fake = await fakeDevice(t);
  use(t, { localAddress: () => '127.0.0.1', pause: async () => {} });
  const renderer = rendererFor(fake);
  renderer.rc = null;
  await play(item, renderer, 100, new AbortController().signal, null, 0, 1);
  assert.equal(fake.device.volume, null);
  assert.deepEqual(fake.device.commands, ['SetAVTransportURI', 'Play']);
});

test('仅支持播放中定位时回退到 Play 后 Seek，并报告不支持的设备', async t => {
  const item = track(t);
  const direct = await fakeDevice(t);
  use(t, { localAddress: () => '127.0.0.1', pause: async () => {} });
  await play(item, rendererFor(direct), 30, new AbortController().signal, null, 62, 1);
  assert.equal(direct.device.seek, '00:01:02');
  assert.deepEqual(direct.device.commands, ['SetVolume', 'SetAVTransportURI', 'Seek', 'Play']);
  assert.deepEqual(direct.device.seekAttempts, ['STOPPED']);

  const fallback = await fakeDevice(t, { seekMode: 'stopped-fails' });
  await play(item, rendererFor(fallback), 30, new AbortController().signal, null, 61, 1);
  assert.deepEqual(fallback.device.seekAttempts, ['STOPPED', 'PLAYING']);
  assert.equal(fallback.device.seek, '00:01:01');
  assert.deepEqual(fallback.device.commands,
    ['SetVolume', 'SetAVTransportURI', 'Seek', 'Play', 'Seek']);

  const unsupported = await fakeDevice(t, { seekMode: 'always-fails' });
  await assert.rejects(
    play(item, rendererFor(unsupported), 30, new AbortController().signal, null, 10, 1),
    /跳转进度/);
  await waitFor(() => unsupported.device.commands.includes('Stop'));
  await assert.rejects(fetch(unsupported.device.uri));
});

test('中断立即撤销媒体，旧会话 Stop 串行先于新会话且不影响新播放', async t => {
  const item = track(t);
  const fake = await fakeDevice(t, { stopDelay: 150, stopAfterPolls: 1e9 });
  use(t, { localAddress: () => '127.0.0.1', pause: async () => {} });
  const renderer = rendererFor(fake);
  const first = new AbortController();
  let notifyFirst;
  const firstPlaying = new Promise(resolve => { notifyFirst = resolve; });
  const one = play(item, renderer, 30, first.signal, null, 0, 1, () => notifyFirst());
  await firstPlaying;
  const firstUrl = fake.device.uri;
  first.abort();
  const second = new AbortController();
  let notifySecond;
  const secondPlaying = new Promise(resolve => { notifySecond = resolve; });
  const two = play(item, renderer, 30, second.signal, null, 0, 1, () => notifySecond());
  await one;
  await assert.rejects(fetch(firstUrl));
  await secondPlaying;
  fake.device.finish();
  await two;
  assert.deepEqual(fake.device.commands,
    ['SetVolume', 'SetAVTransportURI', 'Play', 'Stop',
      'SetVolume', 'SetAVTransportURI', 'Play']);
});

test('搜索改写共享 renderer 时旧会话仍向原设备发送 Stop', async t => {
  const item = track(t);
  const original = await fakeDevice(t, { stopAfterPolls: 1e9 });
  const other = await fakeDevice(t);
  use(t, { localAddress: () => '127.0.0.1', pause: async () => {} });
  const renderer = rendererFor(original);
  const controller = new AbortController();
  let notify;
  const started = new Promise(resolve => { notify = resolve; });
  const running = play(item, renderer, 30, controller.signal, null, 0, 1, () => notify());
  await started;
  // Simulate syncRenderers relocating the shared renderer during playback.
  renderer.av = { url: other.av, type: 'urn:schemas-upnp-org:service:AVTransport:1' };
  renderer.rc = { url: other.rc, type: 'urn:schemas-upnp-org:service:RenderingControl:1' };
  controller.abort();
  await running;
  await waitFor(() => original.device.commands.includes('Stop'));
  assert.deepEqual(other.device.commands, []);
});

test('CurrentTransportStatus=ERROR_OCCURRED 报错而非当作自然结束', async t => {
  const item = track(t);
  const fake = await fakeDevice(t, { transportStatus: 'ERROR_OCCURRED' });
  use(t, { localAddress: () => '127.0.0.1', pause: async () => {} });
  await assert.rejects(
    play(item, rendererFor(fake), 30, new AbortController().signal, null, 0, 1),
    /播放出错/);
  await waitFor(() => fake.device.commands.includes('Stop'));
  await assert.rejects(fetch(fake.device.uri));
});

test('播放后长时间卡在 TRANSITIONING 以超时错误结束', async t => {
  const item = track(t);
  let clock = 0;
  const fake = await fakeDevice(t, { stuckAfterPlay: true, stopAfterPolls: 1e9 });
  use(t, { localAddress: () => '127.0.0.1', now: () => clock,
    pause: async ms => { clock += ms; } });
  await assert.rejects(
    play(item, rendererFor(fake), 30, new AbortController().signal, null, 0, 1),
    /长时间未进入播放状态/);
  await waitFor(() => fake.device.commands.includes('Stop'));
});

test('闲置 renderer 在短缓存过期后被清理，避免永久累积', async t => {
  let clock = 0;
  let found = true;
  use(t, {
    interfaces: () => LAN,
    now: () => clock,
    search: async () => found ? [{ text: msResponse(), source: '192.168.1.20' }] : [],
    describe: async candidate =>
      _internals.parseDescription(description(), candidate.location, nets, candidate.usn),
  });
  await discover();
  await connect(UDN);
  assert.equal(_internals.rendererCount(), 1);
  clock += 600001;
  found = false;
  await discover();
  assert.equal(_internals.rendererCount(), 0);
});

test('设备轮询失败、拒绝 Play 或始终不开始时以中文错误结束并清理媒体', async t => {
  const item = track(t);
  use(t, { localAddress: () => '127.0.0.1', pause: async () => {} });

  const offline = await fakeDevice(t, { offlinePolls: true });
  await assert.rejects(
    play(item, rendererFor(offline), 30, new AbortController().signal, null, 0, 1),
    /离线|未响应/);
  await waitFor(() => offline.device.commands.includes('Stop'));
  await assert.rejects(fetch(offline.device.uri));

  const rejected = await fakeDevice(t, { failPlay: true });
  await assert.rejects(
    play(item, rendererFor(rejected), 30, new AbortController().signal, null, 0, 1),
    /拒绝/);
  await waitFor(() => rejected.device.commands.includes('Stop'));
  await assert.rejects(fetch(rejected.device.uri));

  let clock = 0;
  const stuck = await fakeDevice(t, { neverPlays: true });
  use(t, { localAddress: () => '127.0.0.1', now: () => clock,
    pause: async ms => { clock += ms; } });
  await assert.rejects(
    play(item, rendererFor(stuck), 30, new AbortController().signal, null, 0, 1),
    /未开始播放/);
  await waitFor(() => stuck.device.commands.includes('Stop'));
});

test('设备端暂停只上报状态变化，长时间暂停不触发启动超时，也不停止或重新投放', async t => {
  const item = track(t);
  let clock = 0;
  const fake = await fakeDevice(t, { stopAfterPolls: 2, resumeAfterPausedPolls: 20 });
  use(t, { localAddress: () => '127.0.0.1', now: () => clock, pause: async ms => { clock += ms; } });
  const states = [];
  await play(item, rendererFor(fake), 40, new AbortController().signal, null, 0, 1, state => {
    states.push(state);
    // The speaker's pause key, pressed once the stream is confirmed playing.
    if (state === 'playing' && !fake.device.pausedOnce) {
      fake.device.pausedOnce = true;
      fake.device.pause();
    }
  });
  // Repeated PAUSED polls must not report again; resuming reports once more.
  assert.deepEqual(states, ['playing', 'paused', 'playing']);
  assert.ok(clock >= 15000, '暂停超过启动超时仍应保持会话');
  assert.equal(fake.device.commands.filter(name => name === 'Stop').length, 0);
  assert.equal(fake.device.commands.filter(name => name === 'SetAVTransportURI').length, 1);
  assert.equal(fake.device.commands.filter(name => name === 'Play').length, 1);
  await assert.rejects(fetch(fake.device.uri));
});

test('设备在首帧前暂停时不上报开始播放，长时间暂停后仍可恢复', async t => {
  const item = track(t);
  let clock = 0;
  const fake = await fakeDevice(t, { stopAfterPolls: 2, resumeAfterPausedPolls: 20, pauseFirstPoll: true });
  use(t, { localAddress: () => '127.0.0.1', now: () => clock, pause: async ms => { clock += ms; } });
  const states = [];
  await play(item, rendererFor(fake), 40, new AbortController().signal, null, 0, 1, state => states.push(state));
  assert.deepEqual(states, ['paused', 'playing']);
  assert.ok(clock >= 15000, '首帧前的暂停不计入启动超时');
  assert.equal(fake.device.commands.includes('Stop'), false);
});

test('设备以 PAUSED 上报时同样同步暂停并在恢复后继续', async t => {
  const item = track(t);
  let clock = 0;
  const fake = await fakeDevice(t, { stopAfterPolls: 2, resumeAfterPausedPolls: 3 });
  use(t, { localAddress: () => '127.0.0.1', now: () => clock, pause: async ms => { clock += ms; } });
  const states = [];
  await play(item, rendererFor(fake), 40, new AbortController().signal, null, 0, 1, state => {
    states.push(state);
    if (state === 'playing' && !fake.device.pausedOnce) {
      fake.device.pausedOnce = true;
      fake.device.pause('PAUSED');
    }
  });
  assert.deepEqual(states, ['playing', 'paused', 'playing']);
  assert.equal(fake.device.commands.includes('Stop'), false);
});

test('设备按暂停上报 STOPPED 且进度未到时，冻结进度并保持暂停，不切歌也不重投', async t => {
  const item = track(t);
  let clock = 0;
  const fake = await fakeDevice(t, { stopAfterPolls: 2, stoppedResumeAfterPolls: 20 });
  use(t, { localAddress: () => '127.0.0.1', now: () => clock, pause: async ms => { clock += ms; } });
  const states = [];
  const pausedAt = [];
  let playing = 0;
  await play(item, rendererFor(fake), 40, new AbortController().signal, null, 0, 1, (state, seconds) => {
    states.push(state);
    if (state === 'paused') pausedAt.push(seconds);
    if (state !== 'playing') return;
    if (++playing === 1) {
      // Real 0.2.7 sequence: PAUSED via STOPPED at 2:19 of a 20:55 track.
      fake.device.relTime = '00:02:19';
      fake.device.trackDuration = '00:20:55';
      fake.device.transport = 'STOPPED';
    } else if (playing === 2) {
      fake.device.relTime = '00:20:55';
    }
  });
  assert.deepEqual(states, ['playing', 'paused', 'playing']);
  assert.deepEqual(pausedAt, [139]);
  assert.ok(clock >= 15000, '重复 STOPPED 仍保持会话');
  assert.equal(fake.device.commands.filter(name => name === 'Stop').length, 0);
  assert.equal(fake.device.commands.filter(name => name === 'SetAVTransportURI').length, 1);
  assert.equal(fake.device.commands.filter(name => name === 'Play').length, 1);
  await assert.rejects(fetch(fake.device.uri));
});

test('设备停止时进度字段清零，仍用最后有效采样按秒判定为暂停', async t => {
  const item = track(t);
  let clock = 0;
  const fake = await fakeDevice(t, { stopAfterPolls: 2, clearPositionOnStop: true,
    relTime: '00:02:19', trackDuration: '00:20:55' });
  use(t, { localAddress: () => '127.0.0.1', now: () => clock, pause: async ms => { clock += ms; } });
  const states = [];
  const pausedAt = [];
  await play(item, rendererFor(fake), 40, new AbortController().signal, null, 0, 1, (state, seconds) => {
    states.push(state);
    if (state === 'paused') {
      pausedAt.push(seconds);
      fake.device.clearPositionOnStop = false;
      fake.device.relTime = '00:20:55';
      fake.device.trackDuration = '00:20:55';
      fake.device.resume();
    }
  });
  assert.deepEqual(states, ['playing', 'paused', 'playing']);
  // Last sample was 139s and one second of playing followed; milliseconds are
  // not mistaken for seconds.
  assert.deepEqual(pausedAt, [140]);
  assert.equal(fake.device.commands.includes('Stop'), false);
});

test('设备暂停后自行切换曲目时结束会话并撤销媒体，不把 PLAYING 当作本曲恢复', async t => {
  const item = track(t);
  let clock = 0;
  const fake = await fakeDevice(t, { stopAfterPolls: 1e9,
    relTime: '00:02:19', trackDuration: '00:20:55' });
  use(t, { localAddress: () => '127.0.0.1', now: () => clock, pause: async ms => { clock += ms; } });
  const states = [];
  let stage = 0;
  await assert.rejects(play(item, rendererFor(fake), 40, new AbortController().signal,
    null, 0, 1, state => {
      states.push(state);
      if (state === 'playing' && stage === 0) {
        stage = 1;
        fake.device.trackUri = fake.device.uri;
        fake.device.transport = 'STOPPED';
      } else if (state === 'paused' && stage === 1) {
        stage = 2;
        // Another app starts a different track on the same speaker.
        fake.device.trackUri = 'http://192.168.1.20/other.mp3';
        fake.device.transport = 'PLAYING';
      }
    }), /切换到其他播放内容/);
  assert.deepEqual(states, ['playing', 'paused']);
  assert.equal(fake.device.commands.filter(name => name === 'Stop').length, 0);
  assert.equal(fake.device.commands.filter(name => name === 'Pause').length, 0);
  assert.equal(fake.device.commands.filter(name => name === 'SetAVTransportURI').length, 1);
  assert.equal(fake.device.commands.filter(name => name === 'Play').length, 1);
  // Our temporary media URL is gone, so the other source cannot pull it.
  await assert.rejects(fetch(fake.device.uri));
});

test('曲目确实播到末尾时 STOPPED 仍按自然结束处理', async t => {
  const item = track(t);
  let clock = 0;
  const fake = await fakeDevice(t, { stopAfterPolls: 2, relTime: '00:20:54', trackDuration: '00:20:55' });
  use(t, { localAddress: () => '127.0.0.1', now: () => clock, pause: async ms => { clock += ms; } });
  const states = [];
  await play(item, rendererFor(fake), 40, new AbortController().signal, null, 0, 1, state => states.push(state));
  assert.deepEqual(states, ['playing']);
  assert.equal(fake.device.commands.includes('Stop'), false);
});

test('设备不支持进度查询时，停止仍按常规曲终结束而不是卡在暂停', async t => {
  const item = track(t);
  let clock = 0;
  const fake = await fakeDevice(t, { stopAfterPolls: 2, positionInfoUnsupported: true });
  use(t, { localAddress: () => '127.0.0.1', now: () => clock, pause: async ms => { clock += ms; } });
  const states = [];
  await play(item, rendererFor(fake), 40, new AbortController().signal, null, 0, 1, state => states.push(state));
  assert.deepEqual(states, ['playing']);
  assert.equal(fake.device.commands.includes('Stop'), false);
});

test('NAS 主动暂停后设备以 STOPPED 响应且无进度查询，保持原曲并可原位继续', async t => {
  const item = track(t);
  let clock = 0;
  const fake = await fakeDevice(t, { stopAfterPolls: 1e9, positionInfoUnsupported: true,
    pauseToStopped: true });
  use(t, { localAddress: () => '127.0.0.1', now: () => clock, pause: async ms => { clock += ms; } });
  const states = [];
  const controls = {};
  const controller = new AbortController();
  const session = play(item, rendererFor(fake), 40, controller.signal, null, 0, 1,
    state => states.push(state), controls);
  await waitFor(() => states.includes('playing'));
  assert.equal(await controls.pause(), true);
  fake.device.pause();
  await waitFor(() => states.includes('paused'));
  // Repeated STOPPED polls of an accepted pause must never advance the track.
  clock += 5000;
  await waitFor(() => fake.device.polls >= 3);
  assert.deepEqual(states, ['playing', 'paused']);
  assert.equal(fake.device.commands.filter(name => name === 'Play').length, 1);
  assert.equal(fake.device.commands.includes('Stop'), false);
  // The same session continues on the same URI without a fresh cast or seek.
  assert.equal(await controls.resume(), true);
  await waitFor(() => states.filter(state => state === 'playing').length === 2);
  assert.equal(fake.device.commands.filter(name => name === 'SetAVTransportURI').length, 1);
  assert.equal(fake.device.commands.filter(name => name === 'Play').length, 2);
  assert.equal(fake.device.commands.includes('Seek'), false);
  controller.abort();
  await session;
});

test('外部停止后 NAS 恢复时，设备从头再播会补一次 Seek 回到暂停位置', async t => {
  const item = track(t);
  let clock = 0;
  const fake = await fakeDevice(t, { stopAfterPolls: 1e9, relTime: '00:02:23',
    trackDuration: '00:20:55', playResetsPosition: true, seekUpdatesPosition: true,
    advance: 1 });
  use(t, { localAddress: () => '127.0.0.1', now: () => clock, pause: async ms => { clock += ms; } });
  const states = [];
  const controls = {};
  const controller = new AbortController();
  const session = play(item, rendererFor(fake), 40, controller.signal, null, 0, 1,
    state => states.push(state), controls);
  await waitFor(() => states.includes('playing'));
  // The listener stopped on the speaker, so the NAS froze the track at 2:23.
  fake.device.transport = 'STOPPED';
  await waitFor(() => states.includes('paused'));
  assert.equal(await controls.resume(), true);
  await waitFor(() => states.filter(state => state === 'playing').length === 2);
  await waitFor(() => fake.device.seekCount === 1);
  assert.equal(fake.device.seek, '00:02:23');
  // The simulated renderer now advances while playing, so the position must
  // stay at or beyond the restored pause point instead of resetting to 0:00.
  assert.ok(secondsOf(fake.device.relTime) >= secondsOf(fake.device.seek),
    '恢复后应从暂停位置继续前进');
  controller.abort();
  await session;
});

test('继续时仍为 STOPPED，仅同一首的有效末尾进度可确认曲终，暂停时间不算播放', async t => {
  for (const ended of [false, true]) {
    const item = track(t);
    let clock = 0;
    const fake = await fakeDevice(t, { stopAfterPolls: 1e9, ignoreResume: 'same-uri',
      relTime: '00:00:13', trackDuration: '00:01:00' });
    use(t, { localAddress: () => '127.0.0.1', now: () => clock, pause: async ms => { clock += ms; } });
    const controls = {};
    const controller = new AbortController();
    let state;
    const session = play(item, rendererFor(fake), 40, controller.signal, null, 0, 1,
      next => { state = next; }, controls);
    try {
      await waitFor(() => state === 'playing');
      fake.device.finish();
      await waitFor(() => state === 'paused');
      clock += 90000;
      fake.device.relTime = ended ? '00:01:00' : '00:00:00';
      if (ended) {
        assert.equal(await controls.resume(), false);
        await session;
        assert.equal(fake.device.commands.includes('Stop'), false);
      } else {
        await assert.rejects(controls.resume(), { resumeIgnored: true, position: 13 });
        assert.equal(state, 'paused');
      }
    } finally {
      controller.abort();
      await session;
    }
  }
});

test('设备自己恢复或已回到原位置时不补 Seek，也不重复 Play', async t => {
  const item = track(t);
  let clock = 0;
  const fake = await fakeDevice(t, { stopAfterPolls: 1e9, relTime: '00:02:23',
    trackDuration: '00:20:55', advance: 1 });
  use(t, { localAddress: () => '127.0.0.1', now: () => clock, pause: async ms => { clock += ms; } });
  const states = [];
  const controls = {};
  const controller = new AbortController();
  const session = play(item, rendererFor(fake), 40, controller.signal, null, 0, 1,
    state => states.push(state), controls);
  await waitFor(() => states.includes('playing'));
  fake.device.transport = 'STOPPED';
  await waitFor(() => states.includes('paused'));
  // The speaker's own key continues from the frozen position.
  fake.device.transport = 'PLAYING';
  await waitFor(() => states.filter(state => state === 'playing').length === 2);
  assert.equal(fake.device.commands.filter(name => name === 'Play').length, 1);
  assert.equal(fake.device.seekCount, 0);

  // A NAS resume the device honors itself keeps the position and sends no Seek.
  fake.device.transport = 'STOPPED';
  await waitFor(() => states.filter(state => state === 'paused').length === 2);
  assert.equal(await controls.resume(), true);
  await waitFor(() => states.filter(state => state === 'playing').length === 3);
  assert.equal(fake.device.seekCount, 0);
  controller.abort();
  await session;
});

test('显式恢复被设备接受却仍暂停时，确认超时后只报告一次忽略，不重投也不循环', async t => {
  const item = track(t);
  let clock = 0;
  const fake = await fakeDevice(t, { stopAfterPolls: 1e9, ignoreResume: 'same-uri',
    relTime: '00:00:13', trackDuration: '00:30:36' });
  use(t, { localAddress: () => '127.0.0.1', now: () => clock, pause: async ms => { clock += ms; } });
  const states = [];
  const transitions = () => states.filter((state, i) => state !== states[i - 1]);
  const controls = {};
  const controller = new AbortController();
  const session = play(item, rendererFor(fake), 40, controller.signal, null, 0, 1,
    state => states.push(state), controls);
  await waitFor(() => states.includes('playing'));
  assert.equal(await controls.pause(), true);
  fake.device.pause();
  await waitFor(() => states.includes('paused'));

  const started = clock;
  await assert.rejects(controls.resume(), error => {
    assert.equal(error.resumeIgnored, true);
    assert.ok(error.position >= 13, '恢复失败时带上暂停进度');
    return true;
  });
  // At least two confirming polls and a capped wait, but only one Play.
  assert.ok(clock - started >= 3500, '确认等待应有时长上限');
  assert.equal(fake.device.commands.filter(name => name === 'Play').length, 2);
  assert.equal(fake.device.commands.filter(name => name === 'SetAVTransportURI').length, 1);
  assert.equal(fake.device.commands.includes('Stop'), false);
  assert.equal(fake.device.commands.includes('Seek'), false);
  assert.deepEqual(transitions(), ['playing', 'paused']);

  // The module never re-casts or sends another Play on its own.
  const calls = fake.device.commands.length;
  clock += 20000;
  await waitFor(() => fake.device.polls >= 6);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(fake.device.commands.includes('SetAVTransportURI'), true);
  assert.equal(fake.device.commands.filter(name => name === 'Play').length, 2);
  assert.ok(fake.device.commands.length >= calls);
  assert.deepEqual(transitions(), ['playing', 'paused']);
  controller.abort();
  await session;
});

test('恢复确认的最后查询为 TRANSITIONING 或网络错误时不重投，等待设备真正播放', async t => {
  for (const verifyReply of ['transition', 'error']) {
    const item = track(t);
    let clock = 0;
    const fake = await fakeDevice(t, { stopAfterPolls: 1e9, ignoreResume: 'same-uri',
      verifyReply, relTime: '00:00:13', trackDuration: '00:30:36', advance: 1 });
    use(t, { localAddress: () => '127.0.0.1', now: () => clock, pause: async ms => { clock += ms; } });
    const states = [];
    const controls = {};
    const controller = new AbortController();
    const session = play(item, rendererFor(fake), 40, controller.signal, null, 0, 1,
      state => states.push(state), controls);
    await waitFor(() => states.includes('playing'));
    assert.equal(await controls.pause(), true);
    fake.device.pause();
    await waitFor(() => states.includes('paused'));

    // The final verification cannot prove the renderer stayed paused, so the
    // resume must not be turned into a re-cast.
    assert.equal(await controls.resume(), true, verifyReply);
    await waitFor(() => states.filter(state => state === 'playing').length === 2);
    assert.equal(fake.device.commands.filter(name => name === 'Play').length, 2, verifyReply);
    assert.equal(fake.device.commands.filter(name => name === 'SetAVTransportURI').length, 1, verifyReply);
    assert.equal(fake.device.commands.includes('Stop'), false, verifyReply);
    assert.equal(fake.device.commands.includes('Seek'), false, verifyReply);
    controller.abort();
    await session;
  }
});

test('恢复等待期间再次暂停会取消等待，也不会补发 Play 或重投', async t => {
  const item = track(t);
  let clock = 0;
  const fake = await fakeDevice(t, { stopAfterPolls: 1e9, ignoreResume: 'same-uri',
    relTime: '00:02:19', trackDuration: '00:20:55' });
  use(t, { localAddress: () => '127.0.0.1', now: () => clock, pause: async ms => { clock += ms; } });
  const states = [];
  const controls = {};
  const controller = new AbortController();
  const session = play(item, rendererFor(fake), 40, controller.signal, null, 0, 1,
    state => states.push(state), controls);
  await waitFor(() => states.includes('playing'));
  assert.equal(await controls.pause(), true);
  fake.device.pause();
  await waitFor(() => states.includes('paused'));

  const waiting = controls.resume();
  assert.equal(await controls.pause(), true);
  assert.equal(await waiting, false, '新暂停取消旧的恢复等待');
  clock += 10000;
  await waitFor(() => fake.device.polls >= 5);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(fake.device.commands.filter(name => name === 'Play').length, 2);
  assert.equal(fake.device.commands.filter(name => name === 'SetAVTransportURI').length, 1);
  assert.equal(fake.device.commands.includes('Stop'), false);
  assert.equal(states.filter(state => state === 'playing').length, 1);
  controller.abort();
  await session;
});

test('恢复等待期间设备被其他来源接管时结束会话，不向外来内容发送 Stop 或重投', async t => {
  const item = track(t);
  let clock = 0;
  const fake = await fakeDevice(t, { stopAfterPolls: 1e9, ignoreResume: 'same-uri',
    relTime: '00:02:19', trackDuration: '00:20:55' });
  use(t, { localAddress: () => '127.0.0.1', now: () => clock, pause: async ms => { clock += ms; } });
  const states = [];
  const transitions = () => states.filter((state, i) => state !== states[i - 1]);
  const controls = {};
  const controller = new AbortController();
  const session = play(item, rendererFor(fake), 40, controller.signal, null, 0, 1,
    state => states.push(state), controls);
  await waitFor(() => states.includes('playing'));
  assert.equal(await controls.pause(), true);
  fake.device.pause();
  await waitFor(() => states.includes('paused'));

  const waiting = controls.resume();
  // Another app takes the renderer while the NAS resume is unconfirmed.
  fake.device.trackUri = 'http://192.168.1.20/other.mp3';
  await assert.rejects(session, /切换到其他播放内容/);
  assert.equal(await waiting, false);
  assert.equal(fake.device.commands.filter(name => name === 'Play').length, 2);
  assert.equal(fake.device.commands.filter(name => name === 'SetAVTransportURI').length, 1);
  assert.equal(fake.device.commands.includes('Stop'), false);
  assert.deepEqual(transitions(), ['playing', 'paused']);
});

test('显式恢复被设备确认后不重投，随后设备再次暂停也不会自动继续', async t => {
  const item = track(t);
  let clock = 0;
  const fake = await fakeDevice(t, { stopAfterPolls: 1e9, relTime: '00:00:13',
    trackDuration: '00:30:36', advance: 1 });
  use(t, { localAddress: () => '127.0.0.1', now: () => clock, pause: async ms => { clock += ms; } });
  const states = [];
  const controls = {};
  const controller = new AbortController();
  const session = play(item, rendererFor(fake), 40, controller.signal, null, 0, 1,
    state => states.push(state), controls);
  await waitFor(() => states.includes('playing'));
  assert.equal(await controls.pause(), true);
  fake.device.pause();
  await waitFor(() => states.includes('paused'));
  assert.equal(await controls.resume(), true);
  await waitFor(() => states.filter(state => state === 'playing').length === 2);
  assert.equal(fake.device.commands.filter(name => name === 'Play').length, 2);
  assert.equal(fake.device.commands.filter(name => name === 'SetAVTransportURI').length, 1);

  // A confirmed resume followed by another pause must stay paused.
  fake.device.pause();
  await waitFor(() => states.filter(state => state === 'paused').length === 2);
  clock += 20000;
  await waitFor(() => fake.device.polls >= 6);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(fake.device.commands.filter(name => name === 'Play').length, 2);
  assert.equal(fake.device.commands.filter(name => name === 'SetAVTransportURI').length, 1);
  controller.abort();
  await session;
});

test('显式恢复时设备慢启动，进度稍后前进也确认播放且不重投', async t => {
  const item = track(t);
  let clock = 0;
  const fake = await fakeDevice(t, { stopAfterPolls: 1e9, relTime: '00:00:13',
    trackDuration: '00:30:36', advance: 1, advanceAfter: 3 });
  use(t, { localAddress: () => '127.0.0.1', now: () => clock, pause: async ms => { clock += ms; } });
  const states = [];
  const controls = {};
  const controller = new AbortController();
  const session = play(item, rendererFor(fake), 40, controller.signal, null, 0, 1,
    state => states.push(state), controls);
  await waitFor(() => states.includes('playing'));
  assert.equal(await controls.pause(), true);
  fake.device.pause();
  await waitFor(() => states.includes('paused'));

  const started = clock;
  assert.equal(await controls.resume(), true);
  // The device reported PLAYING but held the same position for a few samples.
  // The grace covers that slow start without a re-cast or a second Play.
  assert.ok(clock - started >= 2500, '慢启动应经过多个有效样本再确认');
  assert.ok(clock - started <= 6000, '慢启动应在宽限内确认');
  await waitFor(() => states.filter(state => state === 'playing').length === 2);
  assert.equal(fake.device.commands.filter(name => name === 'Play').length, 2);
  assert.equal(fake.device.commands.filter(name => name === 'SetAVTransportURI').length, 1);
  assert.equal(fake.device.commands.includes('Stop'), false);
  assert.equal(fake.device.commands.includes('Seek'), false);
  controller.abort();
  await session;
});

test('显式恢复时设备只报 PLAYING 但同曲进度不动，宽限后只报告忽略，不重投也不跳歌', async t => {
  const item = track(t);
  let clock = 0;
  const fake = await fakeDevice(t, { stopAfterPolls: 1e9, relTime: '00:02:19',
    trackDuration: '00:20:55' });
  use(t, { localAddress: () => '127.0.0.1', now: () => clock, pause: async ms => { clock += ms; } });
  const states = [];
  const pausedAt = [];
  const transitions = () => states.filter((state, i) => state !== states[i - 1]);
  const controls = {};
  const controller = new AbortController();
  const session = play(item, rendererFor(fake), 40, controller.signal, null, 0, 1,
    (state, seconds) => {
      states.push(state);
      if (state === 'paused' && Number.isFinite(seconds)) pausedAt.push(seconds);
    }, controls);
  await waitFor(() => states.includes('playing'));
  assert.equal(await controls.pause(), true);
  fake.device.pause();
  await waitFor(() => states.includes('paused'));
  await waitFor(() => pausedAt.includes(139));

  const started = clock;
  await assert.rejects(controls.resume(), error => {
    assert.equal(error.resumeIgnored, true);
    assert.ok(error.position >= 139, '忽略继续时带上冻结进度');
    return true;
  });
  // PLAYING alone is not proof: the same position never moved, so the resume
  // is reported as ignored after a grace with several valid samples.
  assert.ok(clock - started >= 4000, '假 PLAYING 应经过宽限与多个有效样本');
  assert.equal(fake.device.commands.filter(name => name === 'Play').length, 2);
  assert.equal(fake.device.commands.filter(name => name === 'SetAVTransportURI').length, 1);
  assert.equal(fake.device.commands.includes('Stop'), false);
  assert.equal(fake.device.commands.includes('Seek'), false);
  assert.deepEqual(transitions(), ['playing', 'paused']);
  assert.equal(states.filter(state => state === 'playing').length, 1);
  controller.abort();
  await session;
});

test('恢复确认以第一份新读数为基线，冻结在暂停点时不把自身位置当作前进', async t => {
  const item = track(t);
  let clock = 0;
  const fake = await fakeDevice(t, { stopAfterPolls: 1e9, relTime: '00:00:16',
    trackDuration: '00:30:36' });
  use(t, { localAddress: () => '127.0.0.1', now: () => clock, pause: async ms => { clock += ms; } });
  const states = [];
  const pausedAt = [];
  const controls = {};
  const controller = new AbortController();
  const session = play(item, rendererFor(fake), 40, controller.signal, null, 0, 1,
    (state, seconds) => {
      states.push(state);
      if (state === 'paused' && Number.isFinite(seconds)) pausedAt.push(seconds);
    }, controls);
  await waitFor(() => states.includes('playing'));
  assert.equal(await controls.pause(), true);
  fake.device.pause();
  await waitFor(() => pausedAt.includes(16));
  // The renderer actually sits at 0:18, while the local sample still says
  // 0:16. That stale estimate must not make the first read look like motion.
  fake.device.relTime = '00:00:18';

  const started = clock;
  await assert.rejects(controls.resume(), error => {
    assert.equal(error.resumeIgnored, true);
    assert.ok(error.position >= 18, '重投应使用校准后的 18 秒，而不是旧估计');
    return true;
  });
  assert.ok(clock - started >= 4000, '需要后续读数确认没有真正前进');
  assert.equal(fake.device.commands.filter(name => name === 'Play').length, 2);
  assert.equal(fake.device.commands.filter(name => name === 'SetAVTransportURI').length, 1);
  assert.equal(fake.device.seekCount, 0);
  assert.equal(fake.device.commands.includes('Stop'), false);
  controller.abort();
  await session;
});

test('恢复确认期间设备丢失进度查询时，有限缺失后按不可验证继续而不盲目重投', async t => {
  const item = track(t);
  let clock = 0;
  const fake = await fakeDevice(t, { stopAfterPolls: 1e9, relTime: '00:00:13',
    trackDuration: '00:30:36', positionLossAfter: 2 });
  use(t, { localAddress: () => '127.0.0.1', now: () => clock, pause: async ms => { clock += ms; } });
  const states = [];
  const controls = {};
  const controller = new AbortController();
  const session = play(item, rendererFor(fake), 40, controller.signal, null, 0, 1,
    state => states.push(state), controls);
  await waitFor(() => states.includes('playing'));
  assert.equal(await controls.pause(), true);
  fake.device.pause();
  await waitFor(() => states.includes('paused'));

  const started = clock;
  assert.equal(await controls.resume(), true, '设备不再提供位置时按不可验证继续');
  assert.ok(clock - started >= 3000, '先要有有效读数再判断缺失');
  assert.ok(clock - started <= 9000, '缺失确认必须有上限');
  assert.equal(fake.device.commands.filter(name => name === 'Play').length, 2);
  assert.equal(fake.device.commands.filter(name => name === 'SetAVTransportURI').length, 1);
  assert.equal(fake.device.seekCount, 0);
  assert.equal(fake.device.commands.includes('Stop'), false);
  controller.abort();
  await session;
});

test('续播时同曲真的抵达末尾而 STOPPED，按自然播完处理而不是重投或保持暂停', async t => {
  const item = track(t);
  let clock = 0;
  const fake = await fakeDevice(t, { stopAfterPolls: 1e9, relTime: '00:30:34',
    trackDuration: '00:30:36', finishAfterResumeReads: 2 });
  use(t, { localAddress: () => '127.0.0.1', now: () => clock, pause: async ms => { clock += ms; } });
  const states = [];
  const controls = {};
  const controller = new AbortController();
  const session = play(item, rendererFor(fake), 40, controller.signal, null, 0, 1,
    state => states.push(state), controls);
  await waitFor(() => states.includes('playing'));
  assert.equal(await controls.pause(), true);
  fake.device.pause();
  await waitFor(() => states.includes('paused'));
  const waiting = controls.resume();
  // The resume reached PLAYING, then the same track finished on its own and
  // the final read landed on the duration.
  await Promise.race([session, new Promise((_, fail) =>
    setTimeout(() => fail(new Error('未按自然播完结束')), 3000))]);
  assert.equal(await waiting, false, '自然播完会结束旧的恢复等待');
  assert.equal(secondsOf(fake.device.relTime), secondsOf(fake.device.trackDuration));
  assert.deepEqual(states.filter((state, i) => state !== states[i - 1]), ['playing', 'paused']);
  assert.equal(fake.device.commands.filter(name => name === 'Play').length, 2);
  assert.equal(fake.device.commands.filter(name => name === 'SetAVTransportURI').length, 1);
  assert.equal(fake.device.seekCount, 0);
  assert.equal(fake.device.commands.includes('Stop'), false);
});

test('空 TrackURI 不当作卡死证据：恢复在有限宽限后按不可验证继续', async t => {
  const item = track(t);
  let clock = 0;
  const fake = await fakeDevice(t, { stopAfterPolls: 1e9, relTime: '00:00:13',
    trackDuration: '00:30:36', trackUri: '' });
  use(t, { localAddress: () => '127.0.0.1', now: () => clock, pause: async ms => { clock += ms; } });
  const states = [];
  const controls = {};
  const controller = new AbortController();
  const session = play(item, rendererFor(fake), 40, controller.signal, null, 0, 1,
    state => states.push(state), controls);
  await waitFor(() => states.includes('playing'));
  assert.equal(await controls.pause(), true);
  fake.device.pause();
  await waitFor(() => states.includes('paused'));

  const started = clock;
  assert.equal(await controls.resume(), true);
  assert.ok(clock - started >= 4000, '不可验证也要经过有界宽限');
  assert.ok(clock - started <= 12000, '不可验证的宽限必须有上限');
  assert.equal(fake.device.commands.filter(name => name === 'Play').length, 2);
  assert.equal(fake.device.commands.filter(name => name === 'SetAVTransportURI').length, 1);
  assert.equal(fake.device.seekCount, 0);
  controller.abort();
  await session;
});

test('全程恒零的进度不当作卡死证据，有限宽限后按不可验证继续', async t => {
  const item = track(t);
  let clock = 0;
  const fake = await fakeDevice(t, { stopAfterPolls: 1e9, relTime: '00:00:00',
    trackDuration: '00:30:36' });
  use(t, { localAddress: () => '127.0.0.1', now: () => clock, pause: async ms => { clock += ms; } });
  const states = [];
  const controls = {};
  const controller = new AbortController();
  const session = play(item, rendererFor(fake), 40, controller.signal, null, 0, 1,
    state => states.push(state), controls);
  await waitFor(() => states.includes('playing'));
  assert.equal(await controls.pause(), true);
  fake.device.pause();
  await waitFor(() => states.includes('paused'));

  const started = clock;
  assert.equal(await controls.resume(), true);
  assert.ok(clock - started >= 4000);
  assert.equal(fake.device.commands.filter(name => name === 'Play').length, 2);
  assert.equal(fake.device.commands.filter(name => name === 'SetAVTransportURI').length, 1);
  controller.abort();
  await session;
});

test('重投后只报 PLAYING 但进度不动时不提前报告播放，最终以可见错误结束', async t => {
  const item = track(t);
  let clock = 0;
  const fake = await fakeDevice(t, { stopAfterPolls: 1e9, relTime: '00:01:23',
    trackDuration: '00:20:55' });
  use(t, { localAddress: () => '127.0.0.1', now: () => clock, pause: async ms => { clock += ms; } });
  const states = [];
  const controller = new AbortController();
  const session = play(item, rendererFor(fake), 40, controller.signal, null, 83, 1,
    state => states.push(state), { recover: true });
  await assert.rejects(session, /未继续播放/);
  assert.equal(states.includes('playing'), false, '确认进度前不能虚报播放');
  assert.equal(fake.device.commands.filter(name => name === 'Play').length, 1);
  assert.equal(fake.device.commands.filter(name => name === 'SetAVTransportURI').length, 1);
  assert.equal(fake.device.commands.includes('Stop'), false);
});

test('重投后同曲实际前进才报告播放，且不重复重投', async t => {
  const item = track(t);
  let clock = 0;
  const fake = await fakeDevice(t, { stopAfterPolls: 1e9, relTime: '00:01:23',
    trackDuration: '00:20:55', advance: 1, advanceFirstPlay: true });
  use(t, { localAddress: () => '127.0.0.1', now: () => clock, pause: async ms => { clock += ms; } });
  const states = [];
  const controller = new AbortController();
  const session = play(item, rendererFor(fake), 40, controller.signal, null, 83, 1,
    state => states.push(state), { recover: true });
  await waitFor(() => states.includes('playing'));
  assert.ok(fake.device.resumeReads >= 2, '先有基线读数，再由后续前进确认');
  assert.equal(fake.device.commands.filter(name => name === 'Play').length, 1);
  assert.equal(fake.device.commands.filter(name => name === 'SetAVTransportURI').length, 1);
  assert.equal(fake.device.seekCount, 1);
  controller.abort();
  await session;
});

test('重投开始时的短暂 STOPPED 不会关闭进度验证', async t => {
  const item = track(t);
  let clock = 0;
  const fake = await fakeDevice(t, { stopAfterPolls: 1e9, relTime: '00:01:23',
    trackDuration: '00:20:55', stopFirstPoll: true, stoppedResumeAfterPolls: 2 });
  use(t, { localAddress: () => '127.0.0.1', now: () => clock, pause: async ms => { clock += ms; } });
  const states = [];
  const controller = new AbortController();
  const session = play(item, rendererFor(fake), 40, controller.signal, null, 83, 1,
    state => states.push(state), { recover: true });
  await assert.rejects(session, /未继续播放/);
  assert.equal(states.includes('playing'), false);
  assert.equal(fake.device.commands.filter(name => name === 'Play').length, 1);
  assert.equal(fake.device.commands.filter(name => name === 'SetAVTransportURI').length, 1);
  assert.equal(fake.device.commands.includes('Stop'), false);
});

test('DLNA 拒绝试听、倍速、无效设备与不可读曲目', async t => {
  const item = track(t);
  const fake = await fakeDevice(t);
  use(t, { localAddress: () => '127.0.0.1', pause: async () => {} });
  const renderer = rendererFor(fake);
  const signal = new AbortController().signal;
  await assert.rejects(play(item, renderer, 30, signal, 5, 0, 1), /试听/);
  await assert.rejects(play(item, renderer, 30, signal, null, 0, 1.5), /倍速/);
  await assert.rejects(play(item, { ...renderer, address: 'nope' }, 30, signal, null, 0, 1), /设备/);
  await assert.rejects(play(item, { ...renderer, address: '127.0.0.2' }, 30, signal, null, 0, 1), /不支持/);
  await assert.rejects(play({ id: 'x', title: 'x', path: '/no/such/file.mp3' },
    renderer, 30, signal, null, 0, 1), /无法读取/);
  assert.deepEqual(fake.device.commands, []);
});
