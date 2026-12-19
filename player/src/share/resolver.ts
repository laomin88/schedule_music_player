// 平台提取器只解析数据。页面抓取、逐跳检查和受限下载由 client 与各端传输层负责。
import type { Candidate, Meta, Page, SharePlatform } from './contracts';
import platforms from './platforms.json' with { type: 'json' };
import { extractors } from './extractors.ts';

export type { SharePlatform } from './contracts';
export const supportedPlatforms = Object.values(platforms).map(rule => rule.label).join('、');
export const shareLabels = {
  ...Object.fromEntries(Object.entries(platforms).map(([key, value]) => [key, value.label])) as Record<SharePlatform, string>,
  file: '系统分享',
};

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
  NO_LINK: '没有识别到支持的作品链接，请复制完整的分享文案。',
  UNSUPPORTED_PLATFORM: '不支持此分享地址或跳转，请重新复制作品链接。',
  RESTRICTED: '作品需要登录、验证或购买，请换一个公开作品。',
  NOT_FOUND: '没有找到对应的作品，链接可能已失效或作品已删除。',
  IMAGE_POST: '这篇图文没有可导入的音视频，请换一个作品。',
  NO_MEDIA: '没有在该作品中找到可下载的视频或音频资源，可能已被删除或限制。',
};

function fail(code: ShareResolveErrorCode): never {
  throw new ShareResolveError(MESSAGES[code], code);
}

const platformKeys = Object.keys(platforms) as SharePlatform[];
export const PAGE_HOST_SUFFIXES = Object.fromEntries(
  platformKeys.map(key => [key, platforms[key].pages]),
) as Record<SharePlatform, string[]>;

export function hostMatchesSuffix(hostname: string, suffixes: readonly string[]): boolean {
  const host = hostname.toLowerCase();
  return suffixes.some(s => host === s || host.endsWith('.' + s));
}

export function platformFor(url: URL, media: boolean): SharePlatform {
  for (const key of platformKeys) {
    const rule = platforms[key];
    if (hostMatchesSuffix(url.hostname, media ? rule.media : rule.pages)) return key;
    if (media && 'gateway' in rule && url.hostname + url.pathname.replace(/\/$/, '') === rule.gateway) return key;
  }
  fail('UNSUPPORTED_PLATFORM');
}

export function mediaReferer(url: URL): string {
  return platforms[platformFor(url, true)].referer;
}

/** 每一跳都重新检查。可升级旧 HTTP 地址，不能把分享服务用作任意站点的代理。 */
export function checkedUrl(raw: string, media: boolean, expected?: SharePlatform): URL {
  if (typeof raw !== 'string' || !/^https?:\/\//i.test(raw) || /[\s<>"\\]/.test(raw)) fail('UNSUPPORTED_PLATFORM');
  let url: URL;
  try { url = new URL(raw); } catch { fail('UNSUPPORTED_PLATFORM'); }
  if (url.port || url.username || url.password) fail('UNSUPPORTED_PLATFORM');
  const key = platformFor(url, media);
  if (expected && expected !== key) fail('UNSUPPORTED_PLATFORM');
  url.protocol = 'https:';
  // 网易云网页版把单曲路由放在片段中，原样发给服务器只会拿到首页。
  if (!media && key === 'netease' && /^#\/song\?/.test(url.hash)) {
    url.pathname = '/song';
    url.search = url.hash.slice(6);
  }
  url.hash = '';
  return url;
}

// 完整 URL 作为一个整体匹配，避免把其它站点的路径、用户名或子串当作裸域名。
const domains = Object.values(PAGE_HOST_SUFFIXES).flat().map(s => s.replaceAll('.', '\\.')).join('|');
const tail = '[^\\s<>"\'，。！？；：、）】》」』…]+';
const URL_IN_TEXT_RE = new RegExp(
  'https?://' + tail + '|(?:^|[^a-z0-9_.@:/-])((?:[a-z0-9-]+\\.)*(?:' + domains + ')/' + tail + ')', 'gi',
);

/** A channel, playlist or podcast homepage is not a playable stream. Leave other direct URLs alone. */
export function isShareCollection(url: URL): boolean {
  if (!platformKeys.some(key => hostMatchesSuffix(url.hostname, platforms[key].pages))) return false;
  const path = url.hash.startsWith('#/') ? url.hash.slice(1).split('?')[0] : url.pathname;
  return url.hostname === 'space.bilibili.com'
    || /^\/(?:m\/)?(?:playlist|album|artist|podcast|channel|user|profile|@[^/]+)(?:\/|$)/i.test(path);
}

export function recognizeShare(text: string) {
  for (const match of text.matchAll(URL_IN_TEXT_RE)) {
    const raw = (match[1] ? 'https://' + match[1] : match[0]).replace(/[.,!?;:)\]}'”’～~·]+$/, '');
    try {
      const url = checkedUrl(raw, false);
      const platform = platformFor(url, false);
      const extractor = extractors[platform];
      if (extractor.matches && !extractor.matches(url)) continue;
      const id = (extractor.localId ?? extractor.getId)(url);
      if (!id && isShareCollection(url)) continue;
      return { url, platform, key: id ? platform + ':' + id : null };
    } catch { /* 跳过文案中的其他站点 */ }
  }
  return null;
}

