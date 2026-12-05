import { useState } from 'react';
import { ShieldCheck, KeyRound } from 'lucide-react';
import { pairWithCode } from '../core/api.js';

export function PairingGate({ onPaired }: { onPaired: () => void }) {
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!code.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await pairWithCode(code.trim());
      if (!res.ok) {
        setError(res.error ?? '配对失败');
      } else {
        onPaired();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '网络异常');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="h-full w-full flex items-center justify-center p-4" style={{ background: 'var(--bg)' }}>
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-md rounded-xl border p-6 space-y-4 shadow-2xl"
        style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
      >
        <div className="flex items-center gap-3">
          <div className="p-2.5 rounded-lg" style={{ background: 'rgba(88,166,255,0.14)', color: 'var(--accent)' }}>
            <ShieldCheck className="w-6 h-6" />
          </div>
          <div>
            <h1 className="text-base font-semibold">solo-cockpit 安全配对</h1>
            <p className="text-xs" style={{ color: 'var(--muted)' }}>
              一次性配对码换取 HttpOnly + SameSite 会话与 CSRF 令牌（绝不经 URL 传凭据）
            </p>
          </div>
        </div>

        <div className="space-y-1.5">
          <label className="text-xs font-medium flex items-center gap-1.5" style={{ color: 'var(--muted)' }}>
            <KeyRound className="w-3.5 h-3.5" />
            从 Hub 终端或 <code className="font-mono-cn">bootstrap/local-credentials.json</code> 复制配对码
          </label>
          <input
            type="password"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="cockpit_pair_..."
            autoFocus
            className="w-full rounded-lg border px-3 py-2 text-sm font-mono-cn outline-none focus:ring-2"
            style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
          />
        </div>

        {error && (
          <div className="rounded-md px-3 py-2 text-xs border" style={{ background: 'rgba(248,81,73,0.12)', borderColor: 'var(--fail)', color: 'var(--fail)' }}>
            {error}
          </div>
        )}

        <button
          type="submit"
          disabled={busy || !code.trim()}
          className="w-full rounded-lg py-2 text-sm font-medium cursor-pointer disabled:opacity-50"
          style={{ background: '#1f6feb', color: '#fff' }}
        >
          {busy ? '正在核销配对码…' : '配对并进入控制台'}
        </button>
      </form>
    </div>
  );
}
