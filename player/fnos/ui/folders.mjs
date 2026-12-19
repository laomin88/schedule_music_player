// Keep the server root identity separate from what we display. Different volumes can
// contain folders with the same name, and "Music/Pop" must not include "Music/Pop2".
export function inside(track, option) {
  return (track.rootId || '') === option.rootId &&
    (track.folder === option.label || track.folder.startsWith(option.label + '/'));
}

export function folderOptions({folders = [], tracks}) {
  const result = new Map();
  function add(rootId, label, count) {
    const key = rootId + ':' + label;
    const folder = result.get(key) || {key, rootId, label, count:0};
    folder.count += count;
    result.set(key, folder);
  }
  for (const {id, name} of folders) add(id, name, 0);
  for (const track of tracks) {
    let label = '';
    for (const part of track.folder.split('/')) {
      label += (label ? '/' : '') + part;
      add(track.rootId || '', label, 1);
    }
  }
  const collator = new Intl.Collator('zh-CN', {numeric:true});
  return [...result.values()].sort((a,b) => Number(!a.rootId)-Number(!b.rootId) || collator.compare(a.label,b.label));
}
