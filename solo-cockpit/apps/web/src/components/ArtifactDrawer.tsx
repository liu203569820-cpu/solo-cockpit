import { useEffect, useState } from 'react';
import { Code2, FileCode, FileImage, FileJson, FileText, FolderOpen, GitCompare, X } from 'lucide-react';
import type { SessionArtifactItem, SessionArtifactPreview } from '@cockpit/contracts';
import { buildLocalImageUrl, fetchArtifactPreview } from '../core/api.js';
import { MarkdownBody } from './MarkdownBody.js';

interface ArtifactDrawerProps {
  nodeId: string;
  cwd?: string;
  artifacts: SessionArtifactItem[];
  drawerMode?: boolean;
  onClose: () => void;
  onToast: (level: 'ok' | 'err' | 'info' | 'warn', text: string) => void;
}

function artifactIcon(kind: SessionArtifactItem['kind']) {
  if (kind === 'image') return <FileImage className="w-3.5 h-3.5 shrink-0" style={{ color: '#a371f7' }} />;
  if (kind === 'markdown') return <FileText className="w-3.5 h-3.5 shrink-0" style={{ color: '#58a6ff' }} />;
  if (kind === 'json') return <FileJson className="w-3.5 h-3.5 shrink-0" style={{ color: '#f0a020' }} />;
  if (kind === 'code') return <FileCode className="w-3.5 h-3.5 shrink-0" style={{ color: '#3fb950' }} />;
  return <Code2 className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--muted)' }} />;
}