export function extractShareUrl(text: string): string | null {
  return recognizeShare(text)?.url.href ?? null;
}

// ---- 限制 / 失效页面识别（仅在未解析到作品后使用，避免误判含“登录”字样的正常页）----

function detectBlocked(html: string, platform: SharePlatform): ShareResolveErrorCode | null {
  const strongVerify =
    /验证码|安全验证|滑块|访问过于频繁|操作频繁|请稍后再试|captcha|sec_?verify|\/404\/sec_|xhs_sec_server|verify\/?\?/i;
  const loginRequired = /登录后(?:即可|查看|继续)|请先登录|登录后观看|loginRequired/i;
  const gone = /作品不存在|视频不见了|作品已删除|内容不存在|视频已删除|单集不存在|歌曲不存在|video unavailable/i;
  if (platform === 'xiaohongshu' && /笔记不存在|笔记已删除|内容无法查看|页面不见了|notFoundPage/i.test(html)) return 'NOT_FOUND';
  if (platform === 'douyin' && /aweme.*not.*exist/i.test(html)) return 'NOT_FOUND';
  if (platform === 'tiktok' && /SlardarWAF/i.test(html)) return 'RESTRICTED';
  if (gone.test(html)) return 'NOT_FOUND';
  if (strongVerify.test(html)) return 'RESTRICTED';
  if (loginRequired.test(html)) return 'RESTRICTED';
  return null;
}

function buildCandidates(urls: string[], platform: SharePlatform): Candidate[] {
  const seen = new Set<string>();
  const candidates: Candidate[] = [];
  for (const raw of urls) {
    let safe: string;
    const absolute = raw.startsWith('//') ? 'https:' + raw : raw;
    try { safe = checkedUrl(absolute, true, platform).href; } catch { continue; }
    if (seen.has(safe)) continue;
    seen.add(safe);
    candidates.push({ url: safe, referer: platforms[platform].referer });
  }
  return candidates;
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
  const share = recognizeShare(text);
  if (!share) fail('NO_LINK');
  const { url: inputUrl, platform } = share;
  const { getId, parse, fallback } = extractors[platform];
  let id = getId(inputUrl);
  const getPage = async (url: string) => {
    const page = await fetchPage(url);
    const final = checkedUrl(page.url, false, platform);
    const finalId = getId(final);
    if (id && finalId && id !== finalId) fail('NOT_FOUND');
    id ??= finalId;
    const work = parse(page.html, id, final, inputUrl);
    if (work?.restricted) fail('RESTRICTED');
    if (work?.imagePost) fail('IMAGE_POST');
    return { html: page.html, final, work, candidates: buildCandidates(work?.mediaUrls ?? [], platform) };
  };
  let { html, final, work, candidates } = await getPage(inputUrl.href);
  if (!candidates.length && id && fallback && !detectBlocked(html, platform)) {
    const other = fallback(id, final, inputUrl);
    if (other !== final.href) ({ html, work, candidates } = await getPage(other));
  }

  if (candidates.length === 0) {
    const blocked = detectBlocked(html, platform);
    if (blocked) fail(blocked);
    if (work && work.id && /不存在|删除/.test(work.title ?? '')) fail('NOT_FOUND');
    fail('NO_MEDIA');
  }

  const resolvedId = work?.id ?? id;
  if (!resolvedId) fail('NOT_FOUND');

  const fallbackTitle = `${shareLabels[platform]}作品 ${resolvedId}`;
  const title = work?.title?.trim().slice(0, 160) || fallbackTitle;
  const author = work?.author?.trim().slice(0, 160) || undefined;

  const meta: Meta = {
    key: `${platform}:${resolvedId}`,
    platform,
    title,
    author,
  };
  return { ...meta, candidates };
}
