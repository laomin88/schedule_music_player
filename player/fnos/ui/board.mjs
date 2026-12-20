import { MAX_PLAYLIST_ITEMS } from '../../src/playlists';

// The NAS board only ever describes NAS-owned data. These helpers take the NAS
// library and NAS playback state, never the local player, so a local track or
// local playlist can never leak into a NAS action or a sample.
export function nasPlaylists(library, available) {
  return (library?.playlists ?? []).map(list => {
    const ids = list.ids ?? [];
    const reason = !ids.length ? '空歌单' : ids.length > MAX_PLAYLIST_ITEMS ? '超过 500 首' :
      ids.some(id => !available.has(id)) ? '含失效曲目' : '';
    return { ...list, ids, source: 'NAS', key: 'NAS' + list.id, reason };
  });
}

// Bluetooth sampling uses the NAS queue's current track, or the first NAS
// catalog track when the NAS queue is idle or no longer matches the catalog.
export function sampleTrackFor(available, playback, tracks) {
  return available.get(playback?.ids?.[playback.index]) ?? tracks[0];
}
