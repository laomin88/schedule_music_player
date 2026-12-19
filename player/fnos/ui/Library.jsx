import { useEffect, useMemo, useState } from 'react';
import { ArrowClockwise, FolderOpen, FolderPlus, Headphones, Play, Playlist, Plus, MusicNotes, MagnifyingGlass } from '@phosphor-icons/react';
import { MAX_PLAYLIST_ITEMS } from '../../src/playlists';
import { KeyboardInput } from '../../src/native/runtime';
import { listenForFolders, pickFolders } from './folderAccess';
import { filterTracks, folderOptions, folderPlaylistName } from './folders.mjs';

function Filters({ options, selected, changeFolder, query, search }) {
  return <div className="fn-library-filters">
    <label className="fn-folders"><FolderOpen/>
      <select aria-label="筛选文件夹" value={selected?.key || ''} onChange={e=>changeFolder(e.target.value)}>
        <option value="">全部文件夹</option>
        {options.map(d => <option key={d.key} value={d.key}>{d.label} · {d.count} 首</option>)}
      </select>
    </label>
    <div className="search"><MagnifyingGlass/><KeyboardInput type="search" placeholder="搜索曲名或文件夹" value={query} onChange={e => search(e.target.value)}/></div>
  </div>;
}

const hint = '可在飞牛「应用中心 → 已安装 → 听屿 → 设置 → 授权目录」中添加，重启听屿后刷新曲库。';

export function useFolderPicker(refresh, changeFolder) {
  const [notice, notify] = useState('');
  const [waiting, setWaiting] = useState(false);
  async function finish(status) {
    if (status === 'pending') {
      notify('请在飞牛窗口选择目录并确认授权。若窗口未打开，请允许弹窗后重试。授权后也可手动刷新曲库。');
      return;
    }
    if (status !== 'success') {
      notify(status === 'cancel' ? '已取消选择。' : '授权未完成。' + hint);
      return;
    }
    setWaiting(true);
    notify('正在扫描授权文件夹…');
    try {
      const next = await refresh();
      changeFolder('');
      notify(next.live ? '已重新扫描授权文件夹，可按目录筛选。' : '已刷新当前曲库。若新目录还未显示，请重启听屿后再刷新。');
    } catch {
      notify('未能刷新曲库，请稍后重试。');
    } finally { setWaiting(false); }
  }
  useEffect(() => listenForFolders(finish));
  async function choose(fnos) {
    if (!fnos) {
      notify('本机预览只读取预览目录。请在飞牛上打开听屿，选择 NAS 文件夹。');
      return;
    }
    setWaiting(true);
    try {
      await finish(await pickFolders());
    } catch {
      notify('无法打开飞牛目录选择器。' + hint);
    } finally { setWaiting(false); }
  }
  return { notice, waiting, choose, clear: () => notify('') };
}

export function Library({library, picker, folder, changeFolder, query, search, busy, reload,
  local, play, plan, createPlaylist}) {
  const {tracks, warnings} = library;
  const [limit, setLimit] = useState(100);
  const options = useMemo(() => folderOptions(library), [library]);
  const selected = options.find(d => d.key === folder);
  const filtered = filterTracks(tracks, selected, query);
  const ids = filtered.map(t => t.id);
  const disabled = busy || picker.waiting;
  const name = selected?.label + (query.trim() ? ' · 搜索结果' : '');
  useEffect(() => { setLimit(100); }, [folder,query,library]);
  return <>
    <div className="fn-library-tools">
      <small>共 {filtered.length} 首</small>
      <button className="fn-pick" disabled={disabled} onClick={() => picker.choose(library.fnos)}>
        <FolderPlus weight="bold"/>选择文件夹
      </button>
      <button disabled={disabled} onClick={() => { picker.clear(); reload(); }}><ArrowClockwise/>刷新曲库</button>
    </div>
    <small>选择 NAS 目录后自动扫描子文件夹，音乐保留在原位置。</small>
    {picker.notice && <div className="fn-notice" role="status">{picker.notice}</div>}
    {warnings.map((w,i) => <p role="alert" key={i}>{w}</p>)}
    <Filters options={options} selected={selected} changeFolder={changeFolder} query={query} search={search}/>
    {selected && !!ids.length && (ids.length <= MAX_PLAYLIST_ITEMS ?
      <div className="fn-folder-actions">
        <button disabled={disabled} onClick={()=>local(ids[0],ids)}><Headphones/>本机播放</button>
        <button disabled={disabled} onClick={()=>play({ids})}><Play weight="fill"/>NAS 播放</button>
        <button disabled={disabled} onClick={()=>createPlaylist({name:folderPlaylistName(selected), ids, folder, query})}><Playlist/>新建歌单</button>
        <button disabled={disabled} onClick={()=>plan({ids,playlistName:name})}><Plus/>新建计划</button>
      </div> : <small>整组播放、新建歌单或计划最多 500 首，请选择子文件夹或搜索。</small>)}
    {filtered.slice(0,limit).map(t => <article className="spread" key={t.id}><MusicNotes/>
      <div className="details">{t.title}<small>{t.folder}</small></div>
      <button aria-label={'本机播放 ' + t.title} title="本机播放" onClick={() => local(t.id)}><Headphones/></button>
      <button aria-label={'NAS 播放 ' + t.title} title="NAS 播放" onClick={() => play({id:t.id})}><Play weight="fill"/></button>
    </article>)}
    {!filtered.length && <div className="empty">{query ? '没有匹配的曲目' : selected ? '此文件夹中没有可播放的作品' : '请选择包含音视频的 NAS 文件夹'}</div>}
    {filtered.length > limit && <button onClick={() => setLimit(limit + 100)}>显示更多</button>}
  </>;
}

