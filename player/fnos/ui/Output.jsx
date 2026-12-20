import { useEffect, useState } from 'react';
import {
  ArrowClockwise, Bluetooth, Broadcast, CheckCircle, MagnifyingGlass, Play, SpeakerHigh, WarningCircle,
} from '@phosphor-icons/react';

// 打开设置不会搜索；播放时由 NAS 查找已保存的设备，缓存过期会重新发现。
export function DlnaOutput({ status, saving, save, api }) {
  const saved = status.speaker?.type === 'dlna' ? status.speaker : null;
  const [id, choose] = useState(saved?.id || '');
  const [volume, change] = useState(status.volume);
  const [phase, setPhase] = useState('idle');
  const [devices, setDevices] = useState([]);
  const [error, setError] = useState('');
  const selected = devices.find(device => device.id === id) || (saved?.id === id ? saved : null);
  const busy = saving || phase === 'searching';

  async function search() {
    setPhase('searching');
    setError('');
    setDevices([]);
    try {
      const list = await api('dlna/discover', {});
      const found = Array.isArray(list) ? list : [];
      setDevices(found);
      setPhase('done');
      if (id && saved?.id !== id && !found.some(device => device.id === id)) choose('');
    } catch (e) {
      setPhase('error');
      setError(e.message);
    }
  }

  function submit() {
    if (!selected) return;
    save({ type: 'dlna', id: selected.id, volume }, undefined, selected.name);
  }
  const retry = phase === 'error' || (phase === 'done' && !devices.length);
  const label = phase === 'searching' ? '正在搜索…' : retry ? '重试搜索' : phase === 'done' ? '重新搜索' : '搜索设备';

  return <>
    <div className="fn-output-search">
      <div className="spread">
        <strong><Broadcast weight="bold"/>DLNA 设备</strong>
        <button type="button" className="primary" disabled={busy} onClick={search}>
          <MagnifyingGlass/>{label}
        </button>
      </div>
      {phase === 'idle' && <small className="fn-output-tip">
        打开设置不会搜索。播放时 NAS 会自动查找已保存的设备；新设备需与 NAS 同网段并已开启 DLNA。
      </small>}
      {phase === 'searching' && <p className="fn-output-state" role="status">
        正在搜索局域网内的 DLNA 设备…
      </p>}
      {phase === 'error' && <p role="alert">{error}</p>}
      {phase === 'done' && !devices.length && <p className="fn-output-state">
        没有发现 DLNA 设备。请确认设备与 NAS 在同一网段并已开启 DLNA。
      </p>}
      {phase === 'done' && !!devices.length && <div className="fn-output-devices">
        {devices.map(device => <button type="button" key={device.id} aria-pressed={device.id === id}
          className="device" onClick={() => { choose(device.id); setError(''); }}>
          <span><b>{device.name}</b><small>{device.address}</small></span>
          {device.id === id && <CheckCircle weight="fill"/>}
        </button>)}
      </div>}
    </div>
    <label className="spread"><span><SpeakerHigh/>DLNA 音量</span>{volume}%</label>
    <input type="range" aria-label="DLNA 音量" min="1" max="100" value={volume}
      disabled={busy} onChange={e => change(+e.target.value)}/>
    <small className="fn-output-tip">保存后从下次播放生效。已保存的输出无需重新搜索即可调整音量。</small>
    <small className="fn-output-tip">只发送 NAS 曲库原文件，不转码。DLNA 仅原速；进度和定位取决于设备，不支持时会提示失败。</small>
    <small className="fn-output-tip">音量由设备控制，不支持远程音量时请直接调低音箱或电视。首次使用建议先调低设备音量。</small>
    <footer>
      <button type="button" className="primary" disabled={!selected || busy} onClick={submit}>保存输出</button>
    </footer>
  </>;
}

const deviceLabels = {
  audio: '音频设备', unknown: '音频能力待确认', other: '未识别为音频设备',
  paired: '已配对', unavailable: '无法读取设备信息',
};

