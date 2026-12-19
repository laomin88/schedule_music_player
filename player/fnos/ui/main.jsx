import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Alarm, ArrowClockwise, Bluetooth, CaretRight, Clock, ClockCounterClockwise, MusicNotes,
  PencilSimple, Play, Plus, SpeakerHigh, Stop, Trash, Waveform, X, WarningCircle, MagnifyingGlass,
} from '@phosphor-icons/react';
import { REPEAT_OPTIONS, WEEKDAY_LABELS, pad2, repeatLabel } from '../../src/schedule';
import disc from '../../public/assets/player/disc.png?url';
import './style.css';

async function api(route, data) {
  const response = await fetch('/app/tingyu/' + route, data === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Tingyu': '1' },
    body: JSON.stringify(data),
  });
  const value = await response.json().catch(() => null);
  if (!response.ok || !value) throw new Error(value?.error || '请检查听屿服务，或重新登录飞牛。');
  return value;
}

function clock(ms, zone, full = false) {
  return new Date(ms).toLocaleString('zh-CN', { timeZone: zone, hour12: false,
    ...(full ? { month: 'numeric', day: 'numeric' } : {}), hour: '2-digit', minute: '2-digit' });
}

function Modal({ title, close, children, error }) {
  const ref = useRef(null);
  useEffect(() => { ref.current.showModal(); }, []);
  return <dialog ref={ref} onCancel={close}>
    <header><h2>{title}</h2><button aria-label="关闭" type="button" onClick={close}><X/></button></header>
    {children}
    {error && <p role="alert">{error}</p>}
  </dialog>;
}

function Output({ status, saving, save, sample }) {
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

  function search() {
    return request('NAS 正在搜索附近的音箱，约需 10 秒…', async () => {
      setNearby(null);
      setNearby(await api('discover', {}));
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
        if (latest) {
          setInfo(latest);
          if (latest.speakers.some(s => s.address === device.address)) choose(device.address);
        }
        throw e;
      }
      setInfo(result);
      choose(device.address);
      setNearby(null);
      setMessage('已连接 ' + device.name + '，保存后将用于后续播放。');
    });
  }
  const candidates = nearby?.filter(d => !info.speakers.some(s => s.address === d.address));
  return <>
    <div className="discover">
      <div className="spread">
        <strong><Bluetooth weight="bold"/>附近的音箱</strong>
        <button className="primary" disabled={busy || !info?.canSearch} onClick={search}>
          <MagnifyingGlass/>{nearby ? '重新搜索' : '搜索设备'}
        </button>
      </div>
      <small>让音箱靠近 NAS 并进入配对模式。请按名称和地址末尾确认自己的设备。</small>
      {candidates && !candidates.length && <small>没有发现新音箱，请检查音箱是否已连接到其他设备。</small>}
      {candidates?.map(device => <div className="spread device" key={device.address}>
        <span>{device.name}<small>{device.address.slice(-5)}</small></span>
        <button disabled={busy} onClick={() => connect(device, true)}>配对并连接</button>
      </div>)}
    </div>
    {(operation || message) && <p className="connection" role="status">{operation || message}</p>}
    {error && <p role="alert">{error}</p>}
    <div className="spread"><strong>已配对的音箱</strong>
      <button disabled={busy} onClick={inspect}><ArrowClockwise/>重新检测</button>
    </div>
    {info?.speakers.length ? <div className="spread">
      <select aria-label="蓝牙音箱" value={selected ? address : ''} disabled={busy}
        onChange={e => { choose(e.target.value); setMessage(''); setError(''); }}>
        <option value="">请选择蓝牙音箱</option>
        {info.speakers.map(s => <option key={s.address} value={s.address}>{s.name} · {s.address.slice(-5)} · {s.connected ? '已连接' : '待连接'}</option>)}
      </select>
      {selected && !selected.connected && <button className="connect" disabled={busy} onClick={() => connect(selected, false)}>连接</button>}
    </div> : info && <small>暂无已配对的音箱</small>}
    {!!info?.issues.length && <div className="issues">
      {info.issues.map(issue => <div key={issue}><WarningCircle/>{issue}</div>)}
    </div>}
    <label className="spread"><span><SpeakerHigh/>播放音量</span>{volume}%</label>
    <input type="range" aria-label="播放音量" min="1" max="100" value={volume} onChange={e => change(+e.target.value)}/>
    <small>保存后从下次播放生效。试听会替换当前播放，持续 5 秒，音量最高为 15%。</small>
    <footer>
      <button disabled={!selected || busy || !!info.issues.length} onClick={() => sample(address, volume)}><Play/>保存并试听</button>
      <button className="primary" disabled={!selected || busy} onClick={() => save(address, volume)}>保存设置</button>
    </footer>
  </>;
}