function formatSize(bytes?: number): string {
  if (bytes === undefined) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function ArtifactDrawer({ nodeId, cwd, artifacts, drawerMode = false, onClose, onToast }: ArtifactDrawerProps) {
  const [selectedPath, setSelectedPath] = useState<string>('');
  const [viewMode, setViewMode] = useState<'rendered' | 'content' | 'diff'>('content');
  const [loading, setLoading] = useState(false);
  const [preview, setPreview] = useState<SessionArtifactPreview | null>(null);

  useEffect(() => {
    if (artifacts.length === 0) {
      setSelectedPath('');
      setPreview(null);
      return;
    }
    if (!artifacts.some((a) => a.path === selectedPath)) {
      setSelectedPath(artifacts[0]!.path);
    }
  }, [artifacts, selectedPath]);

  useEffect(() => {
    if (!selectedPath) return;
    let alive = true;
    setLoading(true);
    void fetchArtifactPreview({ nodeId, filePath: selectedPath, cwd, mode: 'content' })
      .then((res) => {
        if (!alive) return;
        setPreview(res);
        setViewMode(res.diff ? 'diff' : res.kind === 'markdown' ? 'rendered' : 'content');
      })
      .catch((err) => {
        if (!alive) return;
        setPreview({
          path: selectedPath,
          name: selectedPath.split(/[\\/]/).pop() ?? selectedPath,
          kind: 'file',
          error: err instanceof Error ? err.message : '加载产物失败',
        });
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [nodeId, selectedPath, cwd]);

  const openFolder = async (filePath: string) => {
    try {
      await fetchArtifactPreview({ nodeId, filePath, cwd, mode: 'open_folder' });
      onToast('ok', '已在电脑上打开文件所在目录');
    } catch (err) {
      onToast('err', err instanceof Error ? err.message : '打开目录失败');
    }
  };

  return (
    <aside
      data-testid="artifact-drawer"
      data-drawer-mode={drawerMode ? 'overlay' : 'docked'}
      className={
        drawerMode
          ? 'w-full h-full min-w-0 border-l flex flex-col min-h-0 shadow-2xl'
          : 'w-[380px] max-w-[40vw] shrink-0 border-l flex flex-col min-h-0'
      }
      style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
    >
      <div className="h-12 px-3 border-b flex items-center justify-between shrink-0" style={{ borderColor: 'var(--border)' }}>
        <div className="flex items-center gap-1.5 text-xs font-semibold">
          <span>📁 产物与改动文件</span>
          <span className="px-1.5 py-0.5 rounded-full text-[11px]" style={{ background: 'var(--panel-2)', color: 'var(--muted)' }}>
            {artifacts.length}
          </span>
        </div>
        <button
          onClick={onClose}
          className="p-1 rounded hover:opacity-80 cursor-pointer"
          style={{ color: 'var(--muted)' }}
          title="收起产物栏"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {artifacts.length === 0 ? (
        <div className="flex-1 flex flex-col items-center justify-center p-6 text-center text-xs gap-2" style={{ color: 'var(--muted)' }}>
          <FileText className="w-8 h-8 opacity-40" />
          <div>当前会话还没有生成或修改文件</div>
          <div className="text-[11px] opacity-80">AI 创建报告、修改代码或输出图片后，会自动出现在这里供你一键预览。</div>
        </div>
      ) : (
        <>
          {/* 上半区：产物清单 */}
          <div className="max-h-[34%] overflow-y-auto border-b p-2 space-y-1 shrink-0" style={{ borderColor: 'var(--border)' }}>
            {artifacts.map((a) => {
              const active = a.path === selectedPath;
              return (
                <button
                  key={a.path}
                  onClick={() => setSelectedPath(a.path)}
                  className="w-full text-left px-2.5 py-2 rounded-lg border transition flex items-center justify-between gap-2 cursor-pointer"
                  style={{
                    background: active ? 'rgba(88,166,255,0.14)' : 'var(--bg)',
                    borderColor: active ? 'var(--accent)' : 'transparent',
                  }}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {artifactIcon(a.kind)}
                    <div className="min-w-0">
                      <div className="text-xs font-medium truncate" style={{ color: 'var(--text)' }}>
                        {a.name}
                      </div>
                      <div className="text-[10px] truncate" style={{ color: 'var(--muted)' }}>
                        {a.relPath ?? a.path}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span
                      className="px-1.5 py-0.5 rounded text-[10px]"
                      style={{
                        background: a.status === 'created' ? 'rgba(63,185,80,0.16)' : 'rgba(240,160,32,0.16)',
                        color: a.status === 'created' ? 'var(--run)' : 'var(--appr)',
                      }}
                    >
                      {a.status === 'created' ? '新建' : '已改'}
                    </span>
                    {a.sizeBytes !== undefined && (
                      <span className="text-[10px] font-mono-cn" style={{ color: 'var(--muted)' }}>
                        {formatSize(a.sizeBytes)}
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>

          {/* 下半区：文件内容 / Diff / 图片预览 */}
          <div className="flex-1 flex flex-col min-h-0">
            <div
              className="px-3 py-2 border-b flex items-center justify-between gap-2 shrink-0"
              style={{ borderColor: 'var(--border)', background: 'var(--panel-2)' }}
            >
              <div className="flex items-center gap-1.5 min-w-0">
                {preview?.kind === 'markdown' && (
                  <button
                    onClick={() => setViewMode('rendered')}
                    className="px-2 py-0.5 rounded text-[11px] cursor-pointer"
                    style={{
                      background: viewMode === 'rendered' ? '#1f6feb' : 'transparent',
                      color: viewMode === 'rendered' ? '#fff' : 'var(--muted)',
                    }}
                  >
                    排版预览
                  </button>
                )}
                <button
                  onClick={() => setViewMode('content')}
                  className="px-2 py-0.5 rounded text-[11px] cursor-pointer"
                  style={{
                    background: viewMode === 'content' ? '#1f6feb' : 'transparent',
                    color: viewMode === 'content' ? '#fff' : 'var(--muted)',
                  }}
                >
                  {preview?.kind === 'markdown' ? '源码' : '文件内容'}
                </button>
                {preview?.diff && (
                  <button
                    onClick={() => setViewMode('diff')}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] cursor-pointer"
                    style={{
                      background: viewMode === 'diff' ? '#1f6feb' : 'transparent',
                      color: viewMode === 'diff' ? '#fff' : 'var(--muted)',
                    }}
                  >
                    <GitCompare className="w-3 h-3" />
                    改动对比
                  </button>
                )}
              </div>
              {selectedPath && (
                <button
                  onClick={() => void openFolder(selectedPath)}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] cursor-pointer hover:opacity-90 shrink-0"
                  style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                  title="在电脑资源管理器中定位此文件"
                >
                  <FolderOpen className="w-3 h-3" />
                  打开目录
                </button>
              )}
            </div>

            <div className="flex-1 overflow-auto p-3 text-xs">
              {loading ? (
                <div className="text-center py-8" style={{ color: 'var(--muted)' }}>
                  正在读取文件预览…
                </div>
              ) : preview?.error ? (
                <div className="rounded-lg border p-3" style={{ borderColor: 'var(--border)', color: 'var(--appr)' }}>
                  {preview.error}
                </div>
              ) : preview?.kind === 'image' ? (
                <div className="space-y-2">
                  <div
                    className="rounded-lg border p-2 flex items-center justify-center"
                    style={{
                      borderColor: 'var(--border)',
                      backgroundImage:
                        'linear-gradient(45deg, rgba(128,128,128,0.14) 25%, transparent 25%), ' +
                        'linear-gradient(-45deg, rgba(128,128,128,0.14) 25%, transparent 25%), ' +
                        'linear-gradient(45deg, transparent 75%, rgba(128,128,128,0.14) 75%), ' +
                        'linear-gradient(-45deg, transparent 75%, rgba(128,128,128,0.14) 75%)',
                      backgroundSize: '16px 16px',
                      backgroundPosition: '0 0, 0 8px, 8px -8px, -8px 0px',
                      backgroundColor: 'var(--bg)',
                    }}
                  >
                    <img
                      src={preview.dataUrl || buildLocalImageUrl({ filePath: selectedPath, nodeId, cwd })}
                      alt={preview.name}
                      className="max-w-full max-h-[60vh] object-contain rounded"
                    />
                  </div>
                  <div className="flex items-center justify-between gap-2 text-[11px]" style={{ color: 'var(--muted)' }}>
                    <span className="truncate font-mono-cn" title={preview.path}>{preview.path}</span>
                    <a
                      href={buildLocalImageUrl({ filePath: selectedPath, nodeId, cwd })}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="shrink-0 underline"
                      style={{ color: 'var(--accent)' }}
                    >
                      新窗口查看原图
                    </a>
                  </div>
                </div>
              ) : viewMode === 'diff' && preview?.diff ? (
                <pre className="font-mono-cn text-[11px] leading-5 whitespace-pre-wrap break-all">
                  {preview.diff.split('\n').map((line, i) => {
                    const color = line.startsWith('+')
                      ? '#3fb950'
                      : line.startsWith('-')
                        ? '#f85149'
                        : line.startsWith('@@')
                          ? '#58a6ff'
                          : 'var(--text)';
                    const bg = line.startsWith('+')
                      ? 'rgba(63,185,80,0.1)'
                      : line.startsWith('-')
                        ? 'rgba(248,81,73,0.1)'
                        : 'transparent';
                    return (
                      <div key={i} style={{ color, background: bg }} className="px-1">
                        {line || ' '}
                      </div>
                    );
                  })}
                </pre>
              ) : viewMode === 'rendered' && preview?.content ? (
                <div className="text-[12.5px] leading-6">
                  <MarkdownBody text={preview.content} mediaContext={{ nodeId, cwd }} />
                </div>
              ) : (
                <div className="space-y-2">
                  {preview?.truncated && (
                    <div className="text-[11px] px-2 py-1 rounded" style={{ background: 'rgba(240,160,32,0.14)', color: 'var(--appr)' }}>
                      文件较大，当前仅预览前 160 KB；点右上角「打开目录」查看完整文件。
                    </div>
                  )}
                  <pre className="font-mono-cn text-[11px] leading-5 whitespace-pre-wrap break-words" style={{ color: 'var(--text)' }}>
                    {preview?.content ?? '（空文件）'}
                  </pre>
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </aside>
  );
}
