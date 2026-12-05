import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomToken } from '@cockpit/contracts';
import { HubDatabase, hashSecret } from './db.js';

export interface AuthContext {
  actorId: string;
  actorKind: 'human' | 'brain_mcp' | 'node';
  csrfToken?: string;
  nodeId?: string;
  scopes?: string[];
}

export interface AuthConfig {
  allowedHosts: Set<string>;
  allowedOrigins: Set<string>;
  secureCookie: boolean;
}

export class AuthService {
  private desktopBridgeToken?: string;

  constructor(
    private readonly db: HubDatabase,
    private readonly config: AuthConfig
  ) {}

  /** 设置仅限本机环回（127.0.0.1 / ::1）受信任桌面宿主插件后端使用的桥接令牌（绝不暴露给浏览器 JS 或 MCP） */
  public setDesktopBridgeToken(token: string): void {
    this.desktopBridgeToken = token;
  }

  public isDesktopBridgeRequest(req: IncomingMessage): boolean {
    if (!this.desktopBridgeToken) return false;
    const raw = req.headers['x-cockpit-desktop-bridge'];
    if (typeof raw !== 'string' || !raw.startsWith('cockpit_dsh_')) return false;
    // 严格仅限本机环回 TCP 连接，且禁止带浏览器跨源 Origin
    const remote = req.socket.remoteAddress ?? '';
    const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
    if (!isLoopback || req.headers.origin) return false;
    const a = Buffer.from(raw, 'utf8');
    const b = Buffer.from(this.desktopBridgeToken, 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  /** 生成一次性短期配对码（用于首次人类登录 / 新节点配对 / 外部 MCP 签发） */
  public issuePairingCode(kind: 'human' | 'node' | 'mcp', opts?: { targetId?: string; label?: string; ttlMs?: number }): string {
    const raw = `cockpit_pair_${randomToken(18)}`;
    const now = Date.now();
    const expiresAt = now + (opts?.ttlMs ?? 15 * 60_000);
    this.db.db
      .prepare(
        `INSERT INTO pairing_codes (code_hash, kind, target_id, label, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(hashSecret(raw), kind, opts?.targetId ?? null, opts?.label ?? null, expiresAt, now);
    return raw;
  }

  /** 直接注册/签发受管节点独立可轮换凭据（本地引导或配对换取） */
  public issueNodeToken(nodeId: string, label: string): string {
    const raw = `cockpit_node_${randomToken(24)}`;
    const now = Date.now();
    this.db.db
      .prepare(
        `INSERT INTO node_tokens (node_id, token_hash, label, revoked_at, created_at)
         VALUES (?, ?, ?, NULL, ?)
         ON CONFLICT(node_id) DO UPDATE SET token_hash = excluded.token_hash, label = excluded.label, revoked_at = NULL`
      )
      .run(nodeId, hashSecret(raw), label, now);
    return raw;
  }

  public revokeNodeToken(nodeId: string): void {
    const now = Date.now();
    this.db.db.prepare('UPDATE node_tokens SET revoked_at = ? WHERE node_id = ?').run(now, nodeId);
    this.db.db.prepare(`UPDATE nodes SET status = 'revoked' WHERE node_id = ?`).run(nodeId);
  }

  /** 签发外部 MCP 主脑受限凭据（与人类会话、Node 凭据严格不可互换，绝无审批权） */
  public issueMcpToken(actorId: string, scopes: string[]): string {
    const raw = `cockpit_mcp_${randomToken(24)}`;
    this.db.db
      .prepare('INSERT INTO mcp_tokens (token_hash, actor_id, scopes_json, created_at) VALUES (?, ?, ?, ?)')
      .run(hashSecret(raw), actorId, JSON.stringify(scopes), Date.now());
    return raw;
  }

  /** 用一次性人类配对码换取 HttpOnly/SameSite Cookie + CSRF 令牌 */
  public exchangeHumanPairingCode(code: string): { ok: true; sessionToken: string; csrfToken: string; expiresAt: number } | { ok: false; error: string } {
    return this.db.transaction(() => {
      const hash = hashSecret(code.trim());
      const now = Date.now();
      const row = this.db.db
        .prepare('SELECT * FROM pairing_codes WHERE code_hash = ? AND kind = ?')
        .get(hash, 'human') as Record<string, unknown> | undefined;
      if (!row) return { ok: false as const, error: '配对码无效' };
      if (row.consumed_at) return { ok: false as const, error: '配对码已被核销，不能重复使用' };
      if (Number(row.expires_at) < now) return { ok: false as const, error: '配对码已过期' };

      this.db.db.prepare('UPDATE pairing_codes SET consumed_at = ? WHERE code_hash = ?').run(now, hash);
      const sessionToken = `cockpit_sess_${randomToken(24)}`;
      const csrfToken = randomToken(18);
      const expiresAt = now + 7 * 24 * 3600_000;
      this.db.db
        .prepare('INSERT INTO human_sessions (session_hash, csrf_token, actor_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(hashSecret(sessionToken), csrfToken, 'human:owner', expiresAt, now);
      return { ok: true as const, sessionToken, csrfToken, expiresAt };
    });
  }

  /** 用一次性节点配对码换取绑定 nodeId 的独立凭据 */
  public exchangeNodePairingCode(code: string, requestedNodeId?: string, label?: string): { ok: true; nodeId: string; nodeToken: string } | { ok: false; error: string } {
    return this.db.transaction(() => {
      const hash = hashSecret(code.trim());
      const now = Date.now();
      const row = this.db.db.prepare('SELECT * FROM pairing_codes WHERE code_hash = ? AND kind = ?').get(hash, 'node') as
        | Record<string, unknown>
        | undefined;
      if (!row || row.consumed_at || Number(row.expires_at) < now) {
        return { ok: false as const, error: '节点配对码无效或已过期' };
      }
      const nodeId = (row.target_id ? String(row.target_id) : requestedNodeId) || `node_${randomToken(6)}`;
      const nodeLabel = label || (row.label ? String(row.label) : nodeId);
      this.db.db.prepare('UPDATE pairing_codes SET consumed_at = ? WHERE code_hash = ?').run(now, hash);
      const nodeToken = this.issueNodeToken(nodeId, nodeLabel);
      return { ok: true as const, nodeId, nodeToken };
    });
  }

  public setSessionCookie(res: ServerResponse, sessionToken: string, maxAgeSec = 7 * 24 * 3600): void {
    const parts = [
      `cockpit_session=${encodeURIComponent(sessionToken)}`,
      'HttpOnly',
      'SameSite=Strict',
      'Path=/',
      `Max-Age=${maxAgeSec}`,
    ];
    if (this.config.secureCookie) parts.push('Secure');
    res.setHeader('Set-Cookie', parts.join('; '));
  }

  public validateHostAndOrigin(req: IncomingMessage, requireOrigin: boolean): { ok: true } | { ok: false; error: string } {
    const host = (req.headers.host ?? '').toLowerCase();
    if (!host || !this.config.allowedHosts.has(host)) {
      return { ok: false, error: `拒绝非法 Host 头: ${host || '(空)'}` };
    }
    const origin = req.headers.origin;
    if (origin) {
      if (!this.config.allowedOrigins.has(origin.toLowerCase())) {
        return { ok: false, error: `拒绝跨源请求 Origin: ${origin}` };
      }
    } else if (requireOrigin) {
      return { ok: false, error: '缺少必需的 Origin 头' };
    }
    return { ok: true };
  }

  public parseCookies(req: IncomingMessage): Record<string, string> {
    const raw = req.headers.cookie;
    const out: Record<string, string> = {};
    if (!raw) return out;
    for (const part of raw.split(';')) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      out[k] = decodeURIComponent(v);
    }
    return out;
  }

  public verifyHumanRequest(req: IncomingMessage, requireCsrf: boolean): AuthContext | null {
    // 若是本机 DeepSeek Harness 桌面宿主后端经宿主认证后转发的受信任桥接请求，直接授予人类会话身份（不暴露给 LLM/MCP）
    if (this.isDesktopBridgeRequest(req)) {
      return { actorId: 'human:dsh-desktop', actorKind: 'human', csrfToken: 'dsh-bridge' };
    }
    const cookies = this.parseCookies(req);
    const token = cookies['cockpit_session'];
    if (!token || !token.startsWith('cockpit_sess_')) return null;
    const row = this.db.db.prepare('SELECT * FROM human_sessions WHERE session_hash = ?').get(hashSecret(token)) as
      | Record<string, unknown>
      | undefined;
    if (!row || Number(row.expires_at) < Date.now()) return null;
    const csrf = String(row.csrf_token);
    if (requireCsrf) {
      const provided = String(req.headers['x-cockpit-csrf'] ?? '');
      if (!provided || provided !== csrf) return null;
    }
    return { actorId: String(row.actor_id), actorKind: 'human', csrfToken: csrf };
  }

  public verifyNodeBearer(req: IncomingMessage): AuthContext | null {
    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith('Bearer ')) return null;
    const raw = auth.slice(7).trim();
    if (!raw.startsWith('cockpit_node_')) return null;
    const row = this.db.db.prepare('SELECT * FROM node_tokens WHERE token_hash = ? AND revoked_at IS NULL').get(hashSecret(raw)) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return { actorId: `node:${String(row.node_id)}`, actorKind: 'node', nodeId: String(row.node_id) };
  }

  public verifyMcpBearer(req: IncomingMessage): AuthContext | null {
    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith('Bearer ')) return null;
    const raw = auth.slice(7).trim();
    if (!raw.startsWith('cockpit_mcp_')) return null;
    const row = this.db.db.prepare('SELECT * FROM mcp_tokens WHERE token_hash = ? AND revoked_at IS NULL').get(hashSecret(raw)) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return {
      actorId: String(row.actor_id),
      actorKind: 'brain_mcp',
      scopes: JSON.parse(String(row.scopes_json)),
    };
  }
}