function NearbyDevices({ devices, speakers, busy, pair }) {
  if (!devices.length) return <small role="status">
    NAS 本次未扫到蓝牙设备。请让音箱靠近 NAS，断开其他连接并进入配对模式后重试。
  </small>;
  const audio = [], others = [];
  for (const device of devices) {
    const kind = speakers.some(s => s.address === device.address) ? 'paired' : device.kind;
    const row = <div className="spread device" key={device.address}>
      <span>{device.name}<small>{device.address.slice(-5)} · {deviceLabels[kind]}</small></span>
      {(kind === 'audio' || kind === 'unknown') &&
        <button type="button" disabled={busy} onClick={() => pair(device)}>
          {kind === 'audio' ? '配对并连接' : '尝试配对'}
        </button>}
    </div>;
    if (kind === 'audio') audio.push(row);
    else others.push(row);
  }
  return <>
    <small role="status">
      发现 {devices.length} 台设备，{audio.length ? `${audio.length} 台可能是音箱或耳机。` : '未识别出新音箱或耳机。'}
    </small>
    {audio}
    {!!others.length && <details open={!audio.length}>
      <summary>其他蓝牙设备（{others.length}）</summary>
      {devices.some(d => d.kind === 'unknown') &&
        <small>确认是自己的音箱后再尝试配对。仅支持 A2DP 的设备可用于播放。</small>}
      {others}
    </details>}
  </>;
}

// 只有切到这个页签才检测，避免影响 DLNA。
export function BluetoothOutput({ status, saving, save, sampleTrack, api }) {
  const [address, choose] = useState(status.speaker?.address || '');
  const [volume, change] = useState(status.volume);
  const [info, setInfo] = useState(null);
  const [nearby, setNearby] = useState(null);
  const [operation, setOperation] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const selected = info?.speakers.find(s => s.address === address);
  const busy = saving || !!operation;

  async function request(label, task) {
    setOperation(label);
    setError('');
    setMessage('');
    try { await task(); }
    catch (e) { setError(e.message); }
    finally { setOperation(''); }
  }
  function inspect() {
    return request('正在检测 NAS 蓝牙…', async () => {
      setNearby(null);
      setInfo(await api('inspect', {}));
    });
  }
  useEffect(() => { void inspect(); }, []);

  function search(classic) {
    return request(classic ? 'NAS 正在搜索经典蓝牙音箱并读取名称，约需 38 至 50 秒…' : 'NAS 正在搜索附近的蓝牙设备，约需 15 秒…', async () => {
      setNearby(null);
      const results = await api('discover', classic ? { classic: true } : {});
      setNearby(results);
      if (classic) setMessage('已完成经典蓝牙搜索（BR/EDR）');
    });
  }
  function connect(device, pair) {
    return request((pair ? '正在配对并连接 ' : '正在连接 ') + device.name + '…', async () => {
      let result;
      try {
        result = await api('connect', { address: device.address, pair });
      } catch (e) {
        // Pairing may have completed even when the playback channel isn't ready.
        const latest = await api('inspect', {}).catch(() => null);
        if (!latest) throw e;
        setInfo(latest);
        const speaker = latest.speakers.find(s => s.address === device.address);
        if (speaker) choose(device.address);
        if (!speaker?.connected) throw e;
        // A late PCM can become ready between the timeout and this fresh probe.
        result = latest;
      }
      setInfo(result);
      choose(device.address);
      setNearby(null);
      setMessage('已连接 ' + device.name + '，保存后将用于后续播放。');
    });
  }
  function preview() {
    return request('正在试听 ' + selected.name + '，音量最高 15%…', async () => {
      await api('sample', { id: sampleTrack.id, address: selected.address, volume });
      setMessage('试听已结束，原播放输出未更改。');
    });
  }
  return <>
    <div className="discover">
      <div className="spread">
        <strong><Bluetooth weight="bold"/>附近的蓝牙设备</strong>
        <button type="button" className="primary" disabled={busy || !info?.canSearch} onClick={() => search(false)}>
          <MagnifyingGlass/>{nearby ? '重新搜索' : '搜索设备'}
        </button>
      </div>
      <button type="button" className="classic-search" disabled={busy || !info?.canSearch}
        onClick={() => search(true)}><SpeakerHigh/>只搜经典蓝牙音箱</button>
      {nearby ? <NearbyDevices devices={nearby} speakers={info.speakers} busy={busy} pair={device => connect(device, true)}/>
        : <small>让音箱靠近 NAS 并进入配对模式。请按名称和地址末尾确认自己的设备。</small>}
    </div>
    {(operation || message) && <p className="connection" role="status">{operation || message}</p>}
    {error && <p role="alert">{error}</p>}
    <div className="spread"><strong>已配对的音箱</strong>
      <button type="button" disabled={busy} onClick={inspect}><ArrowClockwise/>重新检测</button>
    </div>
    {info?.speakers.length ? <div className="spread">
      <select aria-label="蓝牙音箱" value={selected ? address : ''} disabled={busy}
        onChange={e => { choose(e.target.value); setMessage(''); setError(''); }}>
        <option value="">请选择蓝牙音箱</option>
        {info.speakers.map(s => <option key={s.address} value={s.address}>{s.name} · {s.address.slice(-5)} · {s.connected ? '已连接' : '待连接'}</option>)}
      </select>
      {selected && !selected.connected && <button type="button" className="connect" disabled={busy} onClick={() => connect(selected, false)}>连接</button>}
    </div> : info && !info.pendingSpeakers?.length && <small>未检测到已配对的音箱</small>}
    {info?.pendingSpeakers?.map(device => <div className="spread device" key={device.address}>
      <span>{device.name}<small>{device.address.slice(-5)} · 已配对，待验证音频服务</small></span>
      <button type="button" className="connect" disabled={busy}
        onClick={() => connect(device, false)}>验证并连接</button>
    </div>)}
    {info?.decoder && <small>ALSA 静默检测通过 · {info.decoder === 'bundled' ? '听屿内置' : '系统'} FFmpeg</small>}
    {info?.audioSource === true && <small>NAS 已注册 A2DP 音频发送服务</small>}
    {info?.audioSource === false && <p role="alert">当前蓝牙适配器未报告音频发送服务，请检查 BlueALSA 的 a2dp-source。</p>}
    {!!info?.issues.length && <div className="issues">
      {info.issues.map(issue => <div key={issue}><WarningCircle/>{issue}</div>)}
    </div>}
    <label className="spread"><span><SpeakerHigh/>播放音量</span>{volume}%</label>
    <input type="range" aria-label="播放音量" min="1" max="100" value={volume} onChange={e => change(+e.target.value)}/>
    {selected?.connected && sampleTrack && !status.playback?.ids?.length &&
      <button type="button" className="connect" disabled={busy || !!info.issues.length}
        onClick={preview}><Play/>仅试听 5 秒，不保存</button>}
    <small>保存后从下次播放生效。{sampleTrack ? <>试听《{sampleTrack.title}》会替换当前播放，持续 5 秒，音量最高为 15%。</> : "请先添加 NAS 曲目再试听。"}</small>
    <footer>
      <button type="button" disabled={!sampleTrack || !selected || busy || !!info.issues.length}
        onClick={() => save({ address, volume }, sampleTrack.id, selected?.name)}><Play/>保存并试听</button>
      <button type="button" className="primary" disabled={!selected || busy}
        onClick={() => save({ address, volume }, undefined, selected?.name)}>保存设置</button>
    </footer>
  </>;
}

