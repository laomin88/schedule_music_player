const targetSeconds = 10;
const maxWaitMs = 5000;

// Keep the browser's Range reader and decoder. Only count uninterrupted media
// from the playhead, since a seek can leave several disjoint ranges.
export function needsNasBuffer(media: HTMLMediaElement) {
  if (media.error || media.ended) return false;
  // Some mobile browsers suspend preloading until play() is called.
  if (!media.seeking && media.networkState === media.NETWORK_IDLE) return false;
  const { buffered, currentTime, duration, playbackRate } = media;
  for (let i = 0; i < buffered.length; i++) {
    const end = buffered.end(i);
    if (buffered.start(i) > currentTime || end <= currentTime) continue;
    // Container and decoded durations can differ by a few audio frames.
    if (end >= duration - 0.05) return false;
    return end - currentTime < targetSeconds * playbackRate;
  }
  return true;
}

export function waitForNasBuffer(media: HTMLMediaElement, signal: AbortSignal) {
  return new Promise<boolean>(resolve => {
    const events = ["progress", "canplay", "seeked", "ratechange", "suspend"];
    const finish = (ready: boolean) => {
      clearTimeout(timeout);
      for (const event of events) media.removeEventListener(event, check);
      media.removeEventListener("error", cancel);
      signal.removeEventListener("abort", cancel);
      resolve(ready);
    };
    const cancel = () => finish(false);
    const check = () => {
      if (signal.aborted || media.error) cancel();
      else if (!needsNasBuffer(media)) finish(true);
    };
    // Bound the extra startup delay even when the browser stops reporting progress.
    const timeout = setTimeout(() => finish(!signal.aborted && !media.error), maxWaitMs);
    for (const event of events) media.addEventListener(event, check);
    media.addEventListener("error", cancel);
    signal.addEventListener("abort", cancel);
    check();
  });
}
