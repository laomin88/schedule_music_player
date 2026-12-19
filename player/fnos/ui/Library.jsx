import { useEffect, useMemo, useState } from 'react';
import { ArrowClockwise, FolderOpen, FolderPlus, Headphones, Play, Plus, MusicNotes, MagnifyingGlass } from '@phosphor-icons/react';
import { listenForFolders, pickFolders } from './folderAccess';
import { folderOptions, inside } from './folders.mjs';

export function Search({ query, set }) {
  return <div className="search"><MagnifyingGlass/><input type="search" placeholder="搜索曲名或文件夹" value={query} onChange={e => set(e.target.value)}/></div>;
}
export const match = (track, q) => (track.title + ' ' + track.folder).toLowerCase().includes(q.trim().toLowerCase());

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
  local, play, plan}) {
  const {tracks, warnings} = library;
  const [limit, setLimit] = useState(100);
  const options = useMemo(() => folderOptions(library), [library]);
  const selected = options.find(d => d.key === folder);
  const filtered = tracks.filter(t => (!selected || inside(t, selected)) && match(t, query));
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
    <div className="fn-library-filters">
      <label className="fn-folders"><FolderOpen/>
        <select aria-label="筛选文件夹" value={selected?.key || ''} onChange={e=>changeFolder(e.target.value)}>
          <option value="">全部文件夹</option>
          {options.map(d => <option key={d.key} value={d.key}>{d.label} · {d.count} 首</option>)}
        </select>
      </label>
      <Search query={query} set={search}/>
    </div>
    {selected && !!ids.length && (ids.length <= 500 ?
      <div className="fn-folder-actions">
        <button disabled={disabled} onClick={()=>local(ids[0],ids)}><Headphones/>本机播放</button>
        <button disabled={disabled} onClick={()=>play({ids})}><Play weight="fill"/>NAS 播放</button>
        <button disabled={disabled} onClick={()=>plan({ids,playlistName:name})}><Plus/>新建计划</button>
      </div> : <small>整组播放或新建计划最多 500 首，请选择子文件夹或搜索。</small>)}
    {filtered.slice(0,limit).map(t => <article className="spread" key={t.id}><MusicNotes/>
      <div className="details">{t.title}<small>{t.folder}</small></div>
      <button aria-label={'本机播放 ' + t.title} title="本机播放" onClick={() => local(t.id)}><Headphones/></button>
      <button aria-label={'NAS 播放 ' + t.title} title="NAS 播放" onClick={() => play({id:t.id})}><Play weight="fill"/></button>
    </article>)}
    {!filtered.length && <div className="empty">{query ? '没有匹配的曲目' : selected ? '此文件夹中没有可播放的作品' : '请选择包含音视频的 NAS 文件夹'}</div>}
    {filtered.length > limit && <button onClick={() => setLimit(limit + 100)}>显示更多</button>}
  </>;
}
