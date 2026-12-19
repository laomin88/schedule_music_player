export type Pending = { id: string; text?: string; fileId?: string; name?: string; error?: string };

/** fetchPage 返回的页面内容；url 必须是跟随重定向后的最终 URL。 */
export type Page = { url: string; html: string };

/** 作品元信息。key 统一为 `<platform>:<作品ID>`，用于去重与索引。 */
export type Meta = {
  key: string;
  platform: 'douyin' | 'xiaohongshu' | 'file';
  title: string;
  author?: string;
};

/** 可下载的媒体候选；referer 由解析器按最终分享页给出。 */
export type Candidate = { url: string; referer?: string };

export type Phase = 'resolving' | 'downloading' | 'saving';
