import { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Alarm, Playlist, CaretRight, Clock, ClockCounterClockwise,
  PencilSimple, Play, Plus, SpeakerHigh, Trash, Waveform, X,
} from '@phosphor-icons/react';
import { REPEAT_OPTIONS, WEEKDAY_LABELS, pad2, repeatLabel } from '../../src/schedule';
import { MAX_PLAYLIST_ITEMS, MAX_PLAYLIST_NAME, validatePlaylistName } from '../../src/playlists';
import { KeyboardInput } from '../../src/native/runtime';
import Prototype from '../../src/Prototype';
import '../../src/prototype.css';
import '../../src/native/native.css';
import { Switch, Collection, RemoteControls } from "./Player";
import { switchTarget } from './session.mjs';
import { nasPlaylists, sampleTrackFor } from './board.mjs';
import { OutputPanel } from './Output';
import { Library, TrackPicker, useFolderPicker } from './Library';
import { isCallback, finishFolderAccess } from './folderAccess';
import './style.css';

const disc = '/app/tingyu/assets/disc.png';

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

const actions = {play:'指定曲目或歌单', 'play-current':'播放当前队列', pause:'暂停播放', stop:'停止播放', prev:'上一首', next:'下一首'};
const planAction = item => item.action === 'pause' ? (item.pauseOnly ? 'pause' : 'stop')
  : item.action === 'play-playlist' ? 'play' : item.action;

function PlaylistEditor({ item, selection, library, save, busy }) {
  const [name, setName] = useState(item?.name ?? selection?.name ?? '');
  const [ids, setIds] = useState(item?.ids ?? selection?.ids ?? []);
  const [sources, setSources] = useState(() => item?.sources ?? (selection?.folder
    ? [{ folder:selection.folder, query:selection.query.trim() }] : []));
  const error = validatePlaylistName(name, library.playlists, item?.id);
  return <form className="fn-playlist-editor" onSubmit={e => {
    e.preventDefault();
    if (!error && !busy) save({ op:'save', id:item?.id, revision:item?.revision, name, ids,
      sources:sources.filter(s => !s.disabled) });
  }}>
    <label>歌单名称
      <KeyboardInput required maxLength={MAX_PLAYLIST_NAME} placeholder="输入歌单名称"
        value={name} onChange={e => setName(e.target.value)}/>
    </label>
    {name && error && <p role="alert">{error}</p>}
    <TrackPicker library={library} ids={ids} initial={selection} sources={sources} setSources={setSources} onChange={(next, suggestedName) => {
      setIds(next);
      if (suggestedName && !name.trim()) setName(suggestedName);
    }}/>
    <small>按勾选顺序保存，NAS 管理员共享。</small>
    <footer><button className="primary" disabled={busy || !!error}>保存歌单</button></footer>
  </form>;
}

