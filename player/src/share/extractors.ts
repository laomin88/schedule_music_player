import type { SharePlatform } from './contracts';
import {
  addrUrls, collectContentUrls, extractAssignment, extractJsonLd, isObject, metaContent, normalizeText,
  parseLooseJson, safeParseJson, walkJson, type JsonObject, type JsonValue, type RawWork,
} from './parsing.ts';

interface Extractor {
  matches?(url: URL): boolean;
  getId(url: URL): string | null;
  // Only use an ID for an offline lookup when the URL identifies the whole work.
  localId?(url: URL): string | null;
  parse(html: string, id: string | null, final: URL, input: URL): RawWork | null;
  fallback?(id: string, final: URL, input: URL): string;
}

function object(value: unknown): JsonObject {
  return isObject(value) ? value : {};
}

function objects(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.filter(isObject) : [];
}

function scriptData(html: string, id: string): JsonObject {
  const tag = new RegExp(`<script[^>]+id=["']${id}["'][^>]*>([\\s\\S]*?)</script>`, 'i');
  return object(safeParseJson(html.match(tag)?.[1] ?? null));
}

function assignment(html: string, name: string): JsonObject {
  return object(safeParseJson(extractAssignment(html, 'window.' + name)));
}

function urls(...sources: unknown[]): string[] {
  return sources.flat().flatMap(value => {
    const url = isObject(value) ? value.url ?? value.src : value;
    return typeof url === 'string' && url ? [url] : [];
  });
}

// Only top-level media for the current page. Related items and embed HTML aren't downloads.
function pageMedia(html: string, audioOnly = false): RawWork {
  const kinds = audioOnly ? ['audio'] : ['video', 'audio'];
  const mediaUrls = kinds.flatMap(kind => urls(...[':secure_url', ':url', ''].map(suffix =>
    metaContent(html, 'og:' + kind + suffix))));
  for (const entry of extractJsonLd(html)) {
    if (!isObject(entry)) continue;
    if (entry['@type'] === 'AudioObject' || (!audioOnly && entry['@type'] === 'VideoObject')) {
      mediaUrls.push(...urls(entry.contentUrl));
    }
    if (entry['@type'] === 'PodcastEpisode') mediaUrls.push(...urls(object(entry.associatedMedia).contentUrl));
  }
  return { title: metaContent(html, 'og:title') ?? undefined, mediaUrls };
}

function extractDouyinId(url: URL): string | null {
  const pathId = url.pathname.match(/\/(?:video|note|share\/video|share\/note)\/(\d{6,})/);
  if (pathId) return pathId[1];
  const queryId = url.search.match(/[?&](?:modal_id|aweme_id|item_id)=(\d{6,})/);
  if (queryId) return queryId[1];
  const last = url.pathname.split('/').filter(Boolean).pop();
  if (last && /^\d{6,}$/.test(last)) return last;
  return null;
}

function extractXhsId(url: URL): string | null {
  const pathId = url.pathname.match(
    /\/(?:explore|discovery\/item|item|note)\/([0-9a-fA-F]{16,32})(?:[/?]|$)/,
  );
  if (pathId) return pathId[1].toLowerCase();
  const queryId = url.search.match(/[?&](?:note_id|id)=([0-9a-fA-F]{16,32})/);
  if (queryId) return queryId[1].toLowerCase();
  return null;
}

function isAweme(v: JsonValue): v is JsonObject {
  return (
    isObject(v) &&
    (typeof v.aweme_id === 'string' || typeof v.aweme_id === 'number') &&
    (isObject(v.video) || isObject(v.music) || Array.isArray(v.images))
  );
}

function collectAwemeItems(root: JsonValue): JsonObject[] {
  const byId = new Map<string, JsonObject>();
  walkJson(root, (v) => {
    if (!isObject(v)) return;
    if (Array.isArray(v.item_list)) {
      for (const item of v.item_list) {
        if (isAweme(item)) byId.set(String(item.aweme_id), item);
      }
    }
    if (isAweme(v)) byId.set(String(v.aweme_id), v);
  });
  return [...byId.values()];
}

function pickAweme(items: JsonObject[], id: string | null): JsonObject | null {
  if (id) {
    const hit = items.find((it) => String(it.aweme_id) === id);
    return hit ?? null;
  }
  // 页面内只有当前作品时才直接采用；存在多个且无法按 ID 确认时绝不猜测（防推荐视频）。
  if (items.length === 1) return items[0];
  return null;
}

