// 抖音 / 小红书分享文本解析器（纯 TypeScript，无 DOM / 网络依赖）。
//
// 职责：
//  1. 从完整中英文分享文本中提取链接（保留 xsec_token 等参数，识别短链/长链，防假域名）；
//  2. 通过注入的 fetchPage 取页面（短链展开、跟随重定向由调用方完成，Page.url 为最终 URL）；
//  3. 解析页面内联数据（抖音 _ROUTER_DATA / RENDER_DATA、小红书 __INITIAL_STATE__）、
//     结构化数据与 OG 元标签，绝不 eval / new Function；
//  4. 只选取当前作品，产出按优先级排序的媒体候选（多码率 / 多 CDN / 音频回退）。
//
// 候选的逐跳域名、端口、重定向、大小与可播放性校验，以及候选回退，由原生插件 / client.ts 统一实现。

import type { Candidate, Meta, Page } from './contracts';

export type SharePlatform = 'douyin' | 'xiaohongshu';

/** 解析失败类别，便于 client 区分“明确丢弃”与“可重试”。 */
export type ShareResolveErrorCode =
  | 'NO_LINK'
  | 'UNSUPPORTED_PLATFORM'
  | 'RESTRICTED'
  | 'NOT_FOUND'
  | 'IMAGE_POST'
  | 'NO_MEDIA';

export class ShareResolveError extends Error {
  readonly code: ShareResolveErrorCode;
  constructor(message: string, code: ShareResolveErrorCode) {
    super(message);
    this.name = 'ShareResolveError';
    this.code = code;
  }
}

const MESSAGES: Record<ShareResolveErrorCode, string> = {
  NO_LINK: '没有识别到抖音或小红书分享链接，请复制完整的分享文本后重试。',
  UNSUPPORTED_PLATFORM: '仅支持抖音和小红书的分享链接。',
  RESTRICTED: '该作品需要登录、存在访问验证或已被限制，暂时无法解析；请在官方 App 或浏览器中确认可公开访问后再试。',
  NOT_FOUND: '没有找到对应的作品，链接可能已失效或作品已删除。',
  IMAGE_POST: '这是图文作品，暂不支持导入图片；请分享视频或音频作品。',
  NO_MEDIA: '没有在该作品中找到可下载的视频或音频资源，可能已被删除或限制。',
};

function fail(code: ShareResolveErrorCode, detail?: string): never {
  throw new ShareResolveError(detail ? `${MESSAGES[code]}（${detail}）` : MESSAGES[code], code);
}

// ---- 域名白名单（与原生插件、client 保持一致；后缀匹配，杜绝 douyin.com.evil.com 这类假域名）----

/** 分享页 / 短链域名。 */
export const PAGE_HOST_SUFFIXES: Record<SharePlatform, readonly string[]> = {
  douyin: ['douyin.com', 'iesdouyin.com'],
  xiaohongshu: ['xhslink.com', 'xiaohongshu.com'],
};

/** 媒体 / 媒体网关可信域名后缀（含字节、小红书 CDN 与 playwm 跳转网关）。 */
export const MEDIA_HOST_SUFFIXES: readonly string[] = [
  // 抖音 / 字节系
  'douyinvod.com',
  'douyin.com',
  'douyinpic.com',
  'iesdouyin.com',
  'bytecdn.cn',
  'byteimg.com',
  'bytevcloud.com',
  'douyinstatic.com',
  'snssdk.com',
  'amemv.com',
  'pstatp.com',
  'ibytedtos.com',
  'bytedance.net',
  // 小红书
  'xhscdn.com',
  'xhscdn.net',
  'xiaohongshu.com',
  'xhslink.com',
  'sns-img.com',
];

export function hostMatchesSuffix(hostname: string, suffixes: readonly string[]): boolean {
  const host = hostname.toLowerCase();
  return suffixes.some((s) => host === s || host.endsWith(`.${s}`));
}

/** 判断媒体 URL 是否为可信 HTTPS 地址；已知平台的 http 链接升级为 https。 */
export function isAllowedMediaUrl(raw: string): boolean {
  return sanitizeMediaUrl(raw) !== null;
}

function sanitizeMediaUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || /[\s<>"'\\]/.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol === 'http:') {
    // 已知平台域名允许 http -> https 升级；其余 http 一律拒绝。
    if (!hostMatchesSuffix(url.hostname, MEDIA_HOST_SUFFIXES)) return null;
    url.protocol = 'https:';
  } else if (url.protocol !== 'https:') {
    return null;
  }
  if (!hostMatchesSuffix(url.hostname, MEDIA_HOST_SUFFIXES)) return null;
  return url.toString();
}

