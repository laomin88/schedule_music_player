import { useState } from 'react';
import {
  ArrowClockwise, CaretRight, HardDrives, Headphones, Heart, ListNumbers, MagnifyingGlass,
  MusicNote, Pause, Play, Playlist, Plus, SkipBack, SkipForward, Stop, Timer, Waveform,
} from '@phosphor-icons/react';

const modes = { normal:'顺序播放', shuffle:'随机播放', 'repeat-one':'单曲循环', 'repeat-all':'列表循环' };
const elapsed = seconds => Math.floor(seconds/60) + ':' + String(Math.floor(seconds%60)).padStart(2, '0');

export function Switch({background, toggle, playing, remote}) {
  return <div className="fn-top">
    <div role="group" aria-label="播放设备" className="fn-target">
      <button aria-pressed={!background} onClick={() => toggle(false)}><Headphones weight="bold"/>本机播放{playing && <i/>}</button>
      <button aria-pressed={background} onClick={() => toggle(true)}><HardDrives weight="bold"/>NAS 后台{remote && <i/>}</button>
    </div>
  </div>;
}

export function Collection({player, refresh, busy, error}) {
  const [tab, setTab] = useState('曲库');
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(80);
  const queue = tab === '队列';
  const list = (queue ? player.queue : player.tracks).filter(t =>
    (tab !== '收藏' || player.favorites.has(t.id)) &&
    (!query || (t.title+' '+t.artist+' '+t.sourceLabel).toLowerCase().includes(query.trim().toLowerCase())));
  return <aside className="fn-collection">
    <div className="fn-line fn-title"><h1><Waveform weight="bold"/>听屿</h1>
      <button onClick={player.add}><Plus weight="bold"/>添加作品</button></div>
    <div className="fn-line fn-shortcuts">
      <button onClick={player.openPlaylists}><Playlist/>我的歌单 <small>{player.playlists.length}</small><CaretRight/></button>
      <button onClick={player.openLibrary}><MusicNote/>媒体库<CaretRight/></button>
    </div>
    <div className="fn-line fn-tabs">
      {['曲库','队列','收藏'].map(item => <button key={item} aria-pressed={tab===item}
        onClick={() => {setTab(item);setLimit(80);}}>{item}</button>)}
      <button disabled={busy} onClick={refresh} aria-label="刷新 NAS 曲库"><ArrowClockwise/></button>
    </div>
    <label className="fn-find"><MagnifyingGlass/><input type="search" value={query} onChange={e => {setQuery(e.target.value);setLimit(80);}} placeholder="搜索作品、作者或文件夹"/></label>
    {error && <small role="alert">{error}</small>}
    <div className="fn-list">
      {list.slice(0,limit).map(t => {
        const active = player.current?.id === t.id;
        const favorite = player.favorites.has(t.id);
        return <div className="fn-song" data-current={active} key={t.id}>
          <button className="fn-track" onClick={() => active && player.playing ? player.pause() : queue ? player.playInQueue(t.id) : player.play(t.id)}>
            {t.cover ? <img src={t.cover} alt=""/> : <i><MusicNote weight="fill"/></i>}
            <span><strong>{t.title}</strong><small>{t.artist} · {t.sourceLabel}</small></span>
            {active && player.playing ? <Pause weight="fill"/> : <Play weight="fill"/>}
          </button>
          <button aria-label={(favorite ? '取消收藏 ' : '收藏 ')+t.title} aria-pressed={favorite} onClick={() => player.favorite(t.id)}><Heart weight={favorite ? 'fill':'regular'}/></button>
        </div>;
      })}
      {!list.length && <p>{query ? '没有匹配的作品' : '这里暂时没有作品'}</p>}
      {list.length > limit && <button onClick={() => setLimit(limit+80)}>显示更多</button>}
    </div>
    <small className="fn-caption">声音从当前设备播放 · 关闭页面后，本机定时停止运行</small>
  </aside>;
}

export function RemoteControls({status, control, stop, busy, title, clock}) {
  const {playback:p, sleep, zone} = status;
  const paused = p.state === 'paused';
  // A NAS resume is still unconfirmed: keep the frozen pause UI, label it as
  // recovering, and let the same button cancel the wait.
  const resuming = paused && !!p.resuming;
  // A failed recovery keeps its queue: its play button retries from the
  // preserved progress instead of looking like an idle control.
  const failed = p.state === 'error' && !!p.ids?.length;
  const stopped = paused || failed;
  const queue = p.ids && !p.sample;
  const dlna = p.outputType === 'dlna';
  const [minutes, setMinutes] = useState(30);
  return <div className="fn-controls">
    {queue && <>
      <div className="spread fn-transport">
        <button disabled={busy} aria-label="上一首" onClick={() => control('prev')}><SkipBack weight="fill"/></button>
        <button disabled={busy} className="primary"
          aria-label={resuming ? '取消恢复并保持暂停' : stopped ? '继续播放' : '暂停'}
          onClick={() => control(resuming || !stopped ? 'pause' : 'resume')}>
          {resuming || !stopped ? <Pause weight="fill"/> : <Play weight="fill"/>}
        </button>
        <button disabled={busy} aria-label="下一首" onClick={() => control('next')}><SkipForward weight="fill"/></button>
        <button disabled={busy} aria-label="停止播放" onClick={stop}><Stop weight="fill"/></button>
      </div>
      <div className="spread fn-seek">
        <button disabled={busy} onClick={() => control('seek', Math.max(0,p.position - 15))}>后退 15 秒</button>
        <button disabled={busy} onClick={() => control('seek', p.position + 15)}>前进 15 秒</button>
      </div>
      <label><ListNumbers/>{p.index+1} / {p.ids.length} · {elapsed(p.position)}
        <select aria-label="后台播放队列" value={p.ids[p.index]} disabled={busy} onChange={e => control('pick',e.target.value)}>
          {p.ids.map((id,i) => <option key={id} value={id}>{i+1} · {title(id)}</option>)}
        </select>
      </label>
      <div className="pair">
        <select aria-label="后台播放模式" value={p.mode} disabled={busy} onChange={e=>control('mode',e.target.value)}>
          {Object.entries(modes).map(([mode,label]) => <option value={mode} key={mode}>{label}</option>)}
        </select>
        <select aria-label="后台倍速" value={p.speed} disabled={busy || dlna}
          title={dlna ? 'DLNA 输出仅支持原速' : undefined}
          onChange={e=>control('speed',+e.target.value)}>
          {[0.75,1,1.25,1.5,1.75,2].map(n => <option value={n} key={n}>{n} 倍速</option>)}
        </select>
      </div>
      {failed && <small className="fn-dlna-note" role="alert">播放未成功，已保留队列和进度。点「继续播放」可重试。</small>}
      {dlna && <small className="fn-dlna-note">DLNA 仅支持原速；进度为估算，定位取决于设备。</small>}
    </>}
    {p.sample && <button onClick={stop}>停止试听</button>}
    <details>
      <summary><Timer/> {sleep ? '定时关闭 · '+clock(sleep,zone,true) : '睡眠定时'}</summary>
      <div className="spread">
        <input type="number" aria-label="定时分钟" value={minutes} min="1" max="1440" onChange={e => setMinutes(e.target.value)}/>
        <button disabled={busy} onClick={() => control('sleep',Number(minutes))}>分钟后停止</button>
      </div>
      {sleep && <button disabled={busy} onClick={() => control('sleep', null)}>取消定时</button>}
    </details>
  </div>;
}
