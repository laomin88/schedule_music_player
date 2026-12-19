import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readdir, realpath } from 'node:fs/promises';
import { basename, extname, join, relative } from 'node:path';
import { isPlayAction, collectDue, draftToSchedule, localDateKey, nextOccurrence, REPEAT_OPTIONS, validateDraft } from '../src/schedule.ts';
import { MAX_PLAYLIST_ITEMS, normalizePlaylistName, validatePlaylistName } from '../src/playlists.ts';
import { mediaType } from './media.mjs';
import { filterTracks, folderOptions } from './ui/folders.mjs';
import * as bluetooth from './audio.mjs';

export async function scan(roots) {
  const files = new Map();
  const warnings = [];
  const visited = new Set();
  const folders = [];
  const names = new Set();
  async function visit(dir, root, source) {
    if (visited.has(dir) || files.size >= 5000) return;
    visited.add(dir);
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      entries.sort((a,b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
      for (const entry of entries) {
        if (files.size >= 5000) break;
        if (entry.name.startsWith('.') || entry.name.startsWith('@') || entry.isSymbolicLink()) continue;
        const path = join(dir, entry.name);
        if (entry.isDirectory()) await visit(path, root, source);
        else if (entry.isFile() && mediaType(path)) {
          const id = createHash('sha256').update(path).digest('hex');
          files.set(id, { id, title: basename(path, extname(path)), folder: join(source.name, relative(root, dir)), rootId: source.id, path });
        }
      }
    } catch { warnings.push('无法读取目录 ' + basename(dir) + '，请检查授权。'); }
  }
  for (const path of roots) {
    const root = await realpath(path).catch(() => null);
    if (!root || root === '/') warnings.push('音乐目录不可用，请检查应用共享和授权。');
    else if (!visited.has(root)) {
      let name = basename(root);
      for (let i = 2; names.has(name); i++) name = basename(root) + ' (' + i + ')';
      names.add(name);
      const source = { id:createHash('sha256').update(root).digest('hex'), name };
      folders.push(source);
      await visit(root, root, source);
    }
  }
  if (files.size >= 5000) warnings.push('仅加载前 5000 个媒体文件，请缩小授权目录。');
  return { files, folders, warnings: warnings.slice(0, 4) };
}

function validSelection(ids, files) {
  return Array.isArray(ids) && ids.length <= MAX_PLAYLIST_ITEMS &&
    ids.every(id => files.has(id)) && new Set(ids).size === ids.length;
}

export function plan(input, files, previous, now) {
  const { hour, minute, repeat, date, weekdays, durationMinutes, ids, action } = input;
  if (!['play', 'stop', 'pause', 'play-current', 'next', 'prev'].includes(action) || !REPEAT_OPTIONS.some(o => o.value === repeat) ||
      !Array.isArray(weekdays) || weekdays.length > 7 || weekdays.some(d => !Number.isInteger(d) || d < 0 || d > 6) ||
      (repeat === 'once' && typeof date !== 'string')) throw new Error('请检查时间和重复周期。');
  if (action === 'play' && (!validSelection(ids, files) || !ids.length)) throw new Error('请选择 1 至 500 首有效曲目。');
  const draft = { hour, minute, repeat, date, weekdays, durationMinutes,
    action: action === 'play' ? 'play-playlist' : action === 'stop' ? 'pause' : action, playlistId: 'selection' };
  const errors = validateDraft(draft, now);
  if (errors.length) throw new Error(errors[0]);
  const base = { id: previous?.id ?? randomUUID(), createdAt: previous?.createdAt ?? now, updatedAt: now, enabled: true };
  const schedule = draftToSchedule(draft, base);
  return { ...schedule, ids: action === 'play' ? [...ids] : [],
    pauseOnly: action === 'pause', playlistName: action === 'play' && typeof input.playlistName === 'string'
      ? input.playlistName.slice(0, 60) : undefined };
}

const modes = ['normal', 'shuffle', 'repeat-one', 'repeat-all'];
const speeds = [0.75, 1, 1.25, 1.5, 1.75, 2];
function nextIndex({ ids, mode, index }, action) {
  if (action === 'prev') return (index + ids.length - 1) % ids.length;
  const offset = mode === 'shuffle' && ids.length > 1 ? 1 + Math.floor(Math.random() * (ids.length - 1)) : 1;
  return (index + offset) % ids.length;
}

export class Engine {
  constructor(path, audio = bluetooth) {
    this.path = path;
    this.audio = audio;
    this.files = new Map();
    this.folderIndex = new Map();
    this.libraryVersion = Date.now();
    this.playback = { state: 'idle' };
    this.data = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) :
      { version: 1, speaker: null, volume: 20, schedules: [], fired: {}, events: [] };
    // Version 1 installs before 0.2.4 had no NAS playlists.
    if (this.data.playlists === undefined) this.data.playlists = [];
    if (this.data.version !== 1 || !Array.isArray(this.data.schedules) || !Array.isArray(this.data.playlists)) {
      throw new Error('无法识别听屿配置，未改写。');
    }
  }

  save(update) {
    const next = { ...this.data, ...update };
    writeFileSync(this.path + '.tmp', JSON.stringify(next), { mode: 0o600, flush: true });
    renameSync(this.path + '.tmp', this.path);
    this.data = next;
    if (update.playlists) this.libraryVersion++;
  }

  log(message) {
    const events = [{ time: Date.now(), message }, ...this.data.events.slice(0, 19)];
    try { this.save({ events }); } catch (error) { console.error(error); }
  }

  status(now = Date.now()) {
    const { speaker, volume, schedules, events } = this.data;
    return { now, date: localDateKey(now), zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      speaker, volume, events, sleep: this.sleep ?? null, libraryVersion: this.libraryVersion,
      playback: { ...this.playback, position: this.position(now) },
      schedules: schedules.map(item => ({
        ...item, next: nextOccurrence(item, now), missing: item.ids.some(id => !this.files.has(id)),
      })) };
  }

  edit(input, now = Date.now()) {
    const { schedules, fired } = this.data;
    const old = schedules.find(s => s.id === input.id);
    if (!old && (input.id || input.op !== 'save')) throw new Error('计划已不存在，请刷新。');
    if (input.op === 'delete') {
      const remaining = { ...fired };
      delete remaining[old.id];
      this.save({ schedules: schedules.filter(s => s !== old), fired: remaining });
      return;
    }
    let updated;
    if (input.op === 'toggle') {
      updated = { ...old, enabled: !old.enabled, updatedAt: now };
      if (updated.enabled && !nextOccurrence(updated, now)) throw new Error('单次计划已过期，请编辑时间。');
    } else if (input.op === 'save') {
      if (!old && schedules.length >= 100) throw new Error('最多设置 100 个计划。');
      updated = plan(input, this.files, old, now);
    } else throw new Error('未知操作。');
    this.save({ schedules: old ? schedules.map(s => s === old ? updated : s) : [...schedules, updated] });
  }

  // Match only the latest authorized scan. A missing folder never means "all tracks".
  folderMembers(sources) {
    const tracks = [...this.files.values()];
    const matches = new Set();
    for (const { folder, query } of sources) {
      const option = this.folderIndex.get(folder);
      if (!option) continue;
      for (const track of filterTracks(tracks, option, query)) matches.add(track.id);
    }
    return matches;
  }

  updateCatalog({ files, folders }) {
    if (files.size !== this.files.size || [...files.values()].some(t => {
      const old = this.files.get(t.id);
      return !old || old.rootId !== t.rootId || old.folder !== t.folder;
    })) this.libraryVersion++;
    this.files = files;
    const options = folderOptions({ folders, tracks:files.values() });
    this.folderIndex = new Map(options.map(option => [option.key, option]));

    let changed = false;
    const playlists = this.data.playlists.map(list => {
      if (!list.sources?.length || list.ids.length >= MAX_PLAYLIST_ITEMS) return list;
      const skip = new Set([...list.ids, ...(list.excluded ?? [])]);
      const ids = [...list.ids];
      for (const id of this.folderMembers(list.sources)) {
        if (!skip.has(id)) ids.push(id);
        if (ids.length === MAX_PLAYLIST_ITEMS) break;
      }
      if (ids.length === list.ids.length) return list;
      changed = true;
      return { ...list, ids, revision:list.revision + 1 };
    });
    if (changed) this.save({ playlists });
  }

  editPlaylist({ op, id, revision, name, ids, sources }) {
    const { playlists } = this.data;
    const old = playlists.find(list => list.id === id);
    if (id !== undefined && (!old || old.revision !== revision)) {
      throw new Error('歌单已更改或删除，请刷新页面后重试。');
    }
    if (op === 'delete' && old) {
      this.save({ playlists: playlists.filter(list => list !== old) });
      return;
    }
    if (op !== 'save') throw new Error('未知歌单操作。');
    const error = validatePlaylistName(typeof name === 'string' ? name : '', playlists, id);
    if (error) throw new Error(error);
    if (!validSelection(ids, this.files)) throw new Error('请从 NAS 曲库选择最多 500 首有效且不重复的曲目。');
    const updated = { id: old?.id ?? randomUUID(), revision: (old?.revision ?? 0) + 1,
      name: normalizePlaylistName(name), ids: [...ids] };
    sources ??= old?.sources ?? [];
    if (!Array.isArray(sources) || sources.length > MAX_PLAYLIST_ITEMS) throw new Error('请检查同步文件夹。');
    if (sources.length) {
      updated.sources = sources.map(source => {
        if (!source || typeof source.query !== 'string' ||
            (!this.folderIndex.has(source.folder) && !old?.sources?.some(s => s.folder === source.folder))) {
          throw new Error('同步文件夹不可用，请刷新曲库后重新选择。');
        }
        return { folder:source.folder, query:source.query.trim() };
      });
      // Remember unchecked tracks. Unseen additions waiting for space in a full
      // playlist aren't omissions, so only baseline newly linked folders.
      const added = updated.sources.filter(s => !old?.sources?.some(prev =>
        prev.folder === s.folder && prev.query === s.query));
      const excluded = new Set([...(old?.excluded ?? []), ...(old?.ids ?? [])]);
      for (const track of this.folderMembers(added)) excluded.add(track);
      for (const track of ids) excluded.delete(track);
      updated.excluded = [...excluded];
    }
    this.save({ playlists: old ? playlists.map(list => list === old ? updated : list) : [...playlists, updated] });
  }

  position(now = Date.now()) {
    const p = this.playback;
    return (p.offset || 0) + (p.state === 'playing' ? Math.max(0, now - p.began) * p.speed / 1000 : 0);
  }

  stop() {
    this.current?.abort();
    this.current = undefined;
    this.playback = { state: 'idle' };
  }

  pause() {
    if (!['connecting', 'playing'].includes(this.playback.state)) return;
    const offset = this.position();
    this.current?.abort();
    this.playback = { ...this.playback, state: 'paused', offset };
  }

  control(action, value) {
    const p = this.playback;
    if (action === 'sleep') {
      if (value !== null && (!Number.isInteger(value) || value < 1 || value > 1440)) throw new Error('关闭时间无效。');
      this.sleep = value ? Date.now() + value * 60000 : null;
      return;
    }
    if (!p.ids?.length || p.sample) throw new Error('NAS 还没有播放队列。');
    if (action === 'pause') {
      if (value && value !== p.ids[p.index]) throw new Error('后台曲目已切换，请重试。');
      return this.pause();
    }
    if (action === 'mode') {
      if (!modes.includes(value)) throw new Error('播放模式无效。');
      p.mode = value;
      return;
    }
    let { index, speed } = p;
    let position = this.position();
    if (action === 'prev' || action === 'next' || action === 'pick') {
      index = action === 'pick' ? p.ids.indexOf(value) : nextIndex(p, action);
      if (index < 0) throw new Error('曲目不在当前队列。');
      position = 0;
    } else if (action === 'seek') {
      if (!Number.isFinite(value) || value < 0 || value > 604800) throw new Error('播放进度无效。');
      if (p.state === 'paused') { p.offset = value; return; }
      position = value;
    } else if (action === 'speed') {
      if (!speeds.includes(value)) throw new Error('倍速无效。');
      if (p.state === 'paused') { p.speed = value; return; }
      speed = value;
    } else if (action !== 'resume') throw new Error('操作无效。');
    if (p.deadline && p.deadline <= Date.now()) {
      this.stop();
      throw new Error('本次播放时长已到，请重新选择曲目。');
    }
    void this.start(p.ids, null, false, { index, speed, position, mode: p.mode, deadline: p.deadline });
  }

  start(ids, minutes = null, sample = false, options = {}) {
    const { speaker, volume } = this.data;
    const { index = 0, position = 0, speed = 1, mode = minutes ? 'repeat-all' : 'normal' } = options;
    if (!speaker) throw new Error('请先在蓝牙输出中选择音箱。');
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 500 || new Set(ids).size !== ids.length ||
        !Number.isInteger(index) || !ids[index] || !speeds.includes(speed) || !modes.includes(mode) ||
        !Number.isFinite(position) || position < 0 || position > 604800) throw new Error('请检查队列、进度和倍速。');
    const tracks = ids.map(id => this.files.get(id));
    if (tracks.some(t => !t)) throw new Error('曲目已失效，请刷新曲库后重新选择。');
    this.stop();
    const controller = this.current = new AbortController();
    const { signal } = controller;
    const p = this.playback = { ids: [...ids], index, offset: position, speed, mode, sample,
      deadline: options.deadline || (minutes ? Date.now() + minutes * 60000 : null),
      state: 'connecting', title: tracks[index].title, speaker: speaker.name };
    const perform = async () => {
      let timer;
      try {
        await this.audio.connect(speaker.address, signal);
        signal.throwIfAborted();
        if (p.deadline) {
          if (p.deadline <= Date.now()) return this.stop();
          timer = setTimeout(() => {
            if (this.current === controller) {
              this.stop();
              this.log('播放时长已到，已停止');
            }
          }, p.deadline - Date.now());
        }
        this.log((sample ? '试听 · ' : '开始播放 · ') + p.title);
        while (!signal.aborted) {
          const track = tracks[p.index];
          Object.assign(p, { state: 'playing', title: track.title, began: Date.now() });
          await this.audio.play(track, speaker.address, sample ? Math.min(15, volume) : volume,
            signal, sample ? 5 : null, p.offset, p.speed);
          if (signal.aborted) return;
          if (sample || (p.mode === 'normal' && p.index === tracks.length - 1)) break;
          if (p.mode !== 'normal' && !p.offset && Date.now() - p.began < 250) throw new Error('音频过短，已停止循环。');
          p.index = p.mode === 'repeat-one' ? p.index : nextIndex(p, 'next');
          p.offset = 0;
        }
        if (!signal.aborted) {
          this.stop();
          this.log(sample ? '试听结束' : '播放完毕');
        }
      } catch (error) {
        if (!signal.aborted) {
          this.playback = { state: 'error', message: error.message };
          this.log(error.message);
        }
      } finally { clearTimeout(timer); }
    };
    return perform();
  }

  tick(now = Date.now()) {
    if (this.playback.state === 'paused' && this.playback.deadline && now >= this.playback.deadline) {
      this.stop();
      this.log('播放时长已到，已结束暂停的队列');
    }
    const closed = this.sleep && now >= this.sleep;
    if (closed) {
      this.sleep = null;
      this.stop();
      this.log('睡眠定时结束');
    }
    const { schedules, fired } = this.data;
    const { due, missed } = collectDue(schedules, fired, now);
    if (!due.length && !missed.length) return;
    const consumed = new Map([...due, ...missed].map(({ schedule, key }) => [schedule.id, key]));
    // Persist consumption before touching the speaker, including across process restarts.
    this.save({
      fired: { ...fired, ...Object.fromEntries(consumed) },
      schedules: schedules.map(s => s.repeat === 'once' && consumed.has(s.id) ? { ...s, enabled: false } : s),
    });
    if (missed.length) this.log('错过超过 60 秒，已跳过 ' + missed.length + ' 个计划');
    const last = due.sort((a,b) => a.at - b.at ||
      Number(a.schedule.action === 'pause') - Number(b.schedule.action === 'pause') ||
      a.schedule.updatedAt - b.schedule.updatedAt).at(-1);
    if (!last || closed) return;
    const s = last.schedule;
    try {
      if (s.action === 'pause') {
        if (s.pauseOnly) this.pause();
        else this.stop();
        this.log(s.pauseOnly ? '执行定时暂停' : '执行定时停止');
      } else if (s.action === 'next' || s.action === 'prev') {
        this.control(s.action);
      } else if (s.action === 'play-current') {
        const p = this.playback;
        if (!p.ids || p.sample) throw new Error('没有可继续的 NAS 队列。');
        void this.start(p.ids, s.durationMinutes, false, {index:p.index, position:this.position(), speed:p.speed, mode:p.mode});
      } else if (isPlayAction(s.action)) {
        void this.start(s.ids, s.durationMinutes);
      }
    } catch (e) { this.log('计划未执行 · ' + e.message); }
  }
}