// ---- 分享文本 / URL 提取 ----

const URL_IN_TEXT_RE =
  /https?:\/\/[^\s<>"'`\\]+|(?:[a-z0-9-]+\.)?(?:douyin\.com|iesdouyin\.com|xhslink\.com|xiaohongshu\.com)\/[^\s<>"'`\\，。！？；：、）】》」』…]+/i;

const TRAILING_PUNCT_RE = /[.,!?;:)\]}'"’”」』》）】。，！？；：、…~～·]+$/;

/**
 * 从任意分享文本中提取第一个链接，去除尾部标点。
 * 保留 query（含 xsec_token 等签名参数）与 hash 之外的原始路径。
 * 支持带协议的长 / 短链，以及省略协议的 v.douyin.com、xhslink.com 短链。
 */
export function extractShareUrl(text: string): string | null {
  if (typeof text !== 'string' || !text) return null;
  const match = text.match(URL_IN_TEXT_RE);
  if (!match) return null;
  let url = match[0].replace(TRAILING_PUNCT_RE, '');
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  return url || null;
}

function detectPlatform(hostname: string): SharePlatform | null {
  if (hostMatchesSuffix(hostname, PAGE_HOST_SUFFIXES.douyin)) return 'douyin';
  if (hostMatchesSuffix(hostname, PAGE_HOST_SUFFIXES.xiaohongshu)) return 'xiaohongshu';
  return null;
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

// ---- 宽松 JSON 提取（只做语法解析，绝不执行）----

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
type JsonObject = { [key: string]: JsonValue };

function isObject(v: unknown): v is JsonObject {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 从 start（必须是 { 或 [）开始做字符串感知的括号配平，返回完整 JSON 文本。 */
function matchBalanced(text: string, start: number): string | null {
  const open = text[start];
  if (open !== '{' && open !== '[') return null;
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
    } else if (c === '{' || c === '[') {
      depth += 1;
    } else if (c === '}' || c === ']') {
      depth -= 1;
      if (depth === 0) {
        if (c !== close) return null;
        return text.slice(start, i + 1);
      }
    }
  }
  return null;
}

/** 提取 `name = {...}` 形式的内联对象。 */
function extractAssignment(html: string, marker: string): string | null {
  const at = html.indexOf(marker);
  if (at < 0) return null;
  const eq = html.indexOf('=', at + marker.length);
  if (eq < 0 || eq - at > marker.length + 4) return null;
  let p = eq + 1;
  while (p < html.length && /\s/.test(html[p])) p += 1;
  return matchBalanced(html, p);
}

/** 解析小红书 __INITIAL_STATE__：其中可能含裸 undefined，字符串外的 undefined 统一视为 null。 */
function parseLooseJson(raw: string): JsonValue {
  let normalized = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw[i];
    if (inString) {
      normalized += c;
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      normalized += c;
    } else if (raw.startsWith('undefined', i)) {
      normalized += 'null';
      i += 'undefined'.length - 1;
    } else {
      normalized += c;
    }
  }
  return JSON.parse(normalized) as JsonValue;
}

function safeParseJson(raw: string | null): JsonValue | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as JsonValue;
  } catch {
    return null;
  }
}

function walkJson(value: JsonValue, visit: (v: JsonValue) => void): void {
  visit(value);
  if (Array.isArray(value)) {
    for (const item of value) walkJson(item, visit);
  } else if (isObject(value)) {
    for (const child of Object.values(value)) walkJson(child, visit);
  }
}

// ---- HTML meta / JSON-LD ----

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}

function metaContent(html: string, key: string): string | null {
  const pattern = new RegExp(
    `<meta[^>]+(?:property|name)=["']${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["'][^>]*>`,
    'gi',
  );
  const tag = html.match(pattern)?.[0];
  if (!tag) return null;
  const content = tag.match(/content=["']([^"']*)["']/i)?.[1];
  return content ? decodeHtmlEntities(content.trim()) : null;
}

function extractJsonLd(html: string): JsonValue[] {
  const blocks = [...html.matchAll(
    /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
  )];
  const out: JsonValue[] = [];
  for (const block of blocks) {
    const parsed = safeParseJson(block[1].trim());
    if (parsed) out.push(parsed);
  }
  return out;
}

