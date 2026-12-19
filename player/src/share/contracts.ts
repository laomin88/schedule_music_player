// 分享导入的全团队统一契约。
// 平台解析器（resolver.ts）、JS 桥接客户端（client.ts）与原生插件均以此为准。
// 本文件只放类型，不含运行时实现。

/** 原生 / 系统剪贴板中暂存的分享条目；fileId 为已暂存的内部文件标识。 */
export type Pending = { id: string; text?: string; fileId?: string; name?: string };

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

/** 已落盘 / 已入库的媒体记录（原生 URI 或 Web Blob 信息）。 */
export type Saved = Meta & { uri: string; mime: string; bytes: number };

/** 可直接交给播放器的条目：src 在原生为 convertFileSrc 后的地址，Web 为临时 Blob URL。 */
export type Item = Saved & { src: string };

export type Phase = 'resolving' | 'downloading' | 'saving';