function Search({ query, set }) {
  return <div className="search"><MagnifyingGlass/><input type="search" placeholder="搜索曲名或文件夹" value={query} onChange={e => set(e.target.value)}/></div>;
}
const match = (track, q) => (track.title + ' ' + track.folder).toLowerCase().includes(q.trim().toLowerCase());

function Editor({ item, status, tracks, save, busy }) {
  const future = status.now + 600000;
  const date = new Date(future).toLocaleDateString('sv-SE', { timeZone: status.zone });
  const [time, setTime] = useState(item ? pad2(item.hour) + ':' + pad2(item.minute) : clock(future, status.zone));
  const [draft, update] = useState({ action: 'play', date, repeat: 'daily', weekdays: [1,2,3,4,5], ids: [],
    durationMinutes: '', ...(item && { id: item.id, action: item.action === 'pause' ? 'stop' : 'play',
      date: item.date || date, repeat: item.repeat, weekdays: item.weekdays || [1,2,3,4,5],
      ids: item.ids, durationMinutes: item.durationMinutes ?? '' }) });
  const [query, set] = useState('');
  const patch = value => update(prev => ({ ...prev, ...value }));
  const toggle = (key, id) => patch({ [key]: draft[key].includes(id) ? draft[key].filter(i => i !== id) : [...draft[key], id] });
  const visible = tracks.filter(t => match(t, query)).slice(0, 200);
  const missing = draft.ids.filter(id => !tracks.some(t => t.id === id));
  return <form onSubmit={e => {
    e.preventDefault();
    const [hour, minute] = time.split(':').map(Number);
    save({ ...draft, op: 'save', hour, minute, durationMinutes: draft.durationMinutes === '' ? null : Number(draft.durationMinutes) });
  }}>
    <div className="pair">
      <label>NAS 时间<input type="time" required value={time} onChange={e => setTime(e.target.value)}/></label>
      <label>重复<select value={draft.repeat} onChange={e => patch({repeat:e.target.value})}>
        {REPEAT_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select></label>
    </div>
    {draft.repeat === 'once' && <label>执行日期<input type="date" min={status.date} required value={draft.date} onChange={e => patch({date:e.target.value})}/></label>}
    {draft.repeat === 'custom' && <div className="week">{[1,2,3,4,5,6,0].map(i => <button type="button" key={i} aria-pressed={draft.weekdays.includes(i)} onClick={() => toggle('weekdays', i)}>{WEEKDAY_LABELS[i].slice(1)}</button>)}</div>}
    <div className="pair">
      <label>操作<select value={draft.action} onChange={e => patch({action:e.target.value})}>
        <option value="play">播放音乐</option><option value="stop">停止播放</option>
      </select></label>
      {draft.action === 'play' && <label>循环时长（分钟）<input type="number" min="1" max="1440" placeholder="留空只播一遍" value={draft.durationMinutes} onChange={e => patch({durationMinutes:e.target.value})}/></label>}
    </div>
    {draft.action === 'play' && <>
      <div className="spread"><b>按勾选顺序播放 · {draft.ids.length} 首</b>
        <button type="button" onClick={() => patch({ids:draft.ids.length ? [] : visible.map(t => t.id)})}>{draft.ids.length ? '清空' : '全选当前列表'}</button>
      </div>
      <Search query={query} set={set}/>
      {missing.length > 0 && <button type="button" onClick={() => patch({ ids:draft.ids.filter(id => !missing.includes(id)) })}>移除 {missing.length} 首失效曲目</button>}
      <div className="options">{visible.map(t => <label key={t.id}>
        <input type="checkbox" checked={draft.ids.includes(t.id)} onChange={() => toggle('ids', t.id)}/>
        <span>{t.title}<small>{t.folder}</small></span><b>{draft.ids.includes(t.id) && draft.ids.indexOf(t.id)+1}</b>
      </label>)}
      {visible.length === 200 && <small>显示前 200 首，可搜索其他曲目。</small>}
      {!visible.length && <small>没有匹配的曲目</small>}</div>
      {!status.speaker && <small>还没有选择音箱。请在计划开始前设置蓝牙输出。</small>}
    </>}
    <footer><button className="primary" disabled={busy}>保存并启用</button></footer>
  </form>;
}

const tabs = ['播放计划','NAS 曲库','执行记录'];
function App() {
  const [status, setStatus] = useState(null);
  const [library, setLibrary] = useState({ tracks: [], warnings: [] });
  const [tab, select] = useState(0);
  const [modal, show] = useState(null);
  const [error, fail] = useState('');
  const [offline, setOffline] = useState('');
  const [query, set] = useState('');
  const [busy, lock] = useState(false);
  const { tracks, warnings } = library;
  const [page, setPage] = useState(1);
  function open(type, item) { show(type ? { type, item } : null); fail(''); }
  function accept(s) { setStatus(prev => !prev || s.now >= prev.now ? s : prev); }
  useEffect(() => {
    async function poll() {
      try { accept(await api('status')); setOffline(''); } catch (e) { setOffline(e.message); }
    }
    poll();
    api('library').then(setLibrary).catch(e => fail(e.message));
    const timer = setInterval(poll, 3000);
    return () => clearInterval(timer);
  }, []);
  async function work(task) {
    lock(true); fail('');
    try { await task(); } catch(e) { fail(e.message); }
    finally { lock(false); }
  }
  const output = () => open('蓝牙输出');
  const saveOutput = (address, volume, sample) => work(async () => {
    accept(await api('output', { address, volume }));
    if (sample) accept(await api('sample', {}));
    open(null);
  });
  const act = (route, body = {}) => work(async () => { accept(await api(route, body)); open(null); });
  if (!status) return <main>{offline || '正在连接听屿…'}</main>;
  const { speaker, volume, schedules, playback, events, zone } = status;
  const current = playback.state === 'playing' || playback.state === 'connecting';
  const filtered = tracks.filter(t => match(t, query));
  const title = id => tracks.find(t => t.id === id)?.title || '曲目已失效';
  const next = schedules.filter(s => s.next).sort((a,b) => a.next-b.next)[0];
  return <main>
    <header>
      <h1><Waveform weight="bold"/>听屿</h1>
      <small title={zone}><Clock/>NAS 时间　{clock(status.now, zone, true)}</small>
    </header>
    {(offline || (!modal && error)) && <p role="alert">{offline || error}</p>}
    <div className="layout">
      <aside>
        <img src={disc} alt="" className={playback.state === 'playing' ? 'spinning' : ''}/>
        <div className="now">
          <small>{current ? (playback.state === 'playing' ? '正在播放' : '正在连接音箱') : '蓝牙播放'}</small>
          <h2>{current ? playback.title : playback.state === 'error' ? '播放未成功' : next ? '等待播放计划' : '等待播放'}</h2>
          <small>{current ? playback.speaker : playback.message || (next ? '下次执行　' + clock(next.next, zone, true) : '关掉页面，计划仍会运行')}</small>
        </div>
        <button className="output" onClick={output}><Bluetooth weight="bold"/><b>{speaker?.name || '设置蓝牙音箱'}</b>{speaker && volume + '%'}<CaretRight/></button>
        {current && <button className="primary" onClick={() => act('stop')}><Stop weight="fill"/>停止播放</button>}
      </aside>
      <section>
        <nav>{tabs.map((t,i) => <button key={t} aria-pressed={tab === i} onClick={() => select(i)}>{t}</button>)}</nav>
        {tab === 0 && <>
          <div className="spread"><small>{schedules.filter(s => s.enabled).length} 个计划已启用</small>
            <button className="primary" onClick={() => open('新建计划')}><Plus weight="bold"/>新建计划</button>
          </div>
          {!schedules.length && <div className="empty"><Alarm/><h3>还没有播放计划</h3><small>选择曲目和时间，让 NAS 按时播放。</small></div>}
          {schedules.map(s => <article key={s.id}>
            <div className="spread">
              <div className="time">{pad2(s.hour)}:{pad2(s.minute)} <small>{s.date || repeatLabel(s)}</small></div>
              <button className="switch" role="switch" aria-label="启用计划" aria-checked={s.enabled} disabled={busy} onClick={() => act('plan',{op:'toggle',id:s.id})}/>
            </div>
            <div className="spread">
              <div className="details">{s.action === 'pause' ? '停止播放' : title(s.ids[0]) + (s.ids.length > 1 ? ' 等 ' + s.ids.length + ' 首' : '')}
                <small>{s.missing ? '曲目失效，请重新选择' : !s.enabled ? '未启用' : (s.durationMinutes ? '循环 ' + s.durationMinutes + ' 分钟 · ' : '') + '下次 ' + clock(s.next, zone, true)}</small>
              </div>
              <button aria-label="编辑计划" onClick={() => open('编辑计划',s)}><PencilSimple/></button>
              <button aria-label="删除计划" onClick={() => open('删除计划',s)}><Trash/></button>
            </div>
          </article>)}
        </>}
        {tab === 1 && <>
          <div className="spread"><small>共 {tracks.length} 首</small><button disabled={busy} onClick={() => work(async () => setLibrary(await api('refresh', {})))}><ArrowClockwise/>刷新曲库</button></div>
          <small>把音乐放进「应用共享 → tingyu → Music」，或在听屿设置中授权音乐目录后重启应用。</small>
          {warnings.map((w, i) => <p role="alert" key={i}>{w}</p>)}
          <Search query={query} set={q => { set(q); setPage(1); }}/>
          {filtered.slice(0, page * 100).map(t => <article className="spread" key={t.id}><MusicNotes/>
            <div className="details">{t.title}<small>{t.folder}</small></div>
            <button aria-label={'播放 ' + t.title} onClick={() => speaker ? act('play', {id:t.id}) : output()}><Play weight="fill"/></button>
          </article>)}
          {!filtered.length && <div className="empty">没有匹配的曲目</div>}
          {filtered.length > page * 100 && <button onClick={() => setPage(page + 1)}>显示更多</button>}
        </>}
        {tab === 2 && <>
          {!events.length && <div className="empty"><ClockCounterClockwise/><h3>暂无执行记录</h3><small>这里会保留最近 20 条播放和异常记录。</small></div>}
          {events.map((event,i) => <article key={i}><small>{clock(event.time,zone,true)}</small>{event.message}</article>)}
        </>}
      </section>
    </div>
    {modal && <Modal title={modal.type} close={() => open(null)} error={error}>
      {modal.type === '蓝牙输出' ? <Output status={status} saving={busy} save={saveOutput} sample={(a,v) => saveOutput(a,v,true)}/>
        : modal.type === '删除计划' ? <><p>删除 {pad2(modal.item.hour)}:{pad2(modal.item.minute)} 的计划？音乐文件会保留。</p>
          <footer><button onClick={() => open(null)}>取消</button><button className="primary" disabled={busy} onClick={() => act('plan',{ op:'delete', id:modal.item.id })}>确认删除</button></footer></>
        : <Editor item={modal.item} status={status} tracks={tracks} busy={busy} save={body => act('plan',body)}/>}
    </Modal>}
  </main>;
}
createRoot(document.getElementById('root')).render(<App/>);