export function OutputPanel({ status, saving, save, sampleTrack, api }) {
  const savedType = status.speaker && status.speaker.type !== 'dlna' ? 'bluetooth' : 'dlna';
  const [mode, setMode] = useState(savedType === 'bluetooth' ? 'bluetooth' : 'dlna');
  const [visited, setVisited] = useState({ dlna: mode === 'dlna', bluetooth: mode === 'bluetooth' });
  const { speaker, volume } = status;

  function pick(next) {
    setMode(next);
    setVisited(seen => seen[next] ? seen : { ...seen, [next]: true });
  }

  return <>
    <div className="fn-output-summary">
      <span>
        <small>{speaker ? '当前已保存输出' : '当前输出'}</small>
        <b>{speaker ? `${speaker.type === 'dlna' ? 'DLNA' : '蓝牙'} · ${speaker.name}` : '尚未选择播放输出'}</b>
      </span>
      {speaker && <span className="fn-output-volume">{volume}%</span>}
    </div>
    <div className="fn-output-tabs" role="group" aria-label="输出类型">
      <button type="button" aria-pressed={mode === 'dlna'} onClick={() => pick('dlna')}>
        <Broadcast/>DLNA 音箱或电视
      </button>
      <button type="button" aria-pressed={mode === 'bluetooth'} onClick={() => pick('bluetooth')}>
        <Bluetooth/>蓝牙音箱
      </button>
    </div>
    {visited.dlna && <div hidden={mode !== 'dlna'}>
      <DlnaOutput status={status} saving={saving} save={save} api={api}/>
    </div>}
    {visited.bluetooth && <div hidden={mode !== 'bluetooth'}>
      <BluetoothOutput status={status} saving={saving} save={save} sampleTrack={sampleTrack} api={api}/>
    </div>}
  </>;
}
