import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FileCode2,
  FolderOpen,
  Image as ImageIcon,
  ImageOff,
  Sparkles,
  X,
  ZoomIn,
} from 'lucide-react';
import type { ExternalChatImageItem } from '@cockpit/contracts';
import { buildLocalImageUrl, fetchArtifactPreview } from '../core/api.js';
import {
  basenameOfTarget,
  cleanMediaTarget,
  extractMessageImages,
  isHttpOrDataImageUrl,
  isImageTarget,
  isLocalFileTarget,
  isUnsafeUrlScheme,
  normalizeMediaDedupKey,
  type ResolvedMediaImage,
} from '../core/markdown-media.js';

export interface MarkdownMediaContext {
  nodeId?: string;
  cwd?: string;
}

const CHECKERBOARD_STYLE = {
  backgroundImage:
    'linear-gradient(45deg, rgba(128,128,128,0.14) 25%, transparent 25%), ' +
    'linear-gradient(-45deg, rgba(128,128,128,0.14) 25%, transparent 25%), ' +
    'linear-gradient(45deg, transparent 75%, rgba(128,128,128,0.14) 75%), ' +
    'linear-gradient(-45deg, transparent 75%, rgba(128,128,128,0.14) 75%)',
  backgroundSize: '16px 16px',
  backgroundPosition: '0 0, 0 8px, 8px -8px, -8px 0px',
} as const;

function resolveDisplaySrc(item: ResolvedMediaImage, mediaContext?: MarkdownMediaContext, download = false): string {
  if (!item.isLocal) return item.target;
  return buildLocalImageUrl({
    filePath: item.target,
    nodeId: mediaContext?.nodeId ?? 'local-win11',
    cwd: mediaContext?.cwd,
    download,
  });
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="my-2 rounded-lg border overflow-hidden" style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}>
      <div
        className="px-3 py-1 border-b flex items-center justify-between text-[11px]"
        style={{ borderColor: 'var(--border)', background: 'var(--panel-2)', color: 'var(--muted)' }}
      >
        <span className="font-mono-cn">{lang || 'code'}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 hover:opacity-90 cursor-pointer"
          style={{ color: copied ? 'var(--run)' : 'var(--accent)' }}
        >
          {copied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
          {copied ? '已复制' : '复制代码'}
        </button>
      </div>
      <pre className="p-3 overflow-x-auto font-mono-cn text-[12px] leading-5 m-0" style={{ color: 'var(--text)' }}>
        <code>{code}</code>
      </pre>
    </div>
  );
}

function LocalFileChip({ label, path }: { label: string; path: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard?.writeText(path).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1400);
        });
      }}
      title={`点击复制本地路径：${path}`}
      className="inline-flex items-center gap-1 px-1.5 py-0.5 mx-0.5 rounded border text-[12px] align-baseline cursor-pointer hover:opacity-90"
      style={{
        background: 'var(--panel-2)',
        borderColor: 'var(--border)',
        color: copied ? 'var(--run)' : 'var(--accent)',
      }}
    >
      {copied ? <Check className="w-3 h-3 shrink-0" /> : <FileCode2 className="w-3 h-3 shrink-0 opacity-80" />}
      <span className="max-w-[280px] truncate">{copied ? '已复制路径' : label}</span>
    </button>
  );
}

