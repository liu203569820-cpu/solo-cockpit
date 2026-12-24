import type { ExternalChatImageItem } from '@cockpit/contracts';

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|ico|avif|svg)$/i;

export interface ResolvedMediaImage {
  /** 去重键（统一小写正斜杠） */
  key: string;
  /** 原始路径或 URL */
  target: string;
  /** 是否为本机/节点文件（需经 /api/sessions/image 代理） */
  isLocal: boolean;
  /** 展示标题 */
  label: string;
  /** 来源标签 */
  source: 'image_gen' | 'image_view' | 'markdown_image' | 'markdown_link' | 'plain_path';
  /** 可选生图提示词摘要 */
  prompt?: string;
}

export function cleanMediaTarget(raw: string): string {
  let s = (raw || '').trim();
  if (
    (s.startsWith('<') && s.endsWith('>')) ||
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'")) ||
    (s.startsWith('`') && s.endsWith('`'))
  ) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

export function isHttpOrDataImageUrl(target: string): boolean {
  const s = cleanMediaTarget(target);
  return /^https?:\/\//i.test(s) || /^data:image\//i.test(s);
}

export function isUnsafeUrlScheme(target: string): boolean {
  const s = cleanMediaTarget(target);
  return /^(javascript|vbscript):/i.test(s) || (/^data:/i.test(s) && !/^data:image\//i.test(s));
}

export function isImageTarget(target: string): boolean {
  const s = cleanMediaTarget(target);
  if (!s || isUnsafeUrlScheme(s)) return false;
  if (/^data:image\/(png|jpe?g|webp|gif|bmp|x-icon|avif|svg\+xml);base64,/i.test(s)) return true;
  const noQuery = s.split(/[?#]/)[0] ?? '';
  return IMAGE_EXT_RE.test(noQuery);
}

export function isLocalFileTarget(target: string): boolean {
  const s = cleanMediaTarget(target);
  if (!s || isUnsafeUrlScheme(s)) return false;
  if (/^(https?|mailto|tel|data):/i.test(s)) return false;
  if (/^file:\/\//i.test(s)) return true;
  if (/^\/?[A-Za-z]:[\\/]/.test(s)) return true;
  if (/^(\.{1,2}[\\/]|[^:\s]+[\\/])/.test(s)) return true;
  return IMAGE_EXT_RE.test(s.split(/[?#]/)[0] ?? '');
}

export function normalizeMediaDedupKey(raw: string): string {
  let s = cleanMediaTarget(raw);
  if (/^https?:\/\//i.test(s) || /^data:image\//i.test(s)) {
    return s;
  }
  s = s.split(/[?#]/)[0] ?? s;
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\/\/?/i, '');
    try {
      s = decodeURIComponent(s);
    } catch {
      // ignore
    }
  }
  s = s.replace(/^\\\\\?\\/, '').replace(/\\/g, '/');
  if (/^\/[A-Za-z]:\//.test(s)) {
    s = s.slice(1);
  }
  return s.toLowerCase();
}

export function basenameOfTarget(target: string): string {
  const s = cleanMediaTarget(target).split(/[?#]/)[0] ?? target;
  const clean = s.replace(/^file:\/\/\/?/i, '').replace(/\\/g, '/');
  const parts = clean.split('/').filter(Boolean);
  const last = parts[parts.length - 1] ?? clean;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

/** 去除代码块内容，避免把示例代码里的假图片路径当真实文件预览 */
function stripFencedCodeBlocks(text: string): string {
  return text.replace(/```[\s\S]*?```/g, '');
}

/**
 * 从消息文本与结构化附加图片（Codex ImageGen / ImageView）中统一提取并去重所有可预览图片。
 * - `![alt](...)`、`[label](<C:/...png>)`、独立 Windows 图片路径与 `extraImages` 全部汇总去重；
 * - 若同一张图既在 ImageView 又在回复链接出现，保留更有可读性的 label / image_gen 标记。
 */
export function extractMessageImages(
  text: string,
  extraImages?: ExternalChatImageItem[]
): ResolvedMediaImage[] {
  const map = new Map<string, ResolvedMediaImage>();

  const upsert = (item: ResolvedMediaImage) => {
    const prev = map.get(item.key);
    if (!prev) {
      map.set(item.key, item);
      return;
    }
    const preferNewLabel =
      item.label &&
      item.label !== basenameOfTarget(item.target) &&
      (prev.label === basenameOfTarget(prev.target) || prev.source === 'image_view' || prev.source === 'plain_path');
    map.set(item.key, {
      ...prev,
      label: preferNewLabel ? item.label : prev.label,
      source: prev.source === 'image_gen' || item.source === 'image_gen' ? 'image_gen' : prev.source,
      prompt: prev.prompt ?? item.prompt,
    });
  };

  // 1. 先放入结构化附件（Codex 原生 ImageGen 放前面优先展示）
  for (const img of extraImages ?? []) {
    if (!img?.path || !isImageTarget(img.path)) continue;
    const target = cleanMediaTarget(img.path);
    upsert({
      key: normalizeMediaDedupKey(target),
      target,
      isLocal: !isHttpOrDataImageUrl(target),
      label: (img.label || '').trim() || basenameOfTarget(target),
      source: img.source === 'image_gen' ? 'image_gen' : img.source === 'image_view' ? 'image_view' : 'markdown_link',
      prompt: img.prompt,
    });
  }

  const prose = stripFencedCodeBlocks(text || '');

  // 2. Markdown 图片与本地图片链接：![alt](<path>) 或 [label](<path>)
  const mdRe = /(!?)\[([^\]\n]*)\]\((?:<([^>\n]+)>|([^)\s]+))\)/g;
  let m: RegExpExecArray | null;
  while ((m = mdRe.exec(prose)) !== null) {
    const isBang = m[1] === '!';
    const labelRaw = (m[2] ?? '').trim();
    const targetRaw = cleanMediaTarget(m[3] ?? m[4] ?? '');
    if (!targetRaw || isUnsafeUrlScheme(targetRaw)) continue;
    if (!isBang && !isImageTarget(targetRaw)) continue;
    if (isBang && !isImageTarget(targetRaw) && !isHttpOrDataImageUrl(targetRaw)) continue;
    const isLocal = !isHttpOrDataImageUrl(targetRaw);
    if (isLocal && !isLocalFileTarget(targetRaw)) continue;
    const base = basenameOfTarget(targetRaw);
    const niceLabel =
      labelRaw && !/^[A-Za-z]:[\\/]/.test(labelRaw) && !labelRaw.startsWith('/') ? labelRaw : base;
    upsert({
      key: normalizeMediaDedupKey(targetRaw),
      target: targetRaw,
      isLocal,
      label: niceLabel,
      source: isBang ? 'markdown_image' : 'markdown_link',
    });
  }

  // 3. 正文中单独贴出的 Windows 绝对图片路径（如 `C:\Users\...\demo.png`，排除 file:/// 尾部误匹配）
  const winImgRe = /(?<![A-Za-z0-9_])[A-Za-z]:[\\/](?!\/)[^\s"'`<>|*?()[\]]+\.(?:png|jpe?g|webp|gif|bmp|ico|avif|svg)/gi;
  while ((m = winImgRe.exec(prose)) !== null) {
    const targetRaw = cleanMediaTarget(m[0]);
    if (!targetRaw) continue;
    upsert({
      key: normalizeMediaDedupKey(targetRaw),
      target: targetRaw,
      isLocal: true,
      label: basenameOfTarget(targetRaw),
      source: 'plain_path',
    });
  }

  return [...map.values()];
}