export function TrackPicker({ library, ids, onChange, initial, sources, setSources }) {
  const [folder, setFolder] = useState(initial?.folder || '');
  const [query, search] = useState(initial?.query || '');
  const [review, setReview] = useState(!!ids.length && !initial?.folder);
  const [limit, setLimit] = useState(100);
  const options = useMemo(() => folderOptions(library), [library]);
  const selected = options.find(d => d.key === folder);
  const available = useMemo(() => new Map(library.tracks.map(t => [t.id, t])), [library]);
  const filtered = review ? ids.map(id => available.get(id)).filter(Boolean) : filterTracks(library.tracks, selected, query);
  const order = new Map(ids.map((id, i) => [id, i + 1]));
  const missing = ids.filter(id => !available.has(id));
  const additions = filtered.filter(t => !order.has(t.id));
  const tooMany = ids.length + additions.length > MAX_PLAYLIST_ITEMS;
  const canLink = selected && sources && !sources.some(s => s.folder === folder && s.query === query.trim());
  function addFolder() {
    onChange([...ids, ...additions.map(t => t.id)], selected && folderPlaylistName(selected));
    if (canLink) setSources([...sources, {folder, query:query.trim()}]);
  }
  useEffect(() => { setLimit(100); }, [folder, query, review]);

  return <>
    <div className="spread fn-selection">
      <div role="group" aria-label="选曲">
        <button type="button" aria-pressed={!review} onClick={() => setReview(false)}>曲库</button>
        <button type="button" aria-pressed={review} onClick={() => setReview(true)}>已选 {ids.length} 首</button>
      </div>
      {review ? <button type="button" disabled={!ids.length} onClick={() => { onChange([]); setSources?.([]); setReview(false); }}>清空</button>
        : <button type="button" disabled={(!additions.length && !canLink) || tooMany} onClick={addFolder}>
        {canLink && !additions.length ? '关联文件夹' : selected && !query.trim() ? '添加整个文件夹' : '全选当前列表'} · {filtered.length} 首
      </button>}
    </div>
    {!review && <Filters options={options} selected={selected} changeFolder={key => { setFolder(key); search(''); }}
      query={query} search={search}/>}
    {tooMany && <small>最多选择 500 首，请选择子文件夹、搜索或逐首勾选。</small>}
    {!!missing.length && <button type="button" onClick={() => onChange(ids.filter(id => available.has(id)))}>移除 {missing.length} 首失效曲目</button>}
    <div className="options" key={review ? 'selected' : folder}>{filtered.slice(0, limit).map(t => <label key={t.id}>
      <input type="checkbox" checked={order.has(t.id)} disabled={!order.has(t.id) && ids.length >= MAX_PLAYLIST_ITEMS}
        onChange={() => onChange(order.has(t.id) ? ids.filter(id => id !== t.id) : [...ids, t.id])}/>
      <span>{t.title}<small>{t.folder}</small></span><b>{order.get(t.id)}</b>
    </label>)}
    {filtered.length > limit && <button type="button" onClick={() => setLimit(limit + 100)}>显示更多</button>}
    {!filtered.length && <small>{review ? '请在「曲库」中添加曲目。' : library.tracks.length ? '没有匹配的曲目' : '请先在「NAS 曲库」选择音乐文件夹。'}</small>}</div>
    {!!sources?.length && <div className="fn-sync">
      <strong>自动同步新歌</strong>
      {sources.map(source => <label key={JSON.stringify([source.folder, source.query])}>
        <input type="checkbox" checked={!source.disabled} onChange={e => setSources(sources.map(s =>
          s === source ? {...s, disabled:!e.target.checked} : s))}/>
        <span>{options.find(o => o.key === source.folder)?.label || '文件夹不可用'}
          {source.query && ' · 搜索「' + source.query + '」'}</span>
      </label>)}
      <small>每分钟检查勾选的文件夹和子目录，追加新歌，最多 500 首。</small>
    </div>}
  </>;
}
