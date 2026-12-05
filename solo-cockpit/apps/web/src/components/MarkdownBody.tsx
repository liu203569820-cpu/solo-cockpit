import { Fragment, useState, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';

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

/** 纯 React 零 XSS 风险行内格式化：**粗体**、`行内代码`、[链接](url) */
function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const regex = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\((https?:\/\/[^\s)]+)\))/g;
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
    } else if (token.startsWith('[')) {
      const m = token.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/);
      if (m) {
        nodes.push(
          <a
            key={`a${k++}`}
            href={m[2]}
            target="_blank"
            rel="noopener noreferrer"
            className="underline"
            style={{ color: 'var(--accent)' }}
          >
            {m[1]}
          </a>
        );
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

/** 轻量高颜 Markdown 渲染器（零外部依赖、防 XSS、支持代码块一键复制与表格） */
export function MarkdownBody({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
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
          {renderInline(hMatch[2]!)}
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
                    {renderInline(h)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri} style={{ background: ri % 2 === 1 ? 'rgba(127,127,127,0.05)' : 'transparent' }}>
                  {headers.map((_, ci) => (
                    <td key={ci} className="px-2.5 py-1.5 border-b align-top" style={{ borderColor: 'var(--border)' }}>
                      {renderInline(r[ci] ?? '')}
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
            <div key={qi}>{renderInline(ql)}</div>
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
            <li key={ii}>{renderInline(it)}</li>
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
            <li key={ii}>{renderInline(it)}</li>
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
            {renderInline(pl)}
          </Fragment>
        ))}
      </p>
    );
  }

  return <div className="space-y-0.5">{blocks}</div>;
}
