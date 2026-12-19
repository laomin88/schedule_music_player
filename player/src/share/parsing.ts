// ---- 宽松 JSON 提取（只做语法解析，绝不执行）----

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export function isObject(v: unknown): v is JsonObject {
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
export function extractAssignment(html: string, marker: string): string | null {
  const at = html.indexOf(marker);
  if (at < 0) return null;
  const eq = html.indexOf('=', at + marker.length);
  if (eq < 0 || eq - at > marker.length + 4) return null;
  let p = eq + 1;
  while (p < html.length && /\s/.test(html[p])) p += 1;
  return matchBalanced(html, p);
}

/** 解析小红书 __INITIAL_STATE__：其中可能含裸 undefined，字符串外的 undefined 统一视为 null。 */
export function parseLooseJson(raw: string): JsonValue {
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

export function safeParseJson(raw: string | null): JsonValue | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as JsonValue;
  } catch {
    return null;
  }
}

export function walkJson(value: JsonValue, visit: (v: JsonValue) => void): void {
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
    .replace(/&#(\d+);/g, (_, n) => Number(n) <= 0x10ffff ? String.fromCodePoint(Number(n)) : _);
}

export function metaContent(html: string, key: string): string | null {
  const pattern = new RegExp(
    `<meta[^>]+(?:property|name)=["']${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["'][^>]*>`,
    'gi',
  );
  const tag = html.match(pattern)?.[0];
  if (!tag) return null;
  const content = tag.match(/content=(["'])(.*?)\1/i)?.[2];
  return content ? decodeHtmlEntities(content.trim()) : null;
}

export function extractJsonLd(html: string): JsonValue[] {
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

export function collectContentUrls(root: JsonValue, acc: string[] = []): string[] {
  walkJson(root, (v) => {
    if (isObject(v) && typeof v.contentUrl === 'string') acc.push(v.contentUrl);
  });
  return acc;
}

export function normalizeText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/\s+/g, ' ').trim();
  return text || undefined;
}

// ---- 中间提取结果 ----

export interface RawWork {
  id?: string;
  title?: string;
  author?: string;
  mediaUrls: string[];
  imagePost?: boolean;
  restricted?: boolean;
}

export function addrUrls(addr: unknown, out: string[]): void {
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