function MediaImageCard({
  item,
  mediaContext,
  compact = false,
  onOpen,
}: {
  item: ResolvedMediaImage;
  mediaContext?: MarkdownMediaContext;
  compact?: boolean;
  onOpen: () => void;
}) {
  const [failed, setFailed] = useState(false);
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  const src = resolveDisplaySrc(item, mediaContext);

  if (failed) {
    return (
      <div
        data-testid="md-image-fallback"
        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-[11.5px]"
        style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--muted)' }}
        title={item.target}
      >
        <ImageOff className="w-3.5 h-3.5 shrink-0 opacity-75" />
        <span className="max-w-[240px] truncate">{item.label}</span>
        <span className="opacity-70">（文件已移动或暂不可用）</span>
      </div>
    );
  }

  const isTinyIcon = Boolean(dims && dims.w <= 96 && dims.h <= 96);

  return (
    <div
      data-testid="md-image-card"
      className={`group/img rounded-xl border overflow-hidden flex flex-col transition ${
        compact ? 'w-[188px] sm:w-[220px]' : 'max-w-[380px]'
      }`}
      style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
    >
      <button
        type="button"
        onClick={onOpen}
        className="relative w-full flex items-center justify-center overflow-hidden cursor-zoom-in p-2 min-h-[104px]"
        style={{ ...CHECKERBOARD_STYLE, backgroundColor: 'var(--bg)' }}
        title={`点击放大预览：${item.label}`}
      >
        <img
          src={src}
          alt={item.label}
          loading="lazy"
          onLoad={(e) => {
            const img = e.currentTarget;
            if (img.naturalWidth && img.naturalHeight) {
              setDims({ w: img.naturalWidth, h: img.naturalHeight });
            }
          }}
          onError={() => setFailed(true)}
          className={
            isTinyIcon
              ? 'max-w-full max-h-[120px] object-contain rounded shadow-xs'
              : compact
                ? 'max-w-full max-h-[180px] object-contain rounded'
                : 'max-w-full max-h-[300px] object-contain rounded'
          }
          style={isTinyIcon ? { width: Math.max(dims!.w * 2, 48), height: Math.max(dims!.h * 2, 48) } : undefined}
        />
        <span
          className="absolute top-1.5 right-1.5 p-1 rounded-md opacity-0 group-hover/img:opacity-100 transition"
          style={{ background: 'rgba(0,0,0,0.62)', color: '#fff' }}
        >
          <ZoomIn className="w-3.5 h-3.5" />
        </span>
        {item.source === 'image_gen' && (
          <span
            className="absolute top-1.5 left-1.5 inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-medium"
            style={{ background: 'rgba(139,92,246,0.88)', color: '#fff' }}
          >
            <Sparkles className="w-2.5 h-2.5" />
            Codex 生图
          </span>
        )}
      </button>
      <div
        className="px-2.5 py-1.5 border-t flex items-center justify-between gap-2 text-[11px]"
        style={{ borderColor: 'var(--border)', background: 'var(--panel)' }}
      >
        <span className="truncate font-medium" style={{ color: 'var(--text)' }} title={item.target}>
          {item.label}
        </span>
        {dims && (
          <span className="shrink-0 font-mono-cn text-[10.5px]" style={{ color: 'var(--muted)' }}>
            {dims.w}×{dims.h}
          </span>
        )}
      </div>
    </div>
  );
}