function collectContentUrls(root: JsonValue, acc: string[] = []): string[] {
  walkJson(root, (v) => {
    if (isObject(v) && typeof v.contentUrl === 'string') acc.push(v.contentUrl);
  });
  return acc;
}

function normalizeText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/\s+/g, ' ').trim();
  return text || undefined;
}

// ---- 中间提取结果 ----

interface RawWork {
  id?: string;
  title?: string;
  author?: string;
  mediaUrls: string[];
  imagePost?: boolean;
}

function addrUrls(addr: unknown, out: string[]): void {
  if (typeof addr === 'string') {
    out.push(addr);
    return;
  }
  if (!isObject(addr)) return;
  if (Array.isArray(addr.url_list)) {
    for (const u of addr.url_list) if (typeof u === 'string') out.push(u);
  }
  if (typeof addr.url === 'string') out.push(addr.url);
}

function isAweme(v: JsonValue): v is JsonObject {
  return (
    isObject(v) &&
    (typeof v.aweme_id === 'string' || typeof v.aweme_id === 'number') &&
    (isObject(v.video) || Array.isArray(v.images))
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
    if (hit) return hit;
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
    metaContent(html, 'og:video') ??
    metaContent(html, 'twitter:player:stream');
  const ldUrls = extractJsonLd(html).flatMap((root) => collectContentUrls(root));
  const mediaUrls = [...(ogVideo ? [ogVideo] : []), ...ldUrls];
  if (mediaUrls.length > 0) {
    return { id: id ?? undefined, title: metaContent(html, 'og:title') ?? undefined, mediaUrls };
  }
  return null;
}

function findXhsNote(root: JsonValue, id: string | null): JsonObject | null {
  let detailMap: JsonObject | null = null;
  walkJson(root, (v) => {
    if (isObject(v) && isObject(v.noteDetailMap)) detailMap = v.noteDetailMap;
  });
  if (detailMap) {
    if (id && isObject(detailMap[id])) {
      const entry = detailMap[id] as JsonObject;
      if (isObject(entry.note)) return entry.note;
    }
    for (const key of Object.keys(detailMap)) {
      const entry = detailMap[key] as JsonObject;
      if (isObject(entry.note)) return entry.note;
      if (isXhsNote(entry)) return entry;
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
  return hasVideo || Array.isArray(v.imageList) || typeof v.title === 'string';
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
  return urls;
}

function parseXhsWork(html: string, id: string | null): RawWork | null {
  const stateRaw = extractAssignment(html, 'window.__INITIAL_STATE__');
  if (stateRaw) {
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
    metaContent(html, 'og:video');
  const ldUrls = extractJsonLd(html).flatMap((root) => collectContentUrls(root));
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

// ---- 限制 / 失效页面识别（仅在未解析到作品后使用，避免误判含“登录”字样的正常页）----

function detectBlocked(html: string, platform: SharePlatform): ShareResolveErrorCode | null {
  const strongVerify =
    /验证码|安全验证|滑块|访问过于频繁|操作频繁|请稍后再试|captcha|sec_?verify|\/404\/sec_|xhs_sec_server|verify\/?\?/i;
  const loginRequired = /登录后(?:即可|查看|继续)|请先登录|登录后观看|loginRequired/i;
  const gone =
    platform === 'douyin'
      ? /作品不存在|视频不见了|作品已删除|内容不存在|aweme.*not.*exist/i
      : /笔记不存在|笔记已删除|内容无法查看|页面不见了|notFoundPage/i;

  if (gone.test(html)) return 'NOT_FOUND';
  if (strongVerify.test(html)) return 'RESTRICTED';
  if (loginRequired.test(html)) return 'RESTRICTED';
  return null;
}

function buildCandidates(urls: string[], referer: string): Candidate[] {
  const seen = new Set<string>();
  const candidates: Candidate[] = [];
  for (const raw of urls) {
    const safe = sanitizeMediaUrl(raw);
    if (!safe || seen.has(safe)) continue;
    seen.add(safe);
    candidates.push({ url: safe, referer });
  }
  return candidates;
}

function mobileShareUrl(platform: SharePlatform, id: string, token: string | null): string {
  if (platform === 'douyin') {
    const base = `https://www.iesdouyin.com/share/video/${id}`;
    return token ? `${base}?xsec_token=${encodeURIComponent(token)}` : base;
  }
  const base = `https://www.xiaohongshu.com/explore/${id}`;
  const params = new URLSearchParams();
  if (token) params.set('xsec_token', token);
  params.set('xsec_source', 'pc_share');
  return `${base}?${params.toString()}`;
}

// ---- 主入口 ----

export type ResolvedShare = Meta & { candidates: Candidate[] };

/**
 * 解析分享文本。fetchPage 负责抓取并跟随重定向，返回最终 URL 与 HTML。
 * 仅做一次平台解析；当首屏缺少内联数据但已知作品 ID 时，访问一次公开移动分享页兜底。
 */
export async function resolveShare(
  text: string,
  fetchPage: (url: string) => Promise<Page>,
): Promise<ResolvedShare> {
  const rawUrl = extractShareUrl(text);
  if (!rawUrl) fail('NO_LINK');

  let inputUrl: URL;
  try {
    inputUrl = new URL(rawUrl);
  } catch {
    fail('NO_LINK');
  }

  let platform = detectPlatform(inputUrl.hostname);
  let id =
    (platform === 'douyin' ? extractDouyinId(inputUrl) : platform === 'xiaohongshu' ? extractXhsId(inputUrl) : null);
  let token = inputUrl.searchParams.get('xsec_token');

  const first = await fetchPage(rawUrl);
  const finalHref = first?.url || rawUrl;
  let finalUrl: URL;
  try {
    finalUrl = new URL(finalHref);
  } catch {
    finalUrl = inputUrl;
  }

  platform ??= detectPlatform(finalUrl.hostname);
  if (!platform) fail('UNSUPPORTED_PLATFORM');

  const finalId =
    platform === 'douyin' ? extractDouyinId(finalUrl) : extractXhsId(finalUrl);
  id ??= finalId;
  token ??= finalUrl.searchParams.get('xsec_token');
  // 短链落地页可能把签名放在最终 URL；合并两侧 token。
  if (!token) token = inputUrl.searchParams.get('xsec_token');

  let work =
    platform === 'douyin'
      ? parseDouyinWork(first.html ?? '', id)
      : parseXhsWork(first.html ?? '', id);
  let referer = `${finalUrl.origin}/`;

  // 图文作品在首屏即可确认，无需再请求移动页。
  if (work?.imagePost) fail('IMAGE_POST');

  // 兜底：已知作品 ID 但首屏没有内联数据（常见于 www.douyin.com 桌面壳 / 风控壳），
  // 访问一次公开移动分享页。
  if ((!work || work.mediaUrls.length === 0) && id) {
    const mobileUrl = mobileShareUrl(platform, id, token);
    const alreadyMobile =
      platform === 'douyin'
        ? /iesdouyin\.com\/share\/(video|note)\//.test(finalUrl.href)
        : /xiaohongshu\.com\/(explore|discovery\/item|note)\//.test(finalUrl.href);
    if (!alreadyMobile || finalUrl.href !== mobileUrl) {
      const second = await fetchPage(mobileUrl);
      let secondUrl: URL;
      try {
        secondUrl = new URL(second?.url || mobileUrl);
      } catch {
        secondUrl = new URL(mobileUrl);
      }
      const secondWork =
        platform === 'douyin'
          ? parseDouyinWork(second.html ?? '', id)
          : parseXhsWork(second.html ?? '', id);
      if (secondWork) {
        work = secondWork;
        referer = `${secondUrl.origin}/`;
      }
    }
  }

  if (work?.imagePost) fail('IMAGE_POST');

  const candidates = buildCandidates(work?.mediaUrls ?? [], referer);

  if (candidates.length === 0) {
    const blocked = detectBlocked(first.html ?? '', platform);
    if (blocked) fail(blocked);
    if (work && work.id && /不存在|删除/.test(work.title ?? '')) fail('NOT_FOUND');
    fail('NO_MEDIA');
  }

  const resolvedId = work?.id ?? id;
  if (!resolvedId) fail('NOT_FOUND');

  const fallbackTitle =
    platform === 'douyin' ? `抖音作品 ${resolvedId}` : `小红书笔记 ${resolvedId}`;
  const title = work?.title?.trim() || fallbackTitle;
  const author = work?.author?.trim() || undefined;

  const meta: Meta = {
    key: `${platform}:${resolvedId}`,
    platform,
    title,
    author,
  };
  return { ...meta, candidates };
}