function parseDouyinWork(html: string, id: string | null): RawWork | null {
  const roots: JsonValue[] = [];

  const routerRaw = extractAssignment(html, 'window._ROUTER_DATA');
  const router = safeParseJson(routerRaw);
  if (router) roots.push(router);

  const renderMatch = html.match(
    /<script[^>]+id=["']RENDER_DATA["'][^>]*>([\s\S]*?)<\/script>/i,
  );
  if (renderMatch) {
    try {
      const decoded = decodeURIComponent(renderMatch[1].trim());
      const render = safeParseJson(decoded);
      if (render) roots.push(render);
    } catch {
      // 某些页面 RENDER_DATA 未编码，退回直接解析。
      const render = safeParseJson(renderMatch[1].trim());
      if (render) roots.push(render);
    }
  }

  for (const root of roots) {
    const item = pickAweme(collectAwemeItems(root), id);
    if (!item) continue;
    const mediaUrls: string[] = [];
    const video = isObject(item.video) ? item.video : {};

    // 多码率按码率降序，优先高画质。
    const bitRates = Array.isArray(video.bit_rate)
      ? [...video.bit_rate].filter(isObject).sort(
          (a, b) => Number(b.bit_rate ?? 0) - Number(a.bit_rate ?? 0),
        )
      : [];
    for (const br of bitRates) addrUrls((br as JsonObject).play_addr, mediaUrls);

    addrUrls(video.play_addr, mediaUrls);
    addrUrls(video.play_addr_h264, mediaUrls);
    addrUrls(video.download_addr, mediaUrls);

    // 音频回退：作品背景音乐 / 原声（部分页面仅在此给出可播放地址）。
    const music = isObject(item.music) ? item.music : {};
    if (Array.isArray(music.play_url)) {
      for (const u of music.play_url) if (typeof u === 'string') mediaUrls.push(u);
    }
    addrUrls(music.play_url, mediaUrls);

    const images = Array.isArray(item.images) ? item.images : [];
    const imagePost = images.length > 0 && mediaUrls.length === 0;

    const author = isObject(item.author) ? normalizeText(item.author.nickname) : undefined;
    const title = normalizeText(item.desc) ?? normalizeText(item.aweme_title);

    return {
      id: String(item.aweme_id),
      title,
      author,
      mediaUrls,
      imagePost,
    };
  }

  // OG / JSON-LD 兜底（部分分享页只暴露 og:video）。
  const ogVideo =
    metaContent(html, 'og:video:secure_url') ??
    metaContent(html, 'og:video:url') ??
    metaContent(html, 'og:video') ?? metaContent(html, 'og:audio') ??
    metaContent(html, 'twitter:player:stream');
  const ldUrls = extractJsonLd(html).flatMap((root) => collectContentUrls(root));
  const mediaUrls = [...(ogVideo ? [ogVideo] : []), ...ldUrls];
  if (mediaUrls.length > 0) {
    return { id: id ?? undefined, title: metaContent(html, 'og:title') ?? undefined, mediaUrls };
  }
  return null;
}

function findXhsNote(root: JsonValue, id: string | null): JsonObject | null {
  const maps: JsonObject[] = [];
  walkJson(root, (v) => {
    if (isObject(v) && isObject(v.noteDetailMap)) maps.push(v.noteDetailMap);
  });
  for (const detailMap of maps) {
    for (const [key, entry] of Object.entries(detailMap)) {
      if (id && key.toLowerCase() !== id) continue;
      if (!isObject(entry)) continue;
      const note = isObject(entry.note) ? entry.note : entry;
      const noteId = String(note.noteId ?? note.id ?? key).toLowerCase();
      if (id && noteId !== id) continue;
      if (isXhsNote(note)) return note;
    }
  }
  // 旧版 / 其它内联结构：深搜当前笔记对象。
  let found: JsonObject | null = null;
  walkJson(root, (v) => {
    if (found || !isXhsNote(v)) return;
    if (id) {
      const noteId = String(v.noteId ?? v.id ?? '').toLowerCase();
      if (noteId === id) found = v;
    } else {
      found = v;
    }
  });
  return found;
}

function isXhsNote(v: JsonValue): v is JsonObject {
  if (!isObject(v)) return false;
  const hasVideo = isObject(v.video) && (isObject(v.video.media) || isObject(v.video.stream));
  return hasVideo || Array.isArray(v.imageList) || isObject(v.audio);
}

function xhsStreamUrls(note: JsonObject): string[] {
  const urls: string[] = [];
  const video = isObject(note.video) ? note.video : {};
  const media = isObject(video.media) ? video.media : {};
  const stream = isObject(media.stream) ? media.stream : isObject(video.stream) ? video.stream : {};
  // h264 兼容性最好，优先；其余编码作为补充候选。
  for (const codec of ['h264', 'av1', 'h265']) {
    const variants = stream[codec];
    if (!Array.isArray(variants)) continue;
    for (const variant of variants) {
      if (!isObject(variant)) continue;
      if (typeof variant.masterUrl === 'string') urls.push(variant.masterUrl);
      if (Array.isArray(variant.backupUrls)) {
        for (const u of variant.backupUrls) if (typeof u === 'string') urls.push(u);
      }
    }
  }
  // 兼容个别结构直接给出的 media.url / url_list。
  addrUrls(media.url, urls);
  addrUrls(video.url, urls);
  if (isObject(note.audio)) addrUrls(note.audio.url ?? note.audio.playUrl, urls);
  return urls;
}

function parseXhsWork(html: string, id: string | null): RawWork | null {
  for (const marker of ['window.__INITIAL_STATE__', 'window.__SETUP_SERVER_STATE__']) {
    const stateRaw = extractAssignment(html, marker);
    if (!stateRaw) continue;
    let state: JsonValue | null = null;
    try {
      state = parseLooseJson(stateRaw);
    } catch {
      state = null;
    }
    if (state) {
      const note = findXhsNote(state, id);
      if (note) {
        const mediaUrls = xhsStreamUrls(note);
        const imageList = Array.isArray(note.imageList) ? note.imageList : [];
        const imagePost = imageList.length > 0 && mediaUrls.length === 0;
        const user = isObject(note.user) ? note.user : {};
        const title =
          normalizeText(note.title) ??
          normalizeText(note.desc) ??
          undefined;
        return {
          id: id ?? (typeof note.noteId === 'string' ? note.noteId : typeof note.id === 'string' ? note.id : undefined),
          title,
          author: normalizeText(user.nickname) ?? normalizeText(user.nickName),
          mediaUrls,
          imagePost,
        };
      }
    }
  }

  const ogVideo =
    metaContent(html, 'og:video:secure_url') ??
    metaContent(html, 'og:video:url') ??
    metaContent(html, 'og:video') ?? metaContent(html, 'og:audio');
  const ldUrls = extractJsonLd(html).flatMap((item) => collectContentUrls(item));
  const mediaUrls = [...(ogVideo ? [ogVideo] : []), ...ldUrls];
  if (mediaUrls.length > 0) {
    return {
      id: id ?? undefined,
      title: metaContent(html, 'og:title') ?? metaContent(html, 'og:description') ?? undefined,
      mediaUrls,
    };
  }
  return null;
}

function biliId(url: URL) {
  return url.pathname.match(/^\/video\/(BV[\da-zA-Z]{10}|av\d+)\/?$/)?.[1] ?? null;
}

function partNumber(input: URL, final: URL) {
  return Number(input.searchParams.get('p') ?? final.searchParams.get('p') ?? 1);
}

function biliWorkId(id: string, part: number) {
  return id + (part > 1 ? ':p' + part : '');
}

const bilibili: Extractor = {
  matches: url => !!biliId(url) || /^(?:www\.)?(?:b23\.tv|bili2233\.cn)$/.test(url.hostname),
  getId: biliId,
  localId(url) {
    const id = biliId(url);
    const part = partNumber(url, url);
    return id && Number.isSafeInteger(part) && part > 0 ? biliWorkId(id, part) : null;
  },
  fallback: (id, final, input) => `https://m.bilibili.com/video/${id}?p=${partNumber(input, final)}`,
  parse(html, id, final, input) {
    if (!id) return null;
    const state = assignment(html, '__INITIAL_STATE__');
    const video = object(state.video);
    const view = object(video.viewInfo ?? state.videoData);
    const bvid = normalizeText(view.bvid ?? video.bvid)?.match(/^BV[\da-zA-Z]{10}$/)?.[0];
    const aid = view.aid ?? video.avid;
    if (id.startsWith('BV') ? bvid && bvid !== id : aid && 'av' + aid !== id) return null;
    const part = partNumber(input, final);
    if (!Number.isSafeInteger(part) || part < 1) return null;
    const pages = objects(view.pages);
    const current = pages.find(page => page.page === part);
    if ((pages.length && !current) || Number(video.p ?? state.p ?? final.searchParams.get('p') ?? 1) !== part) return null;
    // On mobile viewInfo.cid stays on P1. video.p selects the actual playUrlInfo.
    if (!video.p && current && view.cid && current.cid !== view.cid) return null;

    const play = object(assignment(html, '__playinfo__').data);
    if (play.is_preview || play.isPreview) return { restricted: true, mediaUrls: [] };
    const segments = objects(video.playUrlInfo ?? play.durl);
    // durl entries are consecutive segments, not alternative encodes. DASH video has no sound.
    const mediaUrls: string[] = [];
    if (segments.length === 1) mediaUrls.push(...urls(segments[0].url, segments[0].backup_url, segments[0].backupUrl));
    const audio = objects(object(play.dash).audio).sort((a, b) => Number(b.bandwidth) - Number(a.bandwidth));
    for (const stream of audio) mediaUrls.push(...urls(stream.baseUrl, stream.base_url, stream.backupUrl, stream.backup_url));
    const title = normalizeText(view.title) ?? metaContent(html, 'og:title');
    const subtitle = pages.length > 1 ? normalizeText(current?.part) : undefined;
    return {
      id: biliWorkId(bvid || id, part),
      title: [title, subtitle].filter(Boolean).join(' · '),
      author: normalizeText(object(view.owner).name),
      mediaUrls: mediaUrls.length ? mediaUrls : pageMedia(html).mediaUrls,
    };
  },
};

function kuaishouId(url: URL) {
  return url.pathname.match(/^\/(?:short-video|(?:fw\/)?photo)\/([\w-]+)\/?$/)?.[1]
    ?? url.searchParams.get('photoId')?.match(/^[\w-]+$/)?.[0] ?? null;
}

function photoId(photo: JsonObject) {
  // The mobile page's numeric photoId is internal and may even exceed JS precision.
  const shared = typeof photo.share_info === 'string' && new URLSearchParams(photo.share_info).get('photoId');
  return shared || normalizeText(photo.id) || normalizeText(photo.photoId);
}

const kuaishou: Extractor = {
  matches: url => !!kuaishouId(url) || url.hostname === 'v.kuaishou.com' || /^\/f\//.test(url.pathname),
  getId: kuaishouId,
  fallback: id => 'https://v.m.chenzhongtech.com/fw/photo/' + id,
  parse(html, id) {
    if (!id) return null;
    const states = [assignment(html, 'INIT_STATE'), assignment(html, '__APOLLO_STATE__')];
    const photos: JsonObject[] = [];
    for (const state of states) {
      for (const entry of [state, ...Object.values(state).filter(isObject)]) {
        if (isObject(entry.photo)) photos.push(entry.photo);
        if (entry.__typename === 'VisionVideoDetailPhoto') photos.push(entry);
      }
    }
    const photo = photos.find(p => photoId(p) === id) ?? (photos.length === 1 && !photoId(photos[0]) ? photos[0] : null);
    if (!photo) return photos.length ? null : pageMedia(html);
    const manifest = typeof photo.manifest === 'string' ? safeParseJson(photo.manifest) : photo.manifest;
    const variants = objects(object(manifest).adaptationSet).flatMap(group => objects(group.representation))
      .filter(row => !row.mute && !row.hidden)
      .sort((a, b) => Number(b.videoCodec === 'avc') - Number(a.videoCodec === 'avc')
        || Number(b.avgBitrate) - Number(a.avgBitrate));
    const mediaUrls = variants.flatMap(row => urls(row.url, row.backupUrl));
    mediaUrls.push(...urls(photo.mainMvUrls, photo.photoUrl, photo.playUrl));
    return {
      title: normalizeText(photo.caption), author: normalizeText(photo.userName ?? object(photo.user).name),
      mediaUrls, imagePost: !mediaUrls.length && !!(photo.singlePicture || object(photo.ext_params).atlas),
    };
  },
};

function tiktokId(url: URL) {
  return url.pathname.match(/^\/(?:(?:@[^/]*|share)\/video|video|embed)\/(\d+)\/?$/)?.[1] ?? null;
}

const tiktok: Extractor = {
  matches: url => !!tiktokId(url) || /^(vm|vt)\.tiktok\.com$/.test(url.hostname) || url.pathname.startsWith('/t/'),
  getId: tiktokId,
  parse(html, id) {
    const scope = object(scriptData(html, '__UNIVERSAL_DATA_FOR_REHYDRATION__').__DEFAULT_SCOPE__);
    const detail = object(scope['webapp.video-detail']);
    const items = object(scriptData(html, 'SIGI_STATE').ItemModule);
    const item = object(object(detail.itemInfo).itemStruct ?? (id && items[id]));
    const itemId = normalizeText(item.id)?.match(/^\d+$/)?.[0];
    if (!itemId) return id && !Object.keys(items).length ? pageMedia(html) : null;
    if (id && id !== itemId) return null;
    if (item.privateItem === true || item.secret === true) return { restricted: true, mediaUrls: [] };
    const video = object(item.video);
    const mediaUrls = objects(video.bitrateInfo)
      .sort((a, b) => Number(b.Bitrate) - Number(a.Bitrate))
      .flatMap(br => urls(object(br.PlayAddr).UrlList));
    mediaUrls.push(...urls(video.playAddr, video.downloadAddr, object(video.download).url));
    return {
      id: itemId, title: normalizeText(item.desc),
      author: normalizeText(object(item.author).nickname ?? item.author),
      mediaUrls, imagePost: !mediaUrls.length && !!item.imagePost,
    };
  },
};

function episodeId(url: URL) {
  return url.pathname.match(/^\/episode\/([a-f\d]{24})\/?$/i)?.[1].toLowerCase() ?? null;
}

const xiaoyuzhou: Extractor = {
  matches: url => !!episodeId(url),
  getId: episodeId,
  parse(html, id) {
    const props = object(scriptData(html, '__NEXT_DATA__').props);
    const episode = object(object(props.pageProps).episode);
    if (episode.eid && episode.eid !== id) return null;
    const source = object(object(episode.media).source);
    if (episode.isPrivateMedia || (episode.payType && episode.payType !== 'FREE') || (source.mode && source.mode !== 'PUBLIC')) {
      return { restricted: true, mediaUrls: [] };
    }
    const fallback = pageMedia(html, true);
    return {
      title: normalizeText(episode.title) ?? fallback.title, author: normalizeText(object(episode.podcast).title),
      mediaUrls: urls(source.url, object(episode.enclosure).url, fallback.mediaUrls),
    };
  },
};

function songId(url: URL) {
  return /^\/(?:m\/)?song\/?$/.test(url.pathname) ? url.searchParams.get('id')?.match(/^\d+$/)?.[0] ?? null : null;
}

const netease: Extractor = {
  matches: url => !!songId(url) || url.hostname === '163cn.tv',
  getId: songId,
  parse(html, id) {
    if (!id) return null;
    const song = object(assignment(html, 'REDUX_STATE').Song);
    if (song.id && String(song.id) !== id) return null;
    if (Number(song.fee) === 1 || Number(song.fee) === 4 || Number(song.st) < 0) return { restricted: true, mediaUrls: [] };
    const title = normalizeText(song.name) ?? metaContent(html, 'og:title')?.replace(/ - 单曲 - 网易云音乐$/, '');
    if (!title) return null;
    return {
      title, author: objects(song.ar).map(a => normalizeText(a.name)).filter(Boolean).join(' / '),
      mediaUrls: ['https://music.163.com/song/media/outer/url?id=' + id + '.mp3'],
    };
  },
};

export const extractors: Record<SharePlatform, Extractor> = {
  douyin: {
    getId: extractDouyinId, parse: parseDouyinWork,
    fallback: id => `https://www.iesdouyin.com/share/video/${id}/`,
  },
  xiaohongshu: {
    getId: extractXhsId, parse: parseXhsWork,
    fallback(id, final, input) {
      const token = final.searchParams.get('xsec_token') ?? input.searchParams.get('xsec_token');
      const params = new URLSearchParams();
      if (token) params.set('xsec_token', token);
      params.set('xsec_source', 'pc_share');
      return `https://www.xiaohongshu.com/explore/${id}?${params}`;
    },
  },
  bilibili, kuaishou, tiktok, xiaoyuzhou, netease,
};