function ImageLightbox({
  images,
  index,
  mediaContext,
  onChangeIndex,
  onClose,
}: {
  images: ResolvedMediaImage[];
  index: number;
  mediaContext?: MarkdownMediaContext;
  onChangeIndex: (next: number) => void;
  onClose: () => void;
}) {
  const item = images[index];
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  const [copied, setCopied] = useState(false);
  const [folderMsg, setFolderMsg] = useState<string | null>(null);

  useEffect(() => {
    setDims(null);
    setFolderMsg(null);
  }, [index]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowLeft' && images.length > 1) {
        onChangeIndex((index - 1 + images.length) % images.length);
      } else if (e.key === 'ArrowRight' && images.length > 1) {
        onChangeIndex((index + 1) % images.length);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [images.length, index, onChangeIndex, onClose]);

  if (!item) return null;
  const src = resolveDisplaySrc(item, mediaContext, false);
  const downloadSrc = resolveDisplaySrc(item, mediaContext, true);

  const openFolder = async () => {
    if (!item.isLocal) return;
    try {
      await fetchArtifactPreview({
        nodeId: mediaContext?.nodeId ?? 'local-win11',
        filePath: item.target,
        cwd: mediaContext?.cwd,
        mode: 'open_folder',
      });
      setFolderMsg('已打开目录');
      setTimeout(() => setFolderMsg(null), 1800);
    } catch {
      setFolderMsg('打开失败');
      setTimeout(() => setFolderMsg(null), 1800);
    }
  };

  return (
    <div
      data-testid="md-image-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={`图片预览：${item.label}`}
      onClick={onClose}
      className="fixed inset-0 z-[90] flex flex-col items-center justify-center p-4 sm:p-6"
      style={{ background: 'rgba(10, 12, 18, 0.86)', backdropFilter: 'blur(4px)' }}
    >
      {/* 顶栏 */}
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[1080px] flex items-center justify-between gap-3 mb-3 text-xs text-white/90"
      >
        <div className="flex items-center gap-2 min-w-0">
          <ImageIcon className="w-4 h-4 shrink-0 text-sky-400" />
          <span className="font-semibold truncate">{item.label}</span>
          {dims && (
            <span className="px-1.5 py-0.5 rounded bg-white/10 font-mono-cn text-[11px] shrink-0">
              {dims.w} × {dims.h}
            </span>
          )}
          {images.length > 1 && (
            <span className="text-white/60 shrink-0">
              ({index + 1} / {images.length})
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
          <a
            href={src}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-white"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            新窗口原图
          </a>
          {item.isLocal && (
            <a
              href={downloadSrc}
              download={basenameOfTarget(item.target)}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-white"
            >
              <Download className="w-3.5 h-3.5" />
              下载
            </a>
          )}
          {item.isLocal && (
            <button
              type="button"
              onClick={() => void openFolder()}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-white cursor-pointer"
            >
              <FolderOpen className="w-3.5 h-3.5" />
              {folderMsg ?? '打开目录'}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard?.writeText(item.target).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              });
            }}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-white cursor-pointer"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
            {copied ? '已复制' : '复制路径'}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white cursor-pointer"
            title="关闭 (Esc)"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* 主图舞台 */}
      <div
        onClick={(e) => e.stopPropagation()}
        className="relative max-w-[94vw] max-h-[78vh] rounded-2xl border border-white/15 overflow-hidden flex items-center justify-center p-3 shadow-2xl"
        style={{ ...CHECKERBOARD_STYLE, backgroundColor: '#161b22' }}
      >
        {images.length > 1 && (
          <button
            type="button"
            onClick={() => onChangeIndex((index - 1 + images.length) % images.length)}
            className="absolute left-2 top-1/2 -translate-y-1/2 p-2 rounded-full bg-black/60 hover:bg-black/80 text-white cursor-pointer z-10"
            title="上一张 (←)"
          >
            <ChevronLeft className="w-5 h-5" />
          </button>
        )}
        <img
          src={src}
          alt={item.label}
          onLoad={(e) => {
            const img = e.currentTarget;
            if (img.naturalWidth && img.naturalHeight) {
              setDims({ w: img.naturalWidth, h: img.naturalHeight });
            }
          }}
          className="max-w-[88vw] max-h-[74vh] object-contain rounded"
        />
        {images.length > 1 && (
          <button
            type="button"
            onClick={() => onChangeIndex((index + 1) % images.length)}
            className="absolute right-2 top-1/2 -translate-y-1/2 p-2 rounded-full bg-black/60 hover:bg-black/80 text-white cursor-pointer z-10"
            title="下一张 (→)"
          >
            <ChevronRight className="w-5 h-5" />
          </button>
        )}
      </div>

      {/* 底部路径与提示词摘要 */}
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[1080px] mt-2.5 text-[11px] text-white/65 space-y-1 text-center"
      >
        <div className="font-mono-cn truncate" title={item.target}>
          {item.target}
        </div>
        {item.prompt && <div className="truncate text-white/50">提示词：{item.prompt}</div>}
      </div>
    </div>
  );
}

