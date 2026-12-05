export interface MessageFileAttachment {
  id: string;
  name: string;
  path?: string;
  content?: string;
  sizeBytes?: number;
  note?: string;
}

const MAX_ATTACHMENTS = 5;
const MAX_INLINE_BYTES = 32 * 1024;
const MAX_INLINE_CHARS = 24_000;

const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'json', 'jsonl', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env',
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'go', 'rs', 'java', 'kt', 'swift', 'rb', 'php',
  'c', 'cc', 'cpp', 'h', 'hpp', 'cs', 'css', 'scss', 'less', 'html', 'htm', 'xml', 'svg',
  'sh', 'bash', 'zsh', 'ps1', 'bat', 'cmd', 'sql', 'csv', 'tsv', 'log', 'diff', 'patch', 'vue', 'svelte',
]);

function getExt(filename: string): string {
  const idx = filename.lastIndexOf('.');
  if (idx <= 0 || idx === filename.length - 1) return '';
  return filename.slice(idx + 1).toLowerCase();
}

export function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function createPathAttachment(rawPath: string, fallbackName?: string): MessageFileAttachment | null {
  const cleaned = rawPath.trim().replace(/^["']+|["']+$/g, '').trim();
  if (!cleaned) return null;
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  const name = fallbackName?.trim() || parts[parts.length - 1] || cleaned;
  return {
    id: `path_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    name,
    path: cleaned,
  };
}

export async function readLocalFilesToAttachments(
  files: FileList | File[],
  existingCount = 0
): Promise<{ attachments: MessageFileAttachment[]; warnings: string[] }> {
  const list = Array.from(files);
  const attachments: MessageFileAttachment[] = [];
  const warnings: string[] = [];
  const remain = Math.max(0, MAX_ATTACHMENTS - existingCount);

  if (remain <= 0) {
    warnings.push(`单次最多附带 ${MAX_ATTACHMENTS} 个文件`);
    return { attachments, warnings };
  }
  if (list.length > remain) {
    warnings.push(`单次最多附带 ${MAX_ATTACHMENTS} 个文件，仅添加前 ${remain} 个`);
  }

  for (const file of list.slice(0, remain)) {
    const ext = getExt(file.name);
    const mime = (file.type || '').toLowerCase();
    const isTextLike =
      TEXT_EXTENSIONS.has(ext) ||
      mime.startsWith('text/') ||
      mime === 'application/json' ||
      mime === 'application/xml' ||
      mime === 'application/javascript' ||
      mime === 'application/x-javascript';

    const id = `file_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

    if (file.size <= MAX_INLINE_BYTES) {
      try {
        const buf = await file.arrayBuffer();
        const bytes = new Uint8Array(buf);
        const probeLen = Math.min(bytes.length, 512);
        let hasNullByte = false;
        for (let i = 0; i < probeLen; i++) {
          if (bytes[i] === 0) {
            hasNullByte = true;
            break;
          }
        }
        if (isTextLike || !hasNullByte) {
          const decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
          const truncated = decoded.length > MAX_INLINE_CHARS;
          attachments.push({
            id,
            name: file.name,
            sizeBytes: file.size,
            content: truncated ? `${decoded.slice(0, MAX_INLINE_CHARS)}\n…（内容过长，已截断至前 ${MAX_INLINE_CHARS} 字）` : decoded,
            note: truncated ? '文本较长已截断，同机建议改贴绝对路径' : undefined,
          });
          continue;
        }
      } catch {
        // 读取失败降级为仅元信息提示
      }
    }

    const reason =
      file.size > MAX_INLINE_BYTES
        ? `超过 ${Math.round(MAX_INLINE_BYTES / 1024)}KB 跨机内联上限，同机请改贴本地绝对路径供 AI 直读`
        : '非纯文本文件无法直接内联，同机请改贴本地绝对路径供 AI 直读';
    attachments.push({
      id,
      name: file.name,
      sizeBytes: file.size,
      note: reason,
    });
    warnings.push(`「${file.name}」${reason}`);
  }

  return { attachments, warnings };
}

export function formatAttachmentsBlock(attachments: MessageFileAttachment[]): string {
  if (!attachments || attachments.length === 0) return '';
  const pathItems = attachments.filter((a) => Boolean(a.path && !a.content));
  const inlineItems = attachments.filter((a) => typeof a.content === 'string' && a.content.length > 0);
  const metaOnlyItems = attachments.filter((a) => !a.path && (!a.content || a.content.length === 0));

  const sections: string[] = [];
  if (pathItems.length > 0) {
    const lines = pathItems.map((a) => `- \`${a.name}\`：\`${a.path}\``);
    sections.push(`【附带文件（同机可直接读取）】\n${lines.join('\n')}`);
  }
  for (const item of inlineItems) {
    const ext = getExt(item.name);
    const fence = item.content!.includes('```') ? '~~~~' : '```';
    const header = item.path
      ? `【附带文件内容：${item.name}（路径：${item.path}）】`
      : `【附带文件内容：${item.name}${item.sizeBytes ? `（${formatBytes(item.sizeBytes)}）` : ''}】`;
    sections.push(`${header}\n${fence}${ext}\n${item.content}\n${fence}`);
  }
  if (metaOnlyItems.length > 0) {
    const lines = metaOnlyItems.map(
      (a) => `- ${a.name}${a.sizeBytes ? `（${formatBytes(a.sizeBytes)}）` : ''}${a.note ? `：${a.note}` : ''}`
    );
    sections.push(`【附带文件说明】\n${lines.join('\n')}`);
  }
  return sections.join('\n\n');
}