function Editor({ item, selection, status, library, playlists, save, busy }) {
  const future = status.now + 600000;
  const date = new Date(future).toLocaleDateString('sv-SE', { timeZone: status.zone });
  const [time, setTime] = useState(item ? pad2(item.hour) + ':' + pad2(item.minute) : clock(future, status.zone));
  const [draft, update] = useState({ action: 'play', date, repeat: 'daily', weekdays: [1,2,3,4,5], ids: [],
    durationMinutes: '', ...selection, ...(item && { id: item.id, action: planAction(item), playlistName: item.playlistName,
      date: item.date || date, repeat: item.repeat, weekdays: item.weekdays || [1,2,3,4,5],
      ids: item.ids, durationMinutes: item.durationMinutes ?? '' }) });
  const patch = value => update(prev => ({ ...prev, ...value }));
  const toggleDay = day => patch({ weekdays: draft.weekdays.includes(day) ? draft.weekdays.filter(i => i !== day) : [...draft.weekdays, day] });
  return <form onSubmit={e => {
    e.preventDefault();
    const [hour, minute] = time.split(':').map(Number);
    save({ ...draft, op: 'save', hour, minute, durationMinutes: !['play','play-current'].includes(draft.action) || draft.durationMinutes === '' ? null : Number(draft.durationMinutes) });
  }}>
    <div className="pair">
      <label>NAS 时间<input type="time" required value={time} onChange={e => setTime(e.target.value)}/></label>
      <label>重复<select value={draft.repeat} onChange={e => patch({repeat:e.target.value})}>
        {REPEAT_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select></label>
    </div>
    {draft.repeat === 'once' && <label>执行日期<input type="date" min={status.date} required value={draft.date} onChange={e => patch({date:e.target.value})}/></label>}
    {draft.repeat === 'custom' && <div className="week">{[1,2,3,4,5,6,0].map(i => <button type="button" key={i} aria-pressed={draft.weekdays.includes(i)} onClick={() => toggleDay(i)}>{WEEKDAY_LABELS[i].slice(1)}</button>)}</div>}
    <div className="pair">
      <label>操作<select value={draft.action} onChange={e => patch({action:e.target.value})}>
        {Object.entries(actions).map(([key,label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      {['play', 'play-current'].includes(draft.action) && <label>播放时长（分钟）<input type="number" min="1" max="1440" placeholder={draft.action === 'play' ? '留空只播一遍' : '留空不限制'} value={draft.durationMinutes} onChange={e => patch({durationMinutes:e.target.value})}/></label>}
    </div>
    {draft.action === 'play' && <>
      {playlists.length > 0 && <label>从歌单选取
        <select value="" onChange={e => {
          const list = playlists.find(p => p.key === e.target.value);
          if (list) patch({ids:list.ids, playlistName:list.name});
        }}>
          <option value="">选择歌单</option>
          {playlists.map(p => <option key={p.key} disabled={!!p.reason} value={p.key}>{p.name} · {p.source} · {p.reason || p.ids.length+' 首'}</option>)}
        </select>
        <small>保存时复制曲目顺序。歌单中的所有曲目都需来自 NAS 曲库。</small>
      </label>}
      {draft.playlistName && <small>已选来源 · {draft.playlistName}</small>}
      <TrackPicker library={library} ids={draft.ids} onChange={ids => patch({playlistName:undefined, ids})}/>
      {!status.speaker && <small>还没有选择播放输出。请在计划开始前设置 DLNA 或蓝牙输出。</small>}
    </>}
    <footer><button className="primary" disabled={busy}>保存并启用</button></footer>
  </form>;
}

const tabs = ['播放计划','NAS 曲库','歌单','记录'];
function App() {
  const [status, setStatus] = useState(null);
  const [library, setLibrary] = useState(null);
  const [background, setBackground] = useState(false);
  const [tab, select] = useState(0);
  const [modal, show] = useState(null);
  const [error, fail] = useState('');
  const [offline, setOffline] = useState('');
  const [query, set] = useState('');
  const [busy, lock] = useState(false);
  const [notice, announce] = useState('');

  const [folder, setFolder] = useState('');
  function changeFolder(value) { setFolder(value); set(''); }
  function open(type, item, selection) {
    show(type ? { type, item, selection } : null);
    fail('');
    announce('');
  }
  function accept(s) { setStatus(prev => !prev || s.now >= prev.now ? s : prev); }
  function acceptLibrary(next) {
    setLibrary(prev => !prev || next.version >= prev.version ? next : prev);
  }
  const statusRef = useRef(null);
  const [pulse, setPulse] = useState(0);
  useEffect(() => { statusRef.current = status; }, [status]);
  useEffect(() => {
    const wake = () => { if (document.visibilityState === 'visible') setPulse(n => n + 1); };
    document.addEventListener('visibilitychange', wake);
    return () => document.removeEventListener('visibilitychange', wake);
  }, []);
  useEffect(() => {
    let live = true;
    let timer = null;
    let latest = null;
    // NAS casting is watched closely, including a pause made on the speaker, so
    // the hardware key shows up within about a second. One timer at a time:
    // cleanup cancels the pending poll and stale responses are ignored.
    const delay = () => {
      const playback = latest?.playback ?? statusRef.current?.playback;
      return background && playback?.outputType === 'dlna' &&
        ['connecting', 'playing', 'paused'].includes(playback.state) ? 1000 : 3000;
    };
    async function poll() {
      try {
        const next = await api('status');
        if (!live) return;
        latest = next;
        accept(next);
        setOffline('');
      } catch (e) {
        if (!live) return;
        setOffline(e.message);
      }
      if (live) timer = setTimeout(poll, delay());
    }
    poll();
    return () => { live = false; clearTimeout(timer); };
  }, [background, pulse]);
  useEffect(() => {
    if (!status || (library && status.libraryVersion <= library.version)) return;
    api('library').then(acceptLibrary).catch(e => fail(e.message));
  }, [status, library?.version]);
  async function work(task) {
    lock(true); fail('');
    try { await task(); } catch(e) { fail(e.message); }
    finally { lock(false); }
  }
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => announce(''), 6000);
    return () => clearTimeout(timer);
  }, [notice]);
  const output = () => open('播放输出');
  const saveOutput = (body, sampleId, name) => work(async () => {
    accept(await api('output', body));
    if (sampleId) accept(await api('sample', { id: sampleId }));
    open(null);
    announce(sampleId
      ? `已保存并试听：${name || '所选音箱'}。`
      : `已保存播放输出：${name || (body.type === 'dlna' ? 'DLNA 设备' : '蓝牙音箱')}。下次播放生效。`);
  });
  const act = (route, body = {}) => work(async () => { accept(await api(route, body)); open(null); });
  const savePlaylist = body => work(async () => {
    acceptLibrary(await api('playlist', body));
    open(null);
    select(2);
  });
  async function refresh() {
    const next = await api('refresh', {});
    acceptLibrary(next);
    return next;
  }
  const picker = useFolderPicker(refresh, changeFolder);
  const reload = () => work(refresh);
  const available = useMemo(() => new Map(library?.tracks.map(t => [t.id,t])), [library]);
  if (!status || !library) return <div className="fn-loading">{offline || error || '正在连接听屿…'}
    {(offline || error) && <button onClick={() => location.reload()}>重新连接</button>}</div>;
  const { tracks } = library;

  const control = (action,value) => act('control',{action,value});
  const play = body => status.speaker ? act('play',body) : output();
  const { speaker, volume, schedules, playback, events, zone } = status;
  const selectedDlna = speaker?.type === 'dlna';
  const playbackDlna = playback.outputType === 'dlna' || (playback.outputType == null && selectedDlna);
  const outputName = speaker?.name || '';
  const current = playback.state === 'playing' || playback.state === 'connecting';
  const paused = playback.state === 'paused';
  const title = id => available.get(id)?.title || '曲目已失效';
  const next = schedules.filter(s => s.next).sort((a,b) => a.next-b.next)[0];
  const render = player => {
    // Only the visible interface changes. Neither player is paused, resumed or
    // modified, so a local track and the NAS queue can keep playing at once.
    const toggle = remote => switchTarget(remote, { background, setBackground, close: () => open(null) });
    const header = <Switch background={background} toggle={toggle} playing={player.playing} remote={current}/>;
    if (!background) return <>
      {header}
      <Collection player={player} busy={busy} refresh={reload} error={offline || error}/>
    </>;
    // The NAS board uses only NAS playlists and NAS catalog tracks. Local
    // playlists, the local queue and the local player never reach this panel.
    const playlists = nasPlaylists(library, available);
    // Sampling uses the NAS queue's current track or the first NAS catalog
    // track; it must never reach into the local player.
    const sampleTrack = sampleTrackFor(available, playback, tracks);
    return <>
    {header}
    <div className="nas-board"><main>
    <header>
      <h1><Waveform weight="bold"/>听屿</h1>
      <small title={zone}><Clock/>NAS 时间　{clock(status.now, zone, true)}</small>
    </header>
    {(offline || (!modal && error)) && <p role="alert">{offline || error}</p>}
    <div className="layout">
      <aside>
        <img src={disc} alt="" className={playback.state === 'playing' ? 'spinning' : ''}/>
        <div className="now">
          <small>{paused ? (playback.resuming ? '正在恢复播放…' : '已暂停') : current
            ? (playback.state === 'playing' ? '正在播放' + (playbackDlna ? ' · DLNA' : '') : '正在连接' + (playbackDlna ? ' DLNA 设备' : '蓝牙音箱'))
            : speaker ? (selectedDlna ? 'DLNA 播放' : '蓝牙播放') : '选择播放输出'}</small>
          <h2>{current || paused ? playback.title : playback.state === 'error' ? '播放未成功' : next ? '等待播放计划' : '等待播放'}</h2>
          <small>{current || paused ? playback.speaker : playback.message || (speaker
            ? `已选输出：${outputName}${next ? ' · 下次执行 ' + clock(next.next, zone, true) : ' · 关掉页面，计划仍会运行'}`
            : next ? '下次执行　' + clock(next.next, zone, true) : '关掉页面，计划仍会运行')}</small>
        </div>
        <button className="output" onClick={output}
          aria-label={speaker ? `播放输出设置，当前 ${outputName}` : '设置播放输出，支持 DLNA 和蓝牙'}>
          <SpeakerHigh weight="bold"/>
          <span className="output-text">
            <small>播放输出{speaker ? ' · ' + (selectedDlna ? 'DLNA' : '蓝牙') : ''}</small>
            <b>{speaker ? outputName : '选择音箱或电视'}</b>
          </span>
          {speaker && <span className="output-volume">{volume}%</span>}
          <CaretRight/>
        </button>
        {notice && <p className="fn-output-notice" role="status">{notice}</p>}
        <RemoteControls status={status} busy={busy} control={control} title={title} stop={() => act('stop')} clock={clock}/>
      </aside>
      <section>
        <nav>{tabs.map((t,i) => <button key={t} aria-pressed={tab === i} onClick={() => select(i)}>{t}</button>)}</nav>
        {tab === 0 && <>
          <div className="spread"><small>{schedules.filter(s => s.enabled).length} 个计划已启用 · 关掉页面仍会执行</small>
            <button className="primary" onClick={() => open('新建计划')}><Plus weight="bold"/>新建计划</button>
          </div>
          {!schedules.length && <div className="empty"><Alarm/><h3>还没有播放计划</h3><small>选择曲目和时间，让 NAS 按时播放。</small></div>}
          {schedules.map(s => <article key={s.id}>
            <div className="spread">
              <div className="time">{pad2(s.hour)}:{pad2(s.minute)} <small>{s.date || repeatLabel(s)}</small></div>
              <button className="switch" role="switch" aria-label="启用计划" aria-checked={s.enabled} disabled={busy} onClick={() => act('plan',{op:'toggle',id:s.id})}/>
            </div>
            <div className="spread">
              <div className="details">{planAction(s) !== 'play' ? actions[planAction(s)] : s.playlistName || title(s.ids[0]) + (s.ids.length > 1 ? ' 等 ' + s.ids.length + ' 首' : '')}
                <small>{s.missing ? '曲目失效，请重新选择' : !s.enabled ? '未启用' : (s.durationMinutes ? '播放 ' + s.durationMinutes + ' 分钟 · ' : '') + '下次 ' + clock(s.next, zone, true)}</small>
              </div>
              <button aria-label="编辑计划" onClick={() => open('编辑计划',s)}><PencilSimple/></button>
              <button aria-label="删除计划" onClick={() => open('删除计划',s)}><Trash/></button>
            </div>
          </article>)}
        </>}
        {tab === 1 && <Library library={library} picker={picker} folder={folder} changeFolder={changeFolder}
          query={query} search={set} busy={busy} reload={reload} play={play}
          createPlaylist={selection => open('新建歌单', undefined, selection)}
          plan={selection => open('新建计划', undefined, selection)}/>}
        {tab === 2 && <>
          <div className="spread"><small>NAS 歌单由管理员共享。</small>
            <button className="primary" disabled={busy} onClick={() => open('新建歌单')}><Plus weight="bold"/>新建歌单</button>
          </div>
          {!playlists.length && <div className="empty"><Playlist/><h3>还没有歌单</h3><small>从 NAS 曲库选择文件夹或逐首添加。</small></div>}
          {playlists.map(list => <article key={list.key} className="spread"><Playlist/>
            <div className="details">{list.name}<small>{list.source} · {list.reason || list.ids.length+' 首'}
              {!!list.sources?.length && (list.ids.length >= MAX_PLAYLIST_ITEMS ? ' · 同步已满' : ' · 自动同步')}</small></div>
            <button title="编辑歌单" aria-label={'编辑歌单 '+list.name} disabled={busy} onClick={() => open('编辑歌单',list)}><PencilSimple/></button>
            <button title="删除歌单" aria-label={'删除歌单 '+list.name} disabled={busy} onClick={() => open('删除歌单',list)}><Trash/></button>
            <button title="NAS 播放" aria-label={'播放歌单 '+list.name} disabled={busy || !!list.reason} onClick={() => play({ids:list.ids})}><Play weight="fill"/></button>
          </article>)}
        </>}
        {tab === 3 && <>
          {!events.length && <div className="empty"><ClockCounterClockwise/><h3>暂无执行记录</h3><small>这里会保留最近 20 条播放和异常记录。</small></div>}
          {events.map((event,i) => <article key={i}><small>{clock(event.time,zone,true)}</small>{event.message}</article>)}
        </>}
      </section>
    </div>
    {modal && <Modal title={modal.type} close={() => open(null)} error={error}>
      {modal.type === '播放输出' ? <OutputPanel status={status} saving={busy} save={saveOutput} sampleTrack={sampleTrack} api={api}/>
        : modal.type === '删除计划' ? <><p>删除 {pad2(modal.item.hour)}:{pad2(modal.item.minute)} 的计划？音乐文件会保留。</p>
          <footer><button onClick={() => open(null)}>取消</button><button className="primary" disabled={busy} onClick={() => act('plan',{ op:'delete', id:modal.item.id })}>确认删除</button></footer></>
        : modal.type === '删除歌单' ? <><p>删除 NAS 歌单「{modal.item.name}」？音乐文件、当前队列和已保存的播放计划都会保留。</p>
          <footer><button onClick={() => open(null)}>取消</button><button className="primary" disabled={busy} onClick={() => savePlaylist({ op:'delete', id:modal.item.id, revision:modal.item.revision })}>确认删除</button></footer></>
        : modal.type === '新建歌单' || modal.type === '编辑歌单' ? <PlaylistEditor item={modal.item} selection={modal.selection} library={library} save={savePlaylist} busy={busy}/>
        : <Editor playlists={playlists} selection={modal.selection} item={modal.item} status={status} library={library} busy={busy} save={body => act('plan',body)}/>}
    </Modal>}
    </main></div>
    </>;
  };
  return <div className="fn-shell" data-remote={background}><div id="root">
    <Prototype fnos={{background,catalog:tracks,refresh,render}}/>
  </div></div>;
}
if (isCallback) finishFolderAccess();
else createRoot(document.getElementById('app')).render(<App/>);