/** 纯 React 零 XSS 风险行内格式化：**粗体**、`行内代码`、![图](...)、[链接](url/本地文件) */
function renderInline(
  text: string,
  onOpenImageKey?: (dedupKey: string) => void
): ReactNode[] {
  const nodes: ReactNode[] = [];
  const regex = /(`[^`\n]+`|\*\*[^*\n]+\*\*|!?\[[^\]\n]*\]\((?:<[^>\n]+>|[^)\s]+)\))/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let k = 0;
  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(<Fragment key={`t${k++}`}>{text.slice(lastIdx, match.index)}</Fragment>);
    }
    const token = match[0];
    if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code
          key={`c${k++}`}
          className="px-1.5 py-0.5 rounded font-mono-cn text-[12px]"
          style={{ background: 'var(--panel-2)', color: 'var(--accent)' }}
        >
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(
        <strong key={`b${k++}`} className="font-semibold">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith('[') || token.startsWith('![')) {
      const m = token.match(/^(!?)\[([^\]\n]*)\]\((?:<([^>\n]+)>|([^)\s]+))\)$/);
      if (m) {
        const isBang = m[1] === '!';
        const label = (m[2] ?? '').trim();
        const rawTarget = cleanMediaTarget(m[3] ?? m[4] ?? '');
        if (!rawTarget || isUnsafeUrlScheme(rawTarget)) {
          nodes.push(<Fragment key={`r${k++}`}>{token}</Fragment>);
        } else if (isImageTarget(rawTarget) || (isBang && isHttpOrDataImageUrl(rawTarget))) {
          const dedupKey = normalizeMediaDedupKey(rawTarget);
          const niceLabel =
            label && !/^[A-Za-z]:[\\/]/.test(label) && !label.startsWith('/')
              ? label
              : basenameOfTarget(rawTarget);
          nodes.push(
            <button
              key={`im${k++}`}
              type="button"
              onClick={() => onOpenImageKey?.(dedupKey)}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 mx-0.5 rounded-md border text-[12px] font-medium align-baseline cursor-pointer hover:opacity-90"
              style={{
                background: 'rgba(139,92,246,0.1)',
                borderColor: 'rgba(139,92,246,0.35)',
                color: 'var(--accent)',
              }}
              title={`点击预览图片：${rawTarget}`}
            >
              <ImageIcon className="w-3 h-3 shrink-0" />
              <span className="max-w-[260px] truncate">{niceLabel}</span>
            </button>
          );
        } else if (/^https?:\/\//i.test(rawTarget)) {
          nodes.push(
            <a
              key={`a${k++}`}
              href={rawTarget}
              target="_blank"
              rel="noopener noreferrer"
              className="underline"
              style={{ color: 'var(--accent)' }}
            >
              {label || rawTarget}
            </a>
          );
        } else if (isLocalFileTarget(rawTarget)) {
          nodes.push(<LocalFileChip key={`lf${k++}`} label={label || basenameOfTarget(rawTarget)} path={rawTarget} />);
        } else {
          nodes.push(<Fragment key={`r${k++}`}>{token}</Fragment>);
        }
      } else {
        nodes.push(<Fragment key={`r${k++}`}>{token}</Fragment>);
      }
    }
    lastIdx = match.index + token.length;
  }
  if (lastIdx < text.length) {
    nodes.push(<Fragment key={`e${k++}`}>{text.slice(lastIdx)}</Fragment>);
  }
  return nodes;
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?(\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/.test(line);
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

const STANDALONE_IMG_LINE_RE = /^\s*!\[([^\]\n]*)\]\((?:<([^>\n]+)>|([^)\s]+))\)\s*$/;

/** 轻量高颜 Markdown 渲染器（零外部依赖、防 XSS、支持代码块一键复制、表格与本地/Codex 图片画廊灯箱） */
export function MarkdownBody({
  text,
  mediaContext,
  extraImages,
}: {
  text: string;
  mediaContext?: MarkdownMediaContext;
  extraImages?: ExternalChatImageItem[];
}) {
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null);

  const allImages = useMemo(() => extractMessageImages(text, extraImages), [text, extraImages]);
  const imageIndexByKey = useMemo(() => {
    const m = new Map<string, number>();
    allImages.forEach((img, idx) => m.set(img.key, idx));
    return m;
  }, [allImages]);

  const openImageByKey = (dedupKey: string) => {
    const idx = imageIndexByKey.get(dedupKey);
    if (idx !== undefined) setLightboxIdx(idx);
  };

  const inlineRenderedKeys = new Set<string>();
  const blocks: ReactNode[] = [];
  const lines = (text || '').replace(/\r\n/g, '\n').split('\n');
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    // 1. 围栏代码块 ```lang
    const fence = line.match(/^```([\w.+-]*)\s*$/);
    if (fence) {
      const lang = fence[1] ?? '';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(<CodeBlock key={`cb${key++}`} lang={lang} code={codeLines.join('\n')} />);
      continue;
    }

    // 2. 空行
    if (!line.trim()) {
      i++;
      continue;
    }

    // 2.5 独立 Markdown 图片行 ![alt](target)
    const imgLine = line.match(STANDALONE_IMG_LINE_RE);
    if (imgLine) {
      const targetRaw = cleanMediaTarget(imgLine[2] ?? imgLine[3] ?? '');
      const dedupKey = normalizeMediaDedupKey(targetRaw);
      const idx = imageIndexByKey.get(dedupKey);
      const imgObj = idx !== undefined ? allImages[idx] : undefined;
      if (imgObj && idx !== undefined) {
        inlineRenderedKeys.add(dedupKey);
        blocks.push(
          <div key={`imgb${key++}`} className="my-2">
            <MediaImageCard
              item={imgObj}
              mediaContext={mediaContext}
              onOpen={() => setLightboxIdx(idx)}
            />
          </div>
        );
        i++;
        continue;
      }
    }

    // 3. 分割线
    if (/^\s*(---+|\*\*\*+)\s*$/.test(line)) {
      blocks.push(<hr key={`hr${key++}`} className="my-2.5 border-t" style={{ borderColor: 'var(--border)' }} />);
      i++;
      continue;
    }

    // 4. 标题 # / ## / ###
    const hMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      const level = hMatch[1]!.length;
      const cls =
        level === 1
          ? 'text-[15px] font-bold mt-3 mb-1.5'
          : level === 2
            ? 'text-[14px] font-semibold mt-2.5 mb-1'
            : 'text-[13px] font-semibold mt-2 mb-1';
      blocks.push(
        <div key={`h${key++}`} className={cls}>
          {renderInline(hMatch[2]!, openImageByKey)}
        </div>
      );
      i++;
      continue;
    }

    // 5. 表格
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.includes('|') && lines[i]!.trim()) {
        rows.push(splitTableRow(lines[i]!));
        i++;
      }
      blocks.push(
        <div key={`tb${key++}`} className="my-2 overflow-x-auto rounded-lg border" style={{ borderColor: 'var(--border)' }}>
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr style={{ background: 'var(--panel-2)' }}>
                {headers.map((h, hi) => (
                  <th
                    key={hi}
                    className="text-left px-2.5 py-1.5 font-semibold border-b"
                    style={{ borderColor: 'var(--border)' }}
                  >
                    {renderInline(h, openImageByKey)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri} style={{ background: ri % 2 === 1 ? 'rgba(127,127,127,0.05)' : 'transparent' }}>
                  {headers.map((_, ci) => (
                    <td key={ci} className="px-2.5 py-1.5 border-b align-top" style={{ borderColor: 'var(--border)' }}>
                      {renderInline(r[ci] ?? '', openImageByKey)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    // 6. 引用 >
    if (/^\s*>\s?/.test(line)) {
      const qLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
        qLines.push(lines[i]!.replace(/^\s*>\s?/, ''));
        i++;
      }
      blocks.push(
        <blockquote
          key={`bq${key++}`}
          className="my-1.5 pl-3 border-l-2 text-xs leading-5 space-y-1"
          style={{ borderColor: 'var(--accent)', color: 'var(--muted)' }}
        >
          {qLines.map((ql, qi) => (
            <div key={qi}>{renderInline(ql, openImageByKey)}</div>
          ))}
        </blockquote>
      );
      continue;
    }

    // 7. 无序列表
    if (/^\s*[-*•]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*[-*•]\s+/, ''));
        i++;
      }
      blocks.push(
        <ul key={`ul${key++}`} className="my-1.5 pl-4 list-disc space-y-1">
          {items.map((it, ii) => (
            <li key={ii}>{renderInline(it, openImageByKey)}</li>
          ))}
        </ul>
      );
      continue;
    }

    // 8. 有序列表
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*\d+\.\s+/, ''));
        i++;
      }
      blocks.push(
        <ol key={`ol${key++}`} className="my-1.5 pl-5 list-decimal space-y-1">
          {items.map((it, ii) => (
            <li key={ii}>{renderInline(it, openImageByKey)}</li>
          ))}
        </ol>
      );
      continue;
    }

    // 9. 普通段落（连续普通行合并）
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      !/^```/.test(lines[i]!) &&
      !STANDALONE_IMG_LINE_RE.test(lines[i]!) &&
      !/^#{1,4}\s+/.test(lines[i]!) &&
      !/^\s*[-*•]\s+/.test(lines[i]!) &&
      !/^\s*\d+\.\s+/.test(lines[i]!) &&
      !/^\s*>\s?/.test(lines[i]!) &&
      !(lines[i]!.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!))
    ) {
      paraLines.push(lines[i]!);
      i++;
    }
    blocks.push(
      <p key={`p${key++}`} className="my-1 whitespace-pre-wrap break-words">
        {paraLines.map((pl, pi) => (
          <Fragment key={pi}>
            {pi > 0 && <br />}
            {renderInline(pl, openImageByKey)}
          </Fragment>
        ))}
      </p>
    );
  }

  const galleryImages = allImages
    .map((item, idx) => ({ item, idx }))
    .filter(({ item }) => !inlineRenderedKeys.has(item.key));

  return (
    <div className="space-y-0.5">
      {blocks}
      {galleryImages.length > 0 && (
        <div data-testid="md-image-gallery" className="pt-2 flex flex-wrap gap-2.5">
          {galleryImages.map(({ item, idx }) => (
            <MediaImageCard
              key={item.key}
              item={item}
              mediaContext={mediaContext}
              compact={galleryImages.length > 1}
              onOpen={() => setLightboxIdx(idx)}
            />
          ))}
        </div>
      )}
      {lightboxIdx !== null && (
        <ImageLightbox
          images={allImages}
          index={lightboxIdx}
          mediaContext={mediaContext}
          onChangeIndex={setLightboxIdx}
          onClose={() => setLightboxIdx(null)}
        />
      )}
    </div>
  );
}
