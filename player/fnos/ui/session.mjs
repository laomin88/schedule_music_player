// The top "本机播放 / NAS 后台" control only changes which interface is shown.
// It deliberately has no access to either player: switching must never pause,
// resume, skip, copy or replace a local queue or the NAS queue, and must never
// call a playback control route. Both sides keep playing independently.
export function switchTarget(remote, { background, setBackground, close }) {
  if (remote === background) return false;
  close?.();
  setBackground(remote);
  return true;
}
