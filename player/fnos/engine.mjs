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
  constructor(path, audio = bluetooth, dlna = null) {
    this.path = path;
    this.audio = audio;
    // Tests inject the DLNA protocol module; production loads ./dlna.mjs on demand.
    this.dlna = dlna;
    this.files = new Map();
    this.folderIndex = new Map();
    this.libraryVersion = Date.now();
    this.playback = { state: 'idle' };
    // A renderer-side pause keeps the DLNA session polling; this handle lets a
    // later NAS resume play that same session instead of re-casting the track.
    this.dlnaSession = null;
    this.data = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) :
      { version: 1, speaker: null, volume: 20, schedules: [], fired: {}, events: [] };
    // Version 1 installs before 0.2.4 had no NAS playlists.
    if (this.data.playlists === undefined) this.data.playlists = [];
    if (this.data.version !== 1 || !Array.isArray(this.data.schedules) || !Array.isArray(this.data.playlists)) {
      throw new Error('无法识别听屿配置，未改写。');
    }
    // Version 1 installs before 0.2.18 had no per-plan resume points.
    if (!this.data.scheduleProgress || typeof this.data.scheduleProgress !== 'object' ||
        Array.isArray(this.data.scheduleProgress)) this.data.scheduleProgress = {};
  }

  async dlnaOutput() {
    return this.dlna ??= await import('./dlna.mjs');
  }

  get outputType() {
    return this.data.speaker?.type === 'dlna' ? 'dlna' : 'bluetooth';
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
      const scheduleProgress = { ...this.data.scheduleProgress };
      delete scheduleProgress[old.id];
      this.save({ schedules: schedules.filter(s => s !== old), fired: remaining, scheduleProgress });
      // The queue keeps playing, but it no longer reports into a deleted plan.
      this.detachProgress(old.id);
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
    const scheduleProgress = this.prunedProgress(updated);
    this.save({ schedules: old ? schedules.map(s => s === old ? updated : s) : [...schedules, updated],
      scheduleProgress });
    // Editing away from the snapshot a running session reports into must drop
    // that ownership at once without interrupting the queue. Otherwise a later
    // edit back to the same selection would let the old run write its point
    // again after the point had already been cleared.
    this.detachProgress(updated.id, updated);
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

  // A refresh can revoke the track a DLNA renderer is streaming right now.
  // End the session at once: the renderer would otherwise keep fetching the
  // old snapshot and even advance to another revoked id. Unrelated refreshes
  // leave a still-authorized current track alone.
  revokeDlna() {
    const p = this.playback;
    if (p.outputType !== 'dlna') return;
    // A renderer-side pause still holds a live session: revoking its media must
    // end that session too. A NAS pause already released everything.
    const active = p.state === 'connecting' || p.state === 'playing' ||
      (p.state === 'paused' && this.dlnaSession);
    if (!active) return;
    const id = p.ids?.[p.index];
    if (id !== undefined && this.files.has(id)) return;
    this.current?.abort();
    this.dlnaSession = null;
    const message = '当前曲目已移出曲库，已停止 DLNA 播放。';
    this.playback = { state: 'error', message, outputType: 'dlna' };
    this.log(message);
  }

  updateCatalog({ files, folders }) {
    if (files.size !== this.files.size || [...files.values()].some(t => {
      const old = this.files.get(t.id);
      return !old || old.rootId !== t.rootId || old.folder !== t.folder;
    })) this.libraryVersion++;
    this.files = files;
    this.revokeDlna();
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

  // Only a repeating play plan keeps a resume point. A single run keeps the
  // older behaviour instead: it starts from the head and never saves a point.
  canResume(schedule) {
    return Boolean(schedule?.ids?.length) && isPlayAction(schedule.action) && schedule.repeat !== 'once';
  }

  // Detach a running queue that reports into an edited plan, unless the edited
  // plan still resumes exactly the snapshot that run plays. A deleted plan is
  // passed no schedule and always detaches. The edited plan decides this, never
  // a point on disk: the first seconds of a run have no snapshot yet and still
  // own every later one.
  detachProgress(id, schedule = null) {
    const owner = this.playback?.progress;
    if (!owner || owner.id !== id) return;
    if (!(schedule && this.canResume(schedule) &&
        this.progressKey(schedule.ids) === owner.key)) this.playback.progress = null;
  }

  // A play plan with a fixed track snapshot owns its own resume point. The
  // signature covers track ids and their order, so editing the selection (or
  // reordering it) invalidates a point saved for the older snapshot.
  progressKey(ids) {
    return createHash('sha256').update(ids.join('\n')).digest('hex').slice(0, 32);
  }

  // Where the plan's current snapshot should continue; a stale or damaged
  // point is dropped instead of playing the wrong track.
  progressFor(schedule) {
    const entry = this.data.scheduleProgress[schedule.id];
    if (!this.canResume(schedule)) {
      if (entry) this.dropProgress(schedule.id);
      return null;
    }
    if (!entry) return null;
    const key = this.progressKey(schedule.ids);
    if (entry.key === key && Number.isInteger(entry.index) &&
        entry.index >= 0 && entry.index < schedule.ids.length &&
        Number.isFinite(entry.position) && entry.position >= 0 && entry.position <= 604800) {
      return { index: entry.index, position: entry.position };
    }
    this.dropProgress(schedule.id);
    return null;
  }

  dropProgress(id) {
    if (!this.data.scheduleProgress[id]) return;
    const scheduleProgress = { ...this.data.scheduleProgress };
    delete scheduleProgress[id];
    try { this.save({ scheduleProgress }); } catch (error) { console.error(error); }
  }

  // Persist where a plan-owned run is so its next occurrence continues there.
  // Only the run this engine is currently driving may report, which keeps a
  // stale session from overwriting a newer point. Paused and connecting time
  // never count as played.
  saveProgress(playback = this.playback) {
    const owner = playback?.progress;
    if (!owner || playback !== this.playback) return;
    const schedule = this.data.schedules.find(s => s.id === owner.id);
    if (!this.canResume(schedule) || this.progressKey(schedule.ids) !== owner.key ||
        !Number.isInteger(playback.index) || playback.index < 0 || playback.index >= schedule.ids.length) {
      playback.progress = null;
      return;
    }
    const position = Math.round(Math.min(604800, Math.max(0, this.position())) * 10) / 10;
    const previous = this.data.scheduleProgress[owner.id];
    if (previous && previous.key === owner.key && previous.index === playback.index &&
        Math.abs(previous.position - position) < 1) return;
    this.progressSavedAt = Date.now();
    try {
      this.save({ scheduleProgress: { ...this.data.scheduleProgress,
        [owner.id]: { key: owner.key, index: playback.index, position } } });
    } catch (error) { console.error(error); }
  }

  clearProgress(playback = this.playback) {
    const owner = playback?.progress;
    if (!owner) return;
    playback.progress = null;
    this.dropProgress(owner.id);
  }

  // Editing a plan keeps its resume point only while the played selection and
  // order stay identical; any other edit leaves nothing stale behind.
  prunedProgress(schedule) {
    const scheduleProgress = { ...this.data.scheduleProgress };
    const entry = scheduleProgress[schedule.id];
    // A plan changed to a single run or to a non-play action loses its point.
    if (entry && !(this.canResume(schedule) &&
        entry.key === this.progressKey(schedule.ids))) delete scheduleProgress[schedule.id];
    return scheduleProgress;
  }

  // Explicit NAS operations (stop, seek while paused, handoff) must release the
  // renderer session, unlike a pause requested on the device itself.
  releaseSession() {
    const session = this.dlnaSession;
    this.dlnaSession = null;
    if (session && this.current === session.controller) session.controller.abort();
  }

  // A naturally finished queue is not a resume point: the next occurrence
  // starts the selection over. Every other stop keeps where it ended.
  stop({ completed = false } = {}) {
    if (completed) this.clearProgress();
    else this.saveProgress();
    this.dlnaSession = null;
    this.current?.abort();
    this.current = undefined;
    this.playback = { state: 'idle' };
  }

  // A handoff to another output must release the renderer session. An ordinary
  // NAS pause keeps a DLNA session when the device supports AVTransport Pause,
  // so the device and the NAS stay in sync and can resume either way.
  pause(handoff = false) {
    const p = this.playback;
    if (p.state === 'paused') {
      if (handoff) {
        this.releaseSession();
        return;
      }
      const session = this.dlnaSession && this.dlnaSession.controller === this.current
        ? this.dlnaSession : null;
      // A new NAS pause during a pending resume cancels that attempt. The
      // renderer is told to stay paused so a later confirmation cannot start
      // sound, and a late ignore result must not re-cast the track.
      if (session?.resuming) {
        // The old attempt is void at once: its Play, confirmation reads and
        // late results must not own the next resume. A tap right after this
        // pause starts a fresh attempt with its own Play instead of being
        // merged onto the cancelled one.
        session.resumeAttempt = null;
        session.resuming = null;
        delete p.resuming;
        session.controls?.pause?.()?.catch?.(error => {
          if (this.dlnaSession !== session || this.current !== session.controller) return;
          this.log('暂停失败 · ' + (error?.message || '设备未响应'));
        });
      }
      return;
    }
    if (!['connecting', 'playing'].includes(p.state)) return;
    const offset = this.position();
    const session = this.dlnaSession && this.dlnaSession.controller === this.current
      ? this.dlnaSession : null;
    // Mutate in place: a retained session keeps reporting into this object.
    Object.assign(p, { state: 'paused', offset });
    this.saveProgress();
    if (handoff) {
      if (session) this.releaseSession();
      else this.current?.abort();
      return;
    }
    if (session && typeof session.controls?.pause === 'function') {
      this.dlnaSession = session;
      session.controls.pause().catch(error => {
        // A controller can live across tracks, so the session must still be the
        // current one before a late pause failure releases anything.
        if (this.dlnaSession !== session || this.current !== session.controller ||
            session.controller.signal.aborted) return;
        this.releaseSession();
        Object.assign(this.playback, { state: 'paused' });
        this.log('暂停失败 · ' + (error?.message || '设备未响应'));
      });
      return;
    }
    this.dlnaSession = null;
    // Bluetooth and DLNA sessions without AVTransport Pause abort here.
    this.current?.abort();
  }

  // Resume a renderer-paused session in place. Playback is only reported after
  // the renderer answers with PLAYING, and a stale session is never addressed.
  resumePaused() {
    const session = this.dlnaSession;
    if (!session || this.current !== session.controller || session.controller.signal.aborted ||
        typeof session.controls?.resume !== 'function') return false;
    // Repeated taps share one attempt: the renderer must not receive a second
    // Play while the first is still waiting for its confirmation.
    if (session.resuming) return true;
    const controller = session.controller;
    const attempt = {};
    const task = session.controls.resume();
    session.resuming = task;
    session.resumeAttempt = attempt;
    // Keep showing the frozen queue, but mark that a resume is being verified
    // so the NAS interface can say so and still let the user cancel it.
    const pending = this.playback;
    if (pending.state === 'paused') pending.resuming = true;
    const clear = () => {
      if (session.resuming === task) session.resuming = null;
      if (session.resumeAttempt === attempt && this.playback === pending) delete pending.resuming;
    };
    task.then(clear, clear);
    task.catch(error => {
      // A newer pause cancels this attempt. Auto-advance also reuses the
      // controller for the next track: only act while this session is still
      // the one the engine is driving and this attempt is still current.
      if (session.resumeAttempt !== attempt) return;
      if (this.dlnaSession !== session || this.current !== controller || controller.signal.aborted) return;
      this.releaseSession();
      const p = this.playback;
      // A renderer that accepted Play but stayed on the same paused track
      // reports where it really stopped; prefer that over the local estimate.
      const position = Number.isFinite(error?.position) ? error.position : (p.offset || 0);
      Object.assign(p, { state: 'paused', offset: position });
      // The saved output was changed while resume was unconfirmed. Keep the
      // queue paused for the user instead of casting to a different device.
      const saved = this.data.speaker;
      if (saved?.type !== 'dlna' || saved.id !== session.output?.id) {
        this.log('播放输出已更改，已保留暂停队列，请重新选择输出后继续');
        return;
      }
      this.log('恢复播放失败 · ' + (error?.message || '设备未响应'));
      // The device may have dropped the URI after stopping; re-cast once at the
      // recorded position and let Seek place it when needed. start() validates
      // synchronously, so contain both the throw and any rejected promise.
      try {
        const cast = this.start(p.ids, null, false, { index: p.index, position,
          speed: this.outputType === 'dlna' ? 1 : p.speed, mode: p.mode, deadline: p.deadline,
          progress: p.progress, recover: true });
        cast?.catch?.(() => {});
      } catch {}
    });
    return true;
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
      // A track id marks the "转到本机接着听" handoff, which must release the
      // DLNA session; an ordinary pause keeps it when the device can pause.
      return this.pause(Boolean(value));
    }
    if (action === 'mode') {
      if (!modes.includes(value)) throw new Error('播放模式无效。');
      p.mode = value;
      return;
    }
    // Cast renderers only play at their native rate. A queue inherited from
    // another output keeps running, but always at 1x.
    const dlna = this.outputType === 'dlna';
    if (action === 'speed' && dlna) throw new Error('DLNA 输出不支持倍速。');
    let { index, speed } = p;
    if (dlna) speed = 1;
    let position = this.position();
    if (action === 'prev' || action === 'next' || action === 'pick') {
      index = action === 'pick' ? p.ids.indexOf(value) : nextIndex(p, action);
      if (index < 0) throw new Error('曲目不在当前队列。');
      position = 0;
    } else if (action === 'seek') {
      if (!Number.isFinite(value) || value < 0 || value > 604800) throw new Error('播放进度无效。');
      if (p.state === 'paused') {
        // Seeking while paused is an explicit NAS operation: drop the renderer
        // session, then resume by re-casting at the new position. A paused run
        // persists the new spot right away, so a crash before resume keeps it.
        this.releaseSession();
        p.offset = value;
        this.saveProgress();
        return;
      }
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
    if (action === 'resume' && this.resumePaused()) return;
    // Track changes, seeks, rate changes and resumes stay inside the plan's own
    // run: the resume point keeps belonging to the same plan.
    void this.start(p.ids, null, false, { index, speed, position, mode: p.mode, deadline: p.deadline,
      progress: p.progress ? { ...p.progress } : null });
  }

  start(ids, minutes = null, sample = false, options = {}) {
    // Preview a connected Bluetooth speaker without changing scheduled output.
    const { speaker, volume } = sample && options.preview ? options.preview : this.data;
    const { index = 0, position = 0, speed = 1, mode = minutes ? 'repeat-all' : 'normal',
      progress = null } = options;
    // Only an internal caller can hand a run its plan ownership; requests never
    // choose which resume point a run reports into.
    const owner = progress && typeof progress.id === 'string' && typeof progress.key === 'string'
      ? { id: progress.id, key: progress.key } : null;
    if (!speaker) throw new Error('请先选择蓝牙或 DLNA 输出设备。');
    const outputType = speaker.type === 'dlna' ? 'dlna' : 'bluetooth';
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 500 || new Set(ids).size !== ids.length ||
        !Number.isInteger(index) || !ids[index] || !speeds.includes(speed) || !modes.includes(mode) ||
        !Number.isFinite(position) || position < 0 || position > 604800) throw new Error('请检查队列、进度和倍速。');
    if (outputType === 'dlna' && speed !== 1) throw new Error('DLNA 输出仅支持原速播放。');
    if (outputType === 'dlna' && sample) throw new Error('DLNA 输出不支持试听。');
    const tracks = ids.map(id => this.files.get(id));
    if (tracks.some(t => !t)) throw new Error('曲目已失效，请刷新曲库后重新选择。');
    this.stop();
    const controller = this.current = new AbortController();
    const { signal } = controller;
    const p = this.playback = { ids: [...ids], index, offset: position, speed, mode, sample,
      deadline: options.deadline || (minutes ? Date.now() + minutes * 60000 : null),
      state: 'connecting', title: tracks[index].title, speaker: speaker.name, outputType, progress: owner };
    // The periodic snapshot interval starts with this run, so a fresh start
    // never writes the state file right away.
    if (owner) this.progressSavedAt = Date.now();
    const perform = async () => {
      let timer;
      try {
        let dlna, renderer;
        if (outputType === 'dlna') {
          dlna = await this.dlnaOutput();
          signal.throwIfAborted();
          renderer = await dlna.connect(speaker.id, signal);
        } else {
          await this.audio.connect(speaker.address, signal);
        }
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
        // Log the start only once the first track is confirmed, so an offline or
        // rejected renderer is never recorded as already playing.
        let announced = false;
        // Only the first track of a recovery start needs the stalled-PLAYING
        // health check; after it ends, later tracks are ordinary playback.
        let recovering = Boolean(options.recover);
        const announce = track => {
          if (announced) return;
          announced = true;
          this.log((sample ? '试听 · ' : '开始播放 · ') + track.title);
        };
        while (!signal.aborted) {
          // DLNA streams straight from the NAS, so each track is resolved from
          // the latest authorized catalog. A revoked queued track is never sent
          // to the renderer; stop with a clear error instead.
          const track = outputType === 'dlna' ? this.files.get(p.ids[p.index]) : tracks[p.index];
          if (!track) throw new Error('曲目已移出曲库，已停止 DLNA 播放。');
          if (outputType === 'dlna') {
            // Only report "playing" once the renderer confirms the stream started.
            Object.assign(p, { state: 'connecting', title: track.title, began: undefined });
            const controls = {};
            if (recovering) controls.recover = true;
            // Pin the device identity: a later saved-output change must never
            // redirect a recovery cast to a different speaker.
            const session = { controller, controls,
              output: { id: speaker.id, address: speaker.address } };
            this.dlnaSession = session;
            try {
              await dlna.play(track, renderer, volume, signal, null, p.offset, 1, (state, seconds) => {
                // A stale session from the previous track shares the controller;
                // never let its late reports touch the current playback.
                if (signal.aborted || this.current !== controller || this.dlnaSession !== session) return;
                // An older callback passes no state, which still means playing.
                if (state === undefined || state === 'playing') {
                  // Repeated PLAYING confirmations must not reset the position or
                  // log another start.
                  if (p.state === 'playing') return;
                  Object.assign(p, { state: 'playing', title: track.title, began: Date.now() });
                  announce(track);
                } else if (state === 'paused') {
                  // Freeze at the renderer's reported progress when it has one;
                  // otherwise use the local estimate. Paused time does not count,
                  // and the session keeps polling.
                  if (Number.isFinite(seconds)) p.offset = seconds;
                  else if (p.state === 'playing') p.offset = this.position();
                  Object.assign(p, { state: 'paused' });
                  this.saveProgress(p);
                }
              }, controls);
            } finally {
              if (this.dlnaSession === session) this.dlnaSession = null;
            }
            recovering = false;
          } else {
            Object.assign(p, { state: 'playing', title: track.title, began: Date.now() });
            announce(track);
            await this.audio.play(track, speaker.address, sample ? Math.min(15, volume) : volume,
              signal, sample ? 5 : null, p.offset, p.speed);
          }
          if (signal.aborted) return;
          if (sample || (p.mode === 'normal' && p.index === tracks.length - 1)) break;
          if (p.mode !== 'normal' && !p.offset && p.began && Date.now() - p.began < 250) throw new Error('音频过短，已停止循环。');
          p.index = p.mode === 'repeat-one' ? p.index : nextIndex(p, 'next');
          p.offset = 0;
          p.began = Date.now();
          this.saveProgress(p);
        }
        if (!signal.aborted) {
          this.stop({ completed: true });
          this.log(sample ? '试听结束' : '播放完毕');
        }
      } catch (error) {
        if (signal.aborted) return;
        // Another source took over the renderer. Keep the queue paused, do not
        // touch their playback and let the user re-cast explicitly.
        if (error?.takeover) {
          const offset = Number.isFinite(error.position) ? error.position : p.offset;
          Object.assign(p, { state: 'paused', offset });
          this.saveProgress(p);
          this.log('设备已切换到其他播放内容，已暂停投放');
          return;
        }
        const failed = { state: 'error', message: error.message, outputType };
        // A failed recovery re-cast keeps the original queue and progress so
        // the user can inspect or retry it instead of losing the session.
        if (options.recover) {
          // Keep the plan ownership too, so a successful retry keeps recording
          // into it. Nothing was written here, so the saved point is untouched.
          Object.assign(failed, { ids: [...p.ids], index: p.index, offset: p.offset,
            speed: p.speed, mode: p.mode, sample: false, deadline: p.deadline,
            title: p.title, speaker: p.speaker, progress: p.progress ?? null });
        }
        this.playback = failed;
        this.log(error.message);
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
    // A low-frequency snapshot keeps a plan's resume point after an unexpected
    // restart without writing the state file on every poll.
    if (this.playback.progress && this.playback.state === 'playing' &&
        now - (this.progressSavedAt || 0) >= 20000) this.saveProgress();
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
        void this.start(p.ids, s.durationMinutes, false, {index:p.index, position:this.position(),
          speed:this.outputType === 'dlna' ? 1 : p.speed, mode:p.mode});
      } else if (isPlayAction(s.action)) {
        // Re-triggering the same plan while its own run is still going must read
        // the live position first. The low-frequency snapshot can be a few
        // seconds behind, and reading it before start() stops the old run would
        // push the fresh run backwards.
        if (this.playback.progress?.id === s.id) this.saveProgress();
        // Resume the plan's own snapshot where it stopped last time; the run's
        // duration and play mode are still recalculated from the plan.
        const owner = this.canResume(s) ? { id: s.id, key: this.progressKey(s.ids) } : null;
        void this.start(s.ids, s.durationMinutes, false, { ...this.progressFor(s), progress: owner });
      }
    } catch (e) { this.log('计划未执行 · ' + e.message); }
  }
}
