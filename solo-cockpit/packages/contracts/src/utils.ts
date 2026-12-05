import { createHash, randomBytes } from 'node:crypto';

/** 规范化 JSON 序列化（递归按键名排序，保证请求摘要与参数比对完全确定） */
export function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalStringify(item)).join(',') + ']';
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return '{' + entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalStringify(v)}`).join(',') + '}';
}

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function digestObject(value: unknown): string {
  return sha256Hex(canonicalStringify(value));
}

export function randomId(prefix: string, bytes = 8): string {
  return `${prefix}_${randomBytes(bytes).toString('hex')}`;
}

export function randomToken(bytes = 24): string {
  return randomBytes(bytes).toString('base64url');
}

/** 粗略估算中英文混合 Token 数（仅作快照裁剪参考；厂商回执为主真源） */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk++;
  }
  const other = text.length - cjk;
  return Math.ceil(cjk * 1.5 + other / 4);
}

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\b(sk-[A-Za-z0-9_-]{16,})\b/g, '[已脱敏:API_KEY]'],
  [/\b(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[已脱敏:GH_TOKEN]'],
  [/\b(AIza[0-9A-Za-z_-]{30,})\b/g, '[已脱敏:GOOGLE_KEY]'],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[已脱敏:BEARER]'],
  [/(cockpit_(?:sess|node|mcp|pair)_[A-Za-z0-9_-]{8,})/g, '[已脱敏:COCKPIT_TOKEN]'],
  [/((?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*["']?)[^\s"',;}{]{8,}/gi, '$1[已脱敏]'],
];

/** 递归/文本脱敏：确保控制面凭据与密钥永不落入事件流、日志、快照或模型上下文 */
export function redactText(text: string): string {
  let out = text;
  for (const [re, rep] of SECRET_PATTERNS) {
    out = out.replace(re, rep);
  }
  return out;
}

export function redactUnknown<T>(val: T): T {
  if (typeof val === 'string') return redactText(val) as unknown as T;
  if (Array.isArray(val)) return val.map((v) => redactUnknown(v)) as unknown as T;
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (/^(token|secret|apiKey|api_key|password|authorization|cookie|csrfToken)$/i.test(k)) {
        out[k] = '[已脱敏]';
      } else {
        out[k] = redactUnknown(v);
      }
    }
    return out as T;
  }
  return val;
}

/** 检测任务依赖 DAG 是否存在环或引用了不存在的节点 */
export function validateDag(nodes: Array<{ id: string; dependsOn: string[] }>): { ok: true } | { ok: false; reason: string } {
  const map = new Map<string, string[]>();
  for (const n of nodes) map.set(n.id, n.dependsOn);
  for (const n of nodes) {
    for (const dep of n.dependsOn) {
      if (!map.has(dep)) return { ok: false, reason: `依赖项不存在: ${n.id} -> ${dep}` };
      if (dep === n.id) return { ok: false, reason: `存在自依赖环: ${n.id}` };
    }
  }
  const state = new Map<string, 0 | 1 | 2>(); // 0未访 1访问中 2完成
  const dfs = (id: string): boolean => {
    state.set(id, 1);
    for (const dep of map.get(id) ?? []) {
      const s = state.get(dep) ?? 0;
      if (s === 1) return false;
      if (s === 0 && !dfs(dep)) return false;
    }
    state.set(id, 2);
    return true;
  };
  for (const n of nodes) {
    if ((state.get(n.id) ?? 0) === 0 && !dfs(n.id)) {
      return { ok: false, reason: `任务依赖存在环路（涉及 ${n.id}）` };
    }
  }
  return { ok: true };
}
