import type {
  CommandRecord,
  CommandRequest,
  ExternalChatMessage,
  ExternalSessionDetail,
  ExternalSessionSummary,
  ExternalToolKind,
  RoomSquadPresetId,
  RoomTacticalRoleId,
  SessionArtifactPreview,
  SnapshotResponse,
  UiWsServerMsg,
} from '@cockpit/contracts';
import { createSingleFlight } from './topic-workflow.js';
import { fetchDshChatResponse } from './dsh-room-turn.js';

const dispatchPlanSingleFlight = createSingleFlight();

const dshAppMatch =
  typeof window !== 'undefined' ? window.location.pathname.match(/^(.*\/api\/solo-cockpit)\/app(?:\/.*)?$/) : null;
export const DSH_PLUGIN_BASE = dshAppMatch ? dshAppMatch[1]! : '';
export const IS_DSH_EMBEDDED = Boolean(DSH_PLUGIN_BASE);
const API_ROOT = DSH_PLUGIN_BASE ? `${DSH_PLUGIN_BASE}/hub` : '';

function apiUrl(path: string): string {
  return `${API_ROOT}${path}`;
}

/** 构造受鉴权本地/节点图片直出 URL（自动兼容独立浏览器与 DSH 嵌入式插件模式） */
export function buildLocalImageUrl(opts: {
  filePath: string;
  nodeId?: string;
  cwd?: string;
  download?: boolean;
}): string {
  const qs = new URLSearchParams();
  qs.set('path', opts.filePath);
  if (opts.nodeId) qs.set('nodeId', opts.nodeId);
  if (opts.cwd) qs.set('cwd', opts.cwd);
  if (opts.download) qs.set('download', '1');
  return apiUrl(`/api/sessions/image?${qs.toString()}`);
}

function writeHeaders(includeCsrf = true): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (includeCsrf && csrfToken) headers['X-Cockpit-Csrf'] = csrfToken;
  if (IS_DSH_EMBEDDED) headers['x-solo-cockpit-workbench'] = '1';
  return headers;
}

let csrfToken = '';
let ws: WebSocket | null = null;
let es: EventSource | null = null;
let currentStreamId = '';
let lastAppliedSeq = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectCount = 0;

export async function openStandaloneWindow(): Promise<void> {
  if (!IS_DSH_EMBEDDED) {
    window.open(window.location.href, '_blank', 'noopener');
    return;
  }
  const res = await fetch(`${DSH_PLUGIN_BASE}/open-standalone`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'x-solo-cockpit-workbench': '1' },
    body: '{}',
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error ?? `弹出独立窗口失败 (${res.status})`);
  }
}

export function setCsrfToken(token: string): void {
  csrfToken = token;
}

export function getCsrfToken(): string {
  return csrfToken;
}

export function generateCommandId(prefix = 'cmd'): string {
  const rand = crypto.getRandomValues(new Uint8Array(6));
  const hex = Array.from(rand, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${Date.now().toString(36)}_${hex}`;
}

export async function checkSession(): Promise<{ authenticated: boolean; csrfToken?: string; actorId?: string }> {
  const res = await fetch(apiUrl('/api/auth/session'), { credentials: 'same-origin', cache: 'no-store' });
  const data = (await res.json()) as { authenticated: boolean; csrfToken?: string; actorId?: string };
  if (data.csrfToken) csrfToken = data.csrfToken;
  return data;
}

export async function pairWithCode(pairingCode: string): Promise<{ ok: boolean; error?: string; csrfToken?: string }> {
  const res = await fetch(apiUrl('/api/auth/pair'), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(false),
    body: JSON.stringify({ pairingCode }),
  });
  const data = (await res.json()) as { ok?: boolean; error?: string; csrfToken?: string };
  if (!res.ok) return { ok: false, error: data.error ?? `登录失败 (${res.status})` };
  if (data.csrfToken) csrfToken = data.csrfToken;
  return { ok: true, csrfToken: data.csrfToken };
}

export async function fetchSnapshot(): Promise<SnapshotResponse> {
  const res = await fetch(apiUrl('/api/snapshot'), { credentials: 'same-origin', cache: 'no-store' });
  if (!res.ok) throw new Error(`获取快照失败 (${res.status})`);
  const snap = (await res.json()) as SnapshotResponse;
  // A snapshot fetched during an event batch must not rewind the event cursor.
  lastAppliedSeq = currentStreamId === snap.streamId ? Math.max(lastAppliedSeq, snap.snapshotSeq) : snap.snapshotSeq;
  currentStreamId = snap.streamId;
  return snap;
}

/** 幂等提交意图（带稳定 commandId + CSRF + 乐观版本） */
export async function submitCommand(
  req: Omit<CommandRequest, 'commandId'> & { commandId?: string }
): Promise<{ command: CommandRecord; data?: Record<string, unknown> }> {
  const body: CommandRequest = { ...req, commandId: req.commandId ?? generateCommandId(req.kind.replace('.', '_')) };
  const res = await fetch(apiUrl('/api/commands'), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as { command?: CommandRecord; data?: Record<string, unknown>; error?: string };
  if (!res.ok) {
    throw new Error(data.error ?? `命令提交失败 (${res.status})`);
  }
  return { command: data.command!, data: data.data };
}

export async function issueNodePairing(nodeId: string, label: string): Promise<{ pairingCode: string; expiresInSec: number }> {
  const res = await fetch(apiUrl('/api/auth/issue-node-pairing'), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify({ nodeId, label }),
  });
  const data = (await res.json()) as { pairingCode?: string; expiresInSec?: number; error?: string };
  if (!res.ok) throw new Error(data.error ?? '签发节点配对码失败');
  return { pairingCode: data.pairingCode!, expiresInSec: data.expiresInSec ?? 900 };
}

export async function issueMcpToken(actorId: string): Promise<{ mcpToken: string; note: string }> {
  const res = await fetch(apiUrl('/api/auth/issue-mcp-token'), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify({ actorId }),
  });
  const data = (await res.json()) as { mcpToken?: string; note?: string; error?: string };
  if (!res.ok) throw new Error(data.error ?? '签发 MCP 凭据失败');
  return { mcpToken: data.mcpToken!, note: data.note ?? '' };
}

export async function triggerConsistentBackup(): Promise<{ backupDbPath: string; lastGlobalSeq: number; artifactCount: number }> {
  const res = await fetch(apiUrl('/api/backup'), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify({}),
  });
  const data = (await res.json()) as { backupDbPath?: string; lastGlobalSeq?: number; artifactCount?: number; error?: string };
  if (!res.ok) throw new Error(data.error ?? '备份失败');
  return { backupDbPath: data.backupDbPath!, lastGlobalSeq: data.lastGlobalSeq ?? 0, artifactCount: data.artifactCount ?? 0 };
}

export async function postRoomTurn(roomId: string, body: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/turns`), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`记录房间回合失败 (${res.status})`);
  return res.json();
}

/** 正交标题锁：手改群名或恢复自动命名 */
export async function renameRoomTitle(
  roomId: string,
  opts: { mode: 'manual' | 'auto_restore'; title?: string }
): Promise<{ ok: boolean; room: import('@cockpit/contracts').RoomRecord }> {
  const res = await fetch(apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/title`), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify(opts),
  });
  const data = (await res.json()) as { ok?: boolean; room?: import('@cockpit/contracts').RoomRecord; error?: string };
  if (!res.ok || !data.room) throw new Error(data.error ?? `修改群名失败 (${res.status})`);
  return { ok: true, room: data.room };
}

/** 编辑提案正文（带乐观 baseVersion 校验，旧版编辑服务端报 409 冲突） */
export async function updateRoomProposal(
  roomId: string,
  opts: { proposalText: string; baseVersion: number }
): Promise<{ ok: boolean; changed: boolean; room: import('@cockpit/contracts').RoomRecord }> {
  const res = await fetch(apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/proposal`), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify(opts),
  });
  const data = (await res.json()) as { ok?: boolean; changed?: boolean; room?: import('@cockpit/contracts').RoomRecord; error?: string };
  if (!res.ok || !data.room) throw new Error(data.error ?? `更新提案失败 (${res.status})`);
  return { ok: true, changed: Boolean(data.changed), room: data.room };
}

/** 更换主持（递增 hostTerm 防任期 ABA） */
export async function changeRoomHost(
  roomId: string,
  newHostRunId: string
): Promise<{ ok: boolean; room: import('@cockpit/contracts').RoomRecord }> {
  const res = await fetch(apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/host`), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify({ newHostRunId }),
  });
  const data = (await res.json()) as { ok?: boolean; room?: import('@cockpit/contracts').RoomRecord; error?: string };
  if (!res.ok || !data.room) throw new Error(data.error ?? `更换主持失败 (${res.status})`);
  return { ok: true, room: data.room };
}

/** 切换讨论组成员在线 / 离线状态（离线不缩减共识分母，恢复在线后自动续推发言） */
export async function setRoomParticipantOnline(
  roomId: string,
  runId: string,
  online: boolean
): Promise<{ ok: boolean; room: import('@cockpit/contracts').RoomRecord }> {
  const res = await fetch(apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/online`), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify({ runId, online }),
  });
  const data = (await res.json()) as { ok?: boolean; room?: import('@cockpit/contracts').RoomRecord; error?: string };
  if (!res.ok || !data.room) throw new Error(data.error ?? `更新成员在线状态失败 (${res.status})`);
  return { ok: true, room: data.room };
}

/** 撤回成员对当前版本提案的同意票 */
export async function withdrawRoomAgreement(
  roomId: string,
  opts: { speakerRunId: string; reason: string }
): Promise<{ ok: boolean; room: import('@cockpit/contracts').RoomRecord; turn: import('@cockpit/contracts').RoomTurnRecord }> {
  const res = await fetch(apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/withdraw`), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify(opts),
  });
  const data = (await res.json()) as {
    ok?: boolean;
    room?: import('@cockpit/contracts').RoomRecord;
    turn?: import('@cockpit/contracts').RoomTurnRecord;
    error?: string;
  };
  if (!res.ok || !data.room || !data.turn) throw new Error(data.error ?? `撤回同意失败 (${res.status})`);
  return { ok: true, room: data.room, turn: data.turn };
}

/** 读取同一讨论快照的服务端发言提示词。 */
export async function fetchRoomDialoguePrompt(
  roomId: string,
  revision: number,
  speakerRunId: string
): Promise<string> {
  const query = new URLSearchParams({ speakerRunId, revision: String(revision) });
  const res = await fetch(apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/dialogue-prompt?${query}`), {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  const data = (await res.json().catch(() => ({}))) as { prompt?: string; error?: string };
  if (!res.ok || typeof data.prompt !== 'string' || !data.prompt.trim()) {
    throw new Error(data.error ?? `读取讨论提示词失败 (${res.status})`);
  }
  return data.prompt;
}

/** 原子领取发送权，或仅恢复同一轮的回执核对。 */
export async function claimDshRoomTurn(
  roomId: string,
  revision: number,
  speakerRunId: string
): Promise<{ claimed: boolean; resumeOnly: boolean; claimKey?: string; targetSessionId?: string; reason?: string }> {
  const res = await fetch(apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/claim-dsh-turn`), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify({ revision, speakerRunId }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    claimed?: boolean;
    resumeOnly?: boolean;
    claimKey?: string;
    targetSessionId?: string;
    reason?: string;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error ?? `领单接口异常 (${res.status})`);
  }
  return {
    claimed: data.claimed === true,
    resumeOnly: data.resumeOnly === true,
    claimKey: data.claimKey,
    targetSessionId: data.targetSessionId,
    reason: data.reason,
  };
}

export async function isDshHostSummaryPending(roomId: string): Promise<boolean> {
  const res = await fetch(apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/host-summary`), {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`读取主持总结状态失败 (${res.status})`);
  const data = (await res.json()) as { pending?: boolean };
  return data.pending === true;
}

/** 严格只认正文最后一个非空独立行的 [SIGNAL: AGREE|ASK_PEER|ESCALATE] */
export function parseStrictTrailingSignal(raw: string): {
  signal: 'AGREE' | 'ASK_PEER' | 'ESCALATE';
  cleanText: string;
} {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  let lastNonEmptyIdx = lines.length - 1;
  while (lastNonEmptyIdx >= 0 && !lines[lastNonEmptyIdx]!.trim()) {
    lastNonEmptyIdx -= 1;
  }
  if (lastNonEmptyIdx >= 0) {
    const m = lines[lastNonEmptyIdx]!.trim().match(/^\[SIGNAL\s*:\s*(AGREE|ASK_PEER|ESCALATE)\]$/i);
    if (m) {
      const signal = m[1]!.toUpperCase() as 'AGREE' | 'ASK_PEER' | 'ESCALATE';
      const cleanText = lines.slice(0, lastNonEmptyIdx).join('\n').trim() || raw.trim();
      return { signal, cleanText };
    }
  }
  return { signal: 'ASK_PEER', cleanText: raw.trim() };
}

/** 创建 AI 讨论组（支持 2~5 位成员，可直接拉左侧已有真实会话进群或新拉临时成员） */
export async function createGroupChat(opts: {
  topic: string;
  sourceRoomId?: string;
  teamGroupId?: string;
  teamGroupName?: string;
  squadPreset?: RoomSquadPresetId;
  question?: string;
  maxRounds?: number;
  allowFallback?: boolean;
  members: Array<{
    nodeId: string;
    tool: ExternalToolKind;
    sessionId?: string;
    cwd?: string;
    sessionTitle?: string;
    roleLabel: string;
    tacticalRole?: RoomTacticalRoleId;
    roleBrief?: string;
    model?: string;
    reasoningEffort?: string;
    allowFallback?: boolean;
  }>;
}): Promise<{ room: { roomId: string; topic: string } }> {
  const res = await fetch(apiUrl('/api/rooms/group'), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify(opts),
  });
  const data = (await res.json()) as { room?: { roomId: string; topic: string }; error?: string };
  if (!res.ok || !data.room) throw new Error(data.error ?? `创建讨论组失败 (${res.status})`);
  return { room: data.room };
}

export class DeleteRoomBlockedError extends Error {
  public readonly status: number;
  public readonly canForceDelete: boolean;
  public readonly inFlightCount: number;
  public readonly needsReviewCount: number;

  constructor(
    message: string,
    opts: { status: number; canForceDelete?: boolean; inFlightCount?: number; needsReviewCount?: number }
  ) {
    super(message);
    this.name = 'DeleteRoomBlockedError';
    this.status = opts.status;
    this.canForceDelete = Boolean(opts.canForceDelete);
    this.inFlightCount = opts.inFlightCount ?? 0;
    this.needsReviewCount = opts.needsReviewCount ?? 0;
  }
}

/** 永久删除讨论组及其历史记录；force=true 可强制清理历史待核对残留并删除 */
export async function deleteRoom(roomId: string, opts?: { force?: boolean }): Promise<void> {
  const qs = opts?.force ? '?force=1' : '';
  const res = await fetch(apiUrl(`/api/rooms/${encodeURIComponent(roomId)}${qs}`), {
    method: 'DELETE',
    credentials: 'same-origin',
    headers: writeHeaders(true),
  });
  const data = (await res.json().catch(() => ({}))) as {
    error?: string;
    blocked?: boolean;
    canForceDelete?: boolean;
    inFlightCount?: number;
    needsReviewCount?: number;
  };
  if (res.status === 409 && data.blocked) {
    throw new DeleteRoomBlockedError(data.error ?? '仍有在途或待核对请求，默认保护未删除', {
      status: 409,
      canForceDelete: data.canForceDelete !== false,
      inFlightCount: data.inFlightCount,
      needsReviewCount: data.needsReviewCount,
    });
  }
  if (!res.ok) throw new Error(data.error ?? `删除讨论组失败 (${res.status})`);
}

export interface ReleaseCodexLocksResponse {
  ok: boolean;
  summary: string;
  error?: string;
  retriedRelayId?: string;
  result?: {
    ok: boolean;
    error?: string;
    activeThreads?: Array<{ sessionId: string; title: string }>;
    lockedBefore: number;
    lockedAfter: number;
    releasedLockCount: number;
    targetUnlocked: boolean;
    stoppedPids: number[];
    relaunched: boolean;
    relaunchScheduled: boolean;
    appId?: string;
  };
}

/** 人工一键安全重启本地 Codex 桌面端释放静态缓存写锁（有在跑对话时自动中止），可选联动核清重派被锁旧单 */
export async function releaseCodexLocks(
  roomId: string,
  opts?: {
    nodeId?: string;
    targetSessionId?: string;
    relayId?: string;
    relaunch?: boolean;
  }
): Promise<ReleaseCodexLocksResponse> {
  const res = await fetch(apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/codex/release-locks`), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify(opts ?? {}),
  });
  const data = (await res.json().catch(() => ({}))) as Partial<ReleaseCodexLocksResponse>;
  if (!res.ok || !data.ok) {
    throw new Error(data.summary || data.error || `释放 Codex 缓存锁失败 (${res.status})`);
  }
  return data as ReleaseCodexLocksResponse;
}

/** 独立「待你取舍 / 拍板」板块：请 DSH 主脑梳理当前分歧并生成结构化选择题 */
export async function summarizeRoomDecisions(
  roomId: string,
  opts?: { focus?: string }
): Promise<{ ok: boolean; request?: import('@cockpit/contracts').RoomBrainRequestRecord }> {
  const res = await fetch(apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/decisions/summarize`), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify(opts ?? {}),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    request?: import('@cockpit/contracts').RoomBrainRequestRecord;
    error?: string;
  };
  if (!res.ok || !data.ok) throw new Error(data.error ?? `召唤 DSH 总结取舍项失败 (${res.status})`);
  return { ok: true, request: data.request };
}

/** 明确提交当前卡片的动作，只有 execute 能请求主脑执行。 */
export async function decideRoomDecision(
  roomId: string,
  decisionId: string,
  body: import('@cockpit/contracts').RoomDecisionInput
): Promise<{
  ok: boolean;
  decision: import('@cockpit/contracts').RoomDecisionCard;
  brainRequest?: Pick<import('@cockpit/contracts').RoomBrainRequestRecord, 'requestId' | 'status'>;
}> {
  const res = await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/decisions/${encodeURIComponent(decisionId)}/respond-v2`),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify(body),
    }
  );
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    decision?: import('@cockpit/contracts').RoomDecisionCard;
    brainRequest?: Pick<import('@cockpit/contracts').RoomBrainRequestRecord, 'requestId' | 'status'>;
    error?: string;
  };
  if (!res.ok || !data.ok || !data.decision) {
    throw new Error(data.error ?? `提交拍板失败 (${res.status})`);
  }
  return { ok: true, decision: data.decision, brainRequest: data.brainRequest };
}

/** ==================== 工作室（Studio）协同 API ==================== */
export interface RoomStudioResponse {
  groups: import('@cockpit/contracts').StudioGroupRecord[];
  tasks: import('@cockpit/contracts').StudioTaskRecord[];
  drafts: import('@cockpit/contracts').StudioDivisionDraft[];
  transfers?: import('@cockpit/contracts').StudioTransferCardRecord[];
  fileLeases?: import('@cockpit/contracts').StudioFileLeaseRecord[];
  threads?: import('@cockpit/contracts').StudioMiniThreadRecord[];
  changeCards?: import('@cockpit/contracts').StudioChangeCardRecord[];
  clockNowMs?: number;
  closureByGroup: Record<
    string,
    {
      ready: boolean;
      comboDigest: string;
      mismatches: Array<{
        taskId: string;
        taskTitle: string;
        ownerRunId: string;
        ownerLabel: string;
        upstreamTaskId: string;
        upstreamTitle: string;
        expectedRev: number;
        actualRev: number;
        reason: string;
      }>;
      missingRequests: Array<{ taskId: string; taskTitle: string; requestId: string; toLabel: string; need: string }>;
      undeliveredTasks: Array<{ taskId: string; title: string; ownerLabel: string }>;
      unapprovedTasks?: Array<{ taskId: string; title: string; ownerLabel: string }>;
      blockedTasks: Array<{ taskId: string; title: string; reason: string }>;
      divergedDataTasks: Array<{ taskId: string; title: string; reason: string }>;
    }
  >;
  conflictsByTask?: Record<string, Array<{ taskId: string; title: string; ownerLabel: string; files: string[] }>>;
  summary: {
    integratedGroups: number;
    totalGroups: number;
    doneTasks: number;
    totalTasks: number;
    blockedTasks: number;
  };
}

export async function fetchRoomStudio(roomId: string): Promise<RoomStudioResponse> {
  const res = await fetch(apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/studio`), {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  const data = (await res.json().catch(() => ({}))) as RoomStudioResponse & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `读取工作室状态失败 (${res.status})`);
  return data;
}

export async function startRoomStudio(
  roomId: string,
  opts?: {
    title?: string;
    integratorRunId?: string;
    tasks?: Array<{
      title: string;
      deliverable: string;
      ownerRunId: string;
      reviewerRunId?: string;
      taskKind?: 'code' | 'data_audit';
      authScope?: Partial<import('@cockpit/contracts').StudioAuthScope>;
    }>;
  }
): Promise<{
  ok: boolean;
  group: import('@cockpit/contracts').StudioGroupRecord;
  tasks: import('@cockpit/contracts').StudioTaskRecord[];
}> {
  const res = await fetch(apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/studio/start`), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify(opts ?? {}),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    group?: import('@cockpit/contracts').StudioGroupRecord;
    tasks?: import('@cockpit/contracts').StudioTaskRecord[];
    error?: string;
  };
  if (!res.ok || !data.group) throw new Error(data.error ?? `开启工作室失败 (${res.status})`);
  return { ok: true, group: data.group, tasks: data.tasks ?? [] };
}

export async function addStudioTask(
  roomId: string,
  body: {
    groupId: string;
    title: string;
    deliverable: string;
    ownerRunId: string;
    reviewerRunId?: string;
    taskKind?: 'code' | 'data_audit';
    authScope?: Partial<import('@cockpit/contracts').StudioAuthScope>;
  }
): Promise<{ ok: boolean; task: import('@cockpit/contracts').StudioTaskRecord }> {
  const res = await fetch(apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/studio/tasks`), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; task?: import('@cockpit/contracts').StudioTaskRecord; error?: string };
  if (!res.ok || !data.task) throw new Error(data.error ?? `新增任务卡失败 (${res.status})`);
  return { ok: true, task: data.task };
}

export async function reassignStudioTask(
  roomId: string,
  taskId: string,
  target: string | { ownerRunId?: string; reviewerRunId?: string; allowWrite?: string[] }
): Promise<{ ok: boolean; task: import('@cockpit/contracts').StudioTaskRecord }> {
  const payload = typeof target === 'string' ? { ownerRunId: target } : target;
  const res = await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/studio/tasks/${encodeURIComponent(taskId)}/reassign`),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify(payload),
    }
  );
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; task?: import('@cockpit/contracts').StudioTaskRecord; error?: string };
  if (!res.ok || !data.task) throw new Error(data.error ?? `改派任务失败 (${res.status})`);
  return { ok: true, task: data.task };
}

export async function deliverStudioTask(
  roomId: string,
  taskId: string,
  body: {
    cwd: string;
    relPath: string;
    contentHash?: string;
    gitSha?: string;
    summary?: string;
    submitForReview?: boolean;
    dependsOn?: import('@cockpit/contracts').StudioDependencyRef[];
  }
): Promise<{ ok: boolean; task: import('@cockpit/contracts').StudioTaskRecord; notifiedDownstreamTaskIds: string[]; approvalId?: string }> {
  const res = await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/studio/tasks/${encodeURIComponent(taskId)}/deliver`),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify(body),
    }
  );
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    task?: import('@cockpit/contracts').StudioTaskRecord;
    notifiedDownstreamTaskIds?: string[];
    approvalId?: string;
    error?: string;
  };
  if (!res.ok || !data.task) throw new Error(data.error ?? `提交交付物失败 (${res.status})`);
  return {
    ok: Boolean(data.ok),
    task: data.task,
    notifiedDownstreamTaskIds: data.notifiedDownstreamTaskIds ?? [],
    approvalId: data.approvalId,
  };
}

export async function prepareStudioTaskWorktree(
  roomId: string,
  taskId: string,
  body?: { repoPath?: string; branch?: string; worktreePath?: string; baseRef?: string; mode?: 'create' | 'reuse' }
): Promise<{
  ok: boolean;
  task: import('@cockpit/contracts').StudioTaskRecord;
  worktree: { baseSha: string; headSha?: string; worktreePath: string; branch: string; portBase: number; reused?: boolean };
}> {
  const res = await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/studio/tasks/${encodeURIComponent(taskId)}/worktree/prepare`),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify(body ?? {}),
    }
  );
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    task?: import('@cockpit/contracts').StudioTaskRecord;
    worktree?: { baseSha: string; headSha?: string; worktreePath: string; branch: string; portBase: number; reused?: boolean };
    error?: string;
  };
  if (!res.ok || !data.task || !data.worktree) throw new Error(data.error ?? `准备 Worktree 失败 (${res.status})`);
  return { ok: true, task: data.task, worktree: data.worktree };
}

export async function fetchStudioTaskWorktreeDiff(
  roomId: string,
  taskId: string,
  maxChars = 24_000
): Promise<{
  ok: boolean;
  inspection: import('@cockpit/contracts').WorktreeInspectResult;
  conflicts: Array<{ taskId: string; title: string; ownerLabel: string; files: string[] }>;
  task: import('@cockpit/contracts').StudioTaskRecord;
}> {
  const res = await fetch(
    apiUrl(
      `/api/rooms/${encodeURIComponent(roomId)}/studio/tasks/${encodeURIComponent(taskId)}/worktree/diff?maxChars=${encodeURIComponent(String(maxChars))}`
    ),
    {
      credentials: 'same-origin',
      cache: 'no-store',
    }
  );
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    inspection?: import('@cockpit/contracts').WorktreeInspectResult;
    conflicts?: Array<{ taskId: string; title: string; ownerLabel: string; files: string[] }>;
    task?: import('@cockpit/contracts').StudioTaskRecord;
    error?: string;
  };
  if (!res.ok || !data.inspection || !data.task) throw new Error(data.error ?? `读取 Worktree Diff 失败 (${res.status})`);
  return { ok: true, inspection: data.inspection, conflicts: data.conflicts ?? [], task: data.task };
}

export async function verifyStudioTaskWorktreePrimary(
  roomId: string,
  taskId: string
): Promise<{
  ok: boolean;
  check: import('@cockpit/contracts').PrimaryRepoVerifyResult;
  task: import('@cockpit/contracts').StudioTaskRecord;
}> {
  const res = await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/studio/tasks/${encodeURIComponent(taskId)}/worktree/verify-primary`),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify({}),
    }
  );
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    check?: import('@cockpit/contracts').PrimaryRepoVerifyResult;
    task?: import('@cockpit/contracts').StudioTaskRecord;
    error?: string;
  };
  if (!res.ok || !data.check || !data.task) throw new Error(data.error ?? `主仓 SHA-256 复核失败 (${res.status})`);
  return { ok: Boolean(data.ok), check: data.check, task: data.task };
}

export async function mergeStudioTaskWorktree(
  roomId: string,
  taskId: string,
  body?: { targetBranch?: string; targetOldSha?: string; candidateSha?: string }
): Promise<{
  ok: boolean;
  merged: { mergedSha: string; deliveryMode: 'updated_ref' | 'checked_out_handoff' };
  task: import('@cockpit/contracts').StudioTaskRecord;
}> {
  const res = await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/studio/tasks/${encodeURIComponent(taskId)}/worktree/merge`),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify(body ?? {}),
    }
  );
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    merged?: { mergedSha: string; deliveryMode: 'updated_ref' | 'checked_out_handoff' };
    task?: import('@cockpit/contracts').StudioTaskRecord;
    error?: string;
  };
  if (!res.ok || !data.merged || !data.task) throw new Error(data.error ?? `安全试合并失败 (${res.status})`);
  return { ok: true, merged: data.merged, task: data.task };
}

export async function setStudioTaskWorkBuddyStage(
  roomId: string,
  taskId: string,
  stage: import('@cockpit/contracts').WorkBuddyAccessStage
): Promise<{ ok: boolean; task: import('@cockpit/contracts').StudioTaskRecord }> {
  const res = await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/studio/tasks/${encodeURIComponent(taskId)}/workbuddy-stage`),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify({ stage }),
    }
  );
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    task?: import('@cockpit/contracts').StudioTaskRecord;
    error?: string;
  };
  if (!res.ok || !data.task) throw new Error(data.error ?? `切换 WorkBuddy 阶段失败 (${res.status})`);
  return { ok: true, task: data.task };
}

export async function requestStudioTaskIntegration(
  roomId: string,
  taskId: string
): Promise<{ ok: boolean; task: import('@cockpit/contracts').StudioTaskRecord; readyForIntegration: boolean }> {
  const res = await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/studio/tasks/${encodeURIComponent(taskId)}/request-integration`),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify({}),
    }
  );
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    task?: import('@cockpit/contracts').StudioTaskRecord;
    readyForIntegration?: boolean;
    error?: string;
  };
  if (!res.ok || !data.task) throw new Error(data.error ?? `申请联测失败 (${res.status})`);
  return { ok: true, task: data.task, readyForIntegration: Boolean(data.readyForIntegration) };
}

export async function createStudioRequest(
  roomId: string,
  taskId: string,
  body: {
    kind: 'question' | 'artifact_request';
    toRunId: string;
    toLabel: string;
    need: string;
    expectedForm?: string;
    neededAtStep?: 'developing' | 'integration_review';
    required?: boolean;
    supersedesRequestId?: string;
  }
): Promise<{ ok: boolean; task: import('@cockpit/contracts').StudioTaskRecord; request: import('@cockpit/contracts').StudioRequestRecord }> {
  const res = await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/studio/tasks/${encodeURIComponent(taskId)}/requests`),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify(body),
    }
  );
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    task?: import('@cockpit/contracts').StudioTaskRecord;
    request?: import('@cockpit/contracts').StudioRequestRecord;
    error?: string;
  };
  if (!res.ok || !data.task || !data.request) throw new Error(data.error ?? `发起请求失败 (${res.status})`);
  return { ok: true, task: data.task, request: data.request };
}

export async function respondStudioRequest(
  roomId: string,
  taskId: string,
  requestId: string,
  body: {
    answerText?: string;
    cwd?: string;
    relPath?: string;
    contentHash?: string;
    handoffRev?: number;
    upstreamTaskId?: string;
    reject?: boolean;
    rejectReason?: string;
    sensitiveData?: boolean;
  }
): Promise<{ ok: boolean; task: import('@cockpit/contracts').StudioTaskRecord; archivedLate?: boolean; approvalId?: string; autoUnblocked?: boolean }> {
  const res = await fetch(
    apiUrl(
      `/api/rooms/${encodeURIComponent(roomId)}/studio/tasks/${encodeURIComponent(taskId)}/requests/${encodeURIComponent(requestId)}/respond`
    ),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify(body),
    }
  );
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    task?: import('@cockpit/contracts').StudioTaskRecord;
    archivedLate?: boolean;
    approvalId?: string;
    autoUnblocked?: boolean;
    error?: string;
  };
  if (!res.ok || !data.task) throw new Error(data.error ?? `答复请求失败 (${res.status})`);
  return {
    ok: true,
    task: data.task,
    archivedLate: data.archivedLate,
    approvalId: data.approvalId,
    autoUnblocked: data.autoUnblocked,
  };
}

export async function reviewStudioTask(
  roomId: string,
  taskId: string,
  body: {
    handoffRev: number;
    expectedTaskRevision: number;
    verdict: 'approved' | 'rejected';
    reproSteps?: string;
    comment?: string;
    reviewerRunId?: string;
    reviewerLabel?: string;
  }
): Promise<{ ok: boolean; task: import('@cockpit/contracts').StudioTaskRecord; staleArchived: boolean }> {
  const res = await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/studio/tasks/${encodeURIComponent(taskId)}/review`),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify(body),
    }
  );
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    task?: import('@cockpit/contracts').StudioTaskRecord;
    staleArchived?: boolean;
    error?: string;
  };
  if (!res.ok || !data.task) throw new Error(data.error ?? `验收提交失败 (${res.status})`);
  return { ok: true, task: data.task, staleArchived: Boolean(data.staleArchived) };
}

export async function dispatchStudioTask(
  roomId: string,
  taskId: string,
  instruction?: string
): Promise<{ ok: boolean; duplicate?: boolean }> {
  const res = await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/studio/tasks/${encodeURIComponent(taskId)}/dispatch`),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify({ instruction }),
    }
  );
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; duplicate?: boolean; error?: string };
  if (!res.ok) throw new Error(data.error ?? `任务派单失败 (${res.status})`);
  return { ok: true, duplicate: data.duplicate };
}

export async function proposeStudioDivisionDraft(
  roomId: string,
  body?: { proposedByRunId?: string; hostTerm?: number; title?: string }
): Promise<{ ok: boolean; draft?: import('@cockpit/contracts').StudioDivisionDraft; reason?: string }> {
  const res = await fetch(apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/studio/drafts`), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify(body ?? {}),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    draft?: import('@cockpit/contracts').StudioDivisionDraft;
    reason?: string;
    error?: string;
  };
  if (!res.ok) throw new Error(data.reason ?? data.error ?? `拟定分工草案失败 (${res.status})`);
  return { ok: true, draft: data.draft };
}

export async function approveStudioDivisionDraft(
  roomId: string,
  draftId: string,
  body?: {
    expectedHostTerm?: number;
    allowLocalCommands?: boolean;
    taskOverrides?: Array<{ draftTaskKey: string; ownerRunId?: string; extraCannot?: string[]; rationale?: string }>;
  }
): Promise<{
  ok: boolean;
  duplicate?: boolean;
  group?: import('@cockpit/contracts').StudioGroupRecord;
  tasks?: import('@cockpit/contracts').StudioTaskRecord[];
}> {
  const res = await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/studio/drafts/${encodeURIComponent(draftId)}/approve`),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify(body ?? {}),
    }
  );
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    duplicate?: boolean;
    group?: import('@cockpit/contracts').StudioGroupRecord;
    tasks?: import('@cockpit/contracts').StudioTaskRecord[];
    reason?: string;
    error?: string;
  };
  if (!res.ok) throw new Error(data.reason ?? data.error ?? `批准分工开工失败 (${res.status})`);
  return { ok: true, duplicate: data.duplicate, group: data.group, tasks: data.tasks };
}

export async function fetchStudioTaskReceipt(
  roomId: string,
  taskId: string,
  opts?: { handoffRev?: number; requestId?: string }
): Promise<{ found: boolean; receipt: unknown; allReceipts: unknown[] }> {
  const qs = new URLSearchParams();
  if (typeof opts?.handoffRev === 'number') qs.set('handoffRev', String(opts.handoffRev));
  if (opts?.requestId) qs.set('requestId', opts.requestId);
  const res = await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/studio/tasks/${encodeURIComponent(taskId)}/receipt${qs.toString() ? `?${qs.toString()}` : ''}`),
    { credentials: 'same-origin', cache: 'no-store' }
  );
  const data = (await res.json().catch(() => ({}))) as { found?: boolean; receipt?: unknown; allReceipts?: unknown[]; error?: string };
  if (!res.ok) throw new Error(data.error ?? `查询回执失败 (${res.status})`);
  return { found: Boolean(data.found), receipt: data.receipt ?? null, allReceipts: data.allReceipts ?? [] };
}

export async function postStudioTaskMessage(
  roomId: string,
  taskId: string,
  body: { priority: 'normal' | 'urgent'; content: string; affectedScope?: string }
): Promise<{ ok: boolean; task: import('@cockpit/contracts').StudioTaskRecord }> {
  const res = await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/studio/tasks/${encodeURIComponent(taskId)}/messages`),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify(body),
    }
  );
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; task?: import('@cockpit/contracts').StudioTaskRecord; error?: string };
  if (!res.ok || !data.task) throw new Error(data.error ?? `发送卡内消息失败 (${res.status})`);
  return { ok: true, task: data.task };
}

export async function updateStudioTaskMessageState(
  roomId: string,
  taskId: string,
  messageId: string,
  action: 'acknowledge' | 'process'
): Promise<{ ok: boolean; task: import('@cockpit/contracts').StudioTaskRecord }> {
  const res = await fetch(
    apiUrl(
      `/api/rooms/${encodeURIComponent(roomId)}/studio/tasks/${encodeURIComponent(taskId)}/messages/${encodeURIComponent(messageId)}/state`
    ),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify({ action }),
    }
  );
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; task?: import('@cockpit/contracts').StudioTaskRecord; error?: string };
  if (!res.ok || !data.task) throw new Error(data.error ?? `更新消息状态失败 (${res.status})`);
  return { ok: true, task: data.task };
}

export async function integrateStudioGroup(
  roomId: string,
  body: {
    groupId: string;
    testSummary: string;
    passed: boolean;
    failureDetail?: string;
  }
): Promise<{
  ok: boolean;
  alreadyIntegrated?: boolean;
  blockedByClosure?: boolean;
  group: import('@cockpit/contracts').StudioGroupRecord;
  closure: RoomStudioResponse['closureByGroup'][string];
  reportTurnId?: string;
  reportShortId?: string;
}> {
  const res = await fetch(apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/studio/integrate`), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    alreadyIntegrated?: boolean;
    blockedByClosure?: boolean;
    group?: import('@cockpit/contracts').StudioGroupRecord;
    closure?: RoomStudioResponse['closureByGroup'][string];
    reportTurnId?: string;
    reportShortId?: string;
    error?: string;
  };
  if (res.status !== 200 && res.status !== 409) {
    throw new Error(data.error ?? `整合联测失败 (${res.status})`);
  }
  return {
    ok: Boolean(data.ok),
    alreadyIntegrated: data.alreadyIntegrated,
    blockedByClosure: data.blockedByClosure,
    group: data.group!,
    closure: data.closure!,
    reportTurnId: data.reportTurnId,
    reportShortId: data.reportShortId,
  };
}

export interface PublicSettings {
  apiBaseUrl: string;
  brainModel: string;
  workerApiModel: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
  workspaces: Array<{
    workspaceId: string;
    nodeId: string;
    name: string;
    repoPath: string;
    defaultBranch: string;
    allowedGates: Array<{ gateId: string; label: string; command: string; protectedPaths: string[] }>;
  }>;
  dshConfigPath: string;
  dshConnected: boolean;
  hermesConfigPath: string;
  hermesConnected: boolean;
  antigravityConnected?: boolean;
  antigravityCliInstalled?: boolean;
}

export async function fetchSettings(): Promise<PublicSettings> {
  const res = await fetch(apiUrl('/api/settings'), { credentials: 'same-origin', cache: 'no-store' });
  if (!res.ok) throw new Error(`读取设置失败 (${res.status})`);
  return res.json() as Promise<PublicSettings>;
}

export async function saveSettings(patch: Record<string, unknown>): Promise<PublicSettings> {
  const res = await fetch(apiUrl('/api/settings'), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify(patch),
  });
  const data = (await res.json()) as PublicSettings & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `保存设置失败 (${res.status})`);
  return data;
}

/** 聚合查询所有在线电脑上的真实 AI 工具会话（DSH / Codex / Claude / OpenCode，0 Token） */
export async function fetchAllSessions(opts?: {
  nodeId?: string;
  tool?: ExternalToolKind;
  refresh?: boolean;
}): Promise<{ items: ExternalSessionSummary[]; onlineNodeIds: string[] }> {
  const qs = new URLSearchParams();
  if (opts?.nodeId) qs.set('nodeId', opts.nodeId);
  if (opts?.tool) qs.set('tool', opts.tool);
  if (opts?.refresh) qs.set('refresh', '1');
  const res = await fetch(apiUrl(`/api/sessions${qs.toString() ? `?${qs.toString()}` : ''}`), {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  const data = (await res.json()) as { items?: ExternalSessionSummary[]; onlineNodeIds?: string[]; error?: string };
  if (!res.ok) throw new Error(data.error ?? `获取会话列表失败 (${res.status})`);
  return { items: data.items ?? [], onlineNodeIds: data.onlineNodeIds ?? [] };
}

/** 读取指定电脑、指定工具会话的完整聊天交互与产物列表（0 Token） */
export async function fetchSessionDetail(
  nodeId: string,
  tool: ExternalToolKind,
  sessionId: string,
  limit = 80
): Promise<ExternalSessionDetail> {
  const res = await fetch(
    apiUrl(`/api/sessions/${encodeURIComponent(nodeId)}/${encodeURIComponent(tool)}/${encodeURIComponent(sessionId)}?limit=${limit}`),
    { credentials: 'same-origin', cache: 'no-store' }
  );
  const data = (await res.json()) as ExternalSessionDetail & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `读取对话失败 (${res.status})`);
  return data;
}

/** An unbound UI placeholder is not a native disk session. Live embedded messages are loaded separately. */
export async function fetchMasterBrainHistory(sessionId: string): Promise<ExternalSessionDetail | null> {
  if (!sessionId.trim() || sessionId === 'session-solo-cockpit-master-brain') return null;
  return fetchSessionDetail('local-win11', 'dsh', sessionId, 80);
}

/** 预览产物文件正文 / 查看 Git 改动对比 / 打开本地文件夹 */
export async function fetchArtifactPreview(opts: {
  nodeId: string;
  filePath: string;
  cwd?: string;
  mode: 'content' | 'diff' | 'open_folder';
}): Promise<SessionArtifactPreview> {
  const res = await fetch(apiUrl('/api/sessions/artifact'), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify(opts),
  });
  const data = (await res.json()) as SessionArtifactPreview & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `读取产物失败 (${res.status})`);
  return data;
}

/** 直接给任意电脑上的任意 AI 会话发消息续聊或新建会话 */
export async function sendToSession(opts: {
  nodeId: string;
  tool: ExternalToolKind;
  sessionId?: string;
  cwd?: string;
  message: string;
  allowFallback?: boolean;
  preferredModel?: string;
  preferredEffort?: string;
}): Promise<{
  tool: ExternalToolKind;
  sessionId: string;
  sourceSessionId?: string;
  resumedOriginal?: boolean;
  fallbackReason?: string;
  reply: string;
  thoughts?: string;
  tools?: ExternalSessionDetail['messages'][number]['tools'];
  model?: string;
  reasoningEffort?: string;
  durationMs?: number;
}> {
  const res = await fetch(apiUrl('/api/sessions/send'), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify(opts),
  });
  const data = (await res.json()) as {
    tool?: ExternalToolKind;
    sessionId?: string;
    sourceSessionId?: string;
    resumedOriginal?: boolean;
    fallbackReason?: string;
    reply?: string;
    thoughts?: string;
    tools?: ExternalSessionDetail['messages'][number]['tools'];
    model?: string;
    reasoningEffort?: string;
    durationMs?: number;
    error?: string;
  };
  if (!res.ok) throw new Error(data.error ?? `发送消息失败 (${res.status})`);
  return {
    tool: data.tool ?? opts.tool,
    sessionId: data.sessionId ?? opts.sessionId ?? '',
    sourceSessionId: data.sourceSessionId,
    resumedOriginal: data.resumedOriginal,
    fallbackReason: data.fallbackReason,
    reply: data.reply ?? '',
    thoughts: data.thoughts,
    tools: data.tools,
    model: data.model,
    reasoningEffort: data.reasoningEffort,
    durationMs: data.durationMs,
  };
}

/** 人类在讨论组内一键派单给指定成员（仅限人工触发，走可执行原通道，服务端硬拦 AI 互 @ 并防重复派发） */
export async function dispatchRoomExecution(opts: {
  roomId: string;
  targetRunId: string;
  instruction: string;
  dispatchId?: string;
  allowFallback?: boolean;
}): Promise<{ ok: boolean; duplicate?: boolean; turn: import('@cockpit/contracts').RoomTurnRecord }> {
  const res = await fetch(apiUrl(`/api/rooms/${encodeURIComponent(opts.roomId)}/dispatch`), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify({
      targetRunId: opts.targetRunId,
      instruction: opts.instruction,
      dispatchId: opts.dispatchId,
      allowFallback: opts.allowFallback,
    }),
  });
  const data = (await res.json()) as {
    ok?: boolean;
    duplicate?: boolean;
    turn?: import('@cockpit/contracts').RoomTurnRecord;
    error?: string;
  };
  if (!res.ok || !data.turn) throw new Error(data.error ?? `派单失败 (${res.status})`);
  return { ok: true, duplicate: data.duplicate, turn: data.turn };
}

export interface ForwardAttachmentPayload {
  name: string;
  path?: string;
  content?: string;
  sizeBytes?: number;
  note?: string;
}

/** 将源会话内容或指定消息（可附带同机文件路径或跨机内联小文本文件）转发到目标会话 */
export async function forwardSessionMessage(opts: {
  fromNodeId: string;
  fromTool: ExternalToolKind;
  fromSessionId: string;
  toNodeId: string;
  toTool: ExternalToolKind;
  toSessionId?: string;
  toCwd?: string;
  explicitText?: string;
  instruction?: string;
  attachments?: ForwardAttachmentPayload[];
}): Promise<{ sessionId: string; reply: string; forwardedFrom?: string; attachmentCount?: number }> {
  const res = await fetch(apiUrl('/api/sessions/forward'), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify(opts),
  });
  const data = (await res.json()) as {
    sessionId?: string;
    reply?: string;
    forwardedFrom?: string;
    attachmentCount?: number;
    error?: string;
  };
  if (!res.ok) throw new Error(data.error ?? `转发失败 (${res.status})`);
  return {
    sessionId: data.sessionId ?? '',
    reply: data.reply ?? '',
    forwardedFrom: data.forwardedFrom,
    attachmentCount: data.attachmentCount,
  };
}

/** DeepSeek Harness 内置原生主脑会话及配置模型。 */
export async function fetchDshMasterBrain(): Promise<{
  ok: boolean;
  sessionId: string;
  cwd: string;
  model: string;
  dshLiveAvailable: boolean;
  needsDshRestart?: boolean;
  isRunning: boolean;
  messages: ExternalChatMessage[];
}> {
  if (!IS_DSH_EMBEDDED) {
    return {
      ok: true,
      sessionId: 'session-solo-cockpit-master-brain',
      cwd: '',
      model: 'deepseek-flash',
      dshLiveAvailable: false,
      isRunning: false,
      messages: [],
    };
  }
  const res = await fetch(`${DSH_PLUGIN_BASE}/dsh-master-brain`, { credentials: 'same-origin', cache: 'no-store' });
  if (res.status === 404) {
    return {
      ok: false,
      sessionId: 'session-solo-cockpit-master-brain',
      cwd: '',
      model: 'deepseek-flash',
      dshLiveAvailable: false,
      needsDshRestart: true,
      isRunning: false,
      messages: [],
    };
  }
  const data = (await res.json()) as {
    ok: boolean;
    sessionId: string;
    cwd: string;
    model: string;
    dshLiveAvailable: boolean;
    isRunning: boolean;
    messages: ExternalChatMessage[];
    error?: string;
  };
  if (!res.ok) throw new Error(data.error ?? `读取主脑会话失败 (${res.status})`);
  return data;
}

export interface DshLiveTurnError {
  code?: string;
  message?: string;
  turn?: number;
  ts?: number;
  addedTools?: string[];
}

type DshLiveMessage = ExternalChatMessage & {
  turnState?: 'pending' | 'failed' | 'finished';
  turnError?: DshLiveTurnError;
};

export async function fetchDshLiveSession(sessionId: string): Promise<{
  sessionId?: string;
  isRunning: boolean;
  selectedModel?: string;
  lastTurnError?: DshLiveTurnError | null;
  messages: DshLiveMessage[];
}> {
  if (!IS_DSH_EMBEDDED) return { sessionId, isRunning: false, lastTurnError: null, messages: [] };
  const res = await fetch(`${DSH_PLUGIN_BASE}/dsh-live/${encodeURIComponent(sessionId)}`, {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (!res.ok) return { sessionId, isRunning: false, lastTurnError: null, messages: [] };
  const data = (await res.json()) as {
    sessionId?: string;
    isRunning?: boolean;
    selectedModel?: string;
    lastTurnError?: DshLiveTurnError | null;
    messages?: DshLiveMessage[];
  };
  return {
    sessionId: data.sessionId ?? sessionId,
    isRunning: Boolean(data.isRunning),
    selectedModel: data.selectedModel,
    lastTurnError: data.lastTurnError ?? null,
    messages: data.messages ?? [],
  };
}

export async function selectDshSessionModel(opts: {
  sessionId: string;
  model: string;
  provider?: string;
}): Promise<{
  ok: boolean;
  sessionId: string;
  selectedModel: string;
  provider: string;
  method: string;
  effectiveFrom: 'next_request';
  preservedPermissions: boolean;
}> {
  if (!IS_DSH_EMBEDDED) {
    throw new Error('同会话切模需在 DeepSeek Harness 左侧「联调工作台」内置窗口内执行');
  }
  const res = await fetch(`${DSH_PLUGIN_BASE}/dsh-select-model`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'x-solo-cockpit-workbench': '1' },
    body: JSON.stringify(opts),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    sessionId?: string;
    selectedModel?: string;
    provider?: string;
    method?: string;
    effectiveFrom?: 'next_request';
    preservedPermissions?: boolean;
    error?: string;
  };
  if (!res.ok || !data.ok) throw new Error(data.error ?? `同会话切模失败 (${res.status})`);
  return {
    ok: true,
    sessionId: data.sessionId ?? opts.sessionId,
    selectedModel: data.selectedModel ?? opts.model,
    provider: data.provider ?? opts.provider ?? 'deepseek-account',
    method: data.method ?? 'session.selectModel',
    effectiveFrom: 'next_request',
    preservedPermissions: data.preservedPermissions !== false,
  };
}

export async function createRoomTransfer(
  roomId: string,
  body: {
    refTurnId?: string;
    refShortId?: string;
    fromRunId?: string;
    fromLabel?: string;
    toRunId: string;
    targetTaskId?: string;
    summary: string;
    instruction: string;
    isNewTask?: boolean;
    priority?: 'normal' | 'urgent';
    affectedScope?: string;
  }
): Promise<{ ok: boolean; transfer: import('@cockpit/contracts').StudioTransferCardRecord; approvalId?: string }> {
  const res = await fetch(apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/transfers`), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    transfer?: import('@cockpit/contracts').StudioTransferCardRecord;
    approvalId?: string;
    error?: string;
  };
  if (!res.ok || !data.transfer) throw new Error(data.error ?? `提交分级转交卡失败 (${res.status})`);
  return { ok: true, transfer: data.transfer, approvalId: data.approvalId };
}

export async function decideRoomTransfer(
  roomId: string,
  transferId: string,
  body: { decision: 'approve' | 'reject'; reason?: string; createTaskInGroupId?: string }
): Promise<{
  ok: boolean;
  duplicate?: boolean;
  transfer: import('@cockpit/contracts').StudioTransferCardRecord;
}> {
  const res = await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/transfers/${encodeURIComponent(transferId)}/decide`),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify(body),
    }
  );
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    duplicate?: boolean;
    transfer?: import('@cockpit/contracts').StudioTransferCardRecord;
    error?: string;
  };
  if (!res.ok || !data.transfer) throw new Error(data.error ?? `审批转交卡失败 (${res.status})`);
  return { ok: true, duplicate: data.duplicate, transfer: data.transfer };
}

export async function fetchQuotaPools(roomId?: string): Promise<{
  buckets: import('@cockpit/contracts').QuotaPoolBucketRecord[];
}> {
  const qs = roomId ? `?roomId=${encodeURIComponent(roomId)}` : '';
  const res = await fetch(apiUrl(`/api/quota-pools${qs}`), {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (!res.ok) return { buckets: [] };
  const data = (await res.json().catch(() => ({}))) as {
    buckets?: import('@cockpit/contracts').QuotaPoolBucketRecord[];
  };
  return { buckets: Array.isArray(data.buckets) ? data.buckets : [] };
}

export async function triageDshPermission(
  errorText: string
): Promise<import('@cockpit/contracts').DshPermissionTriageResult> {
  const res = await fetch(apiUrl('/api/dsh/triage-permission'), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify({ errorText }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    triage?: import('@cockpit/contracts').DshPermissionTriageResult;
    error?: string;
  };
  if (!res.ok || !data.triage) throw new Error(data.error ?? `权限诊断失败 (${res.status})`);
  return data.triage;
}

export async function rotateStudioLead(
  roomId: string,
  body: { groupId: string; reason: string; targetRunId?: string }
): Promise<{ ok: boolean; handover: import('@cockpit/contracts').StudioLeadHandoverRecord }> {
  const res = await fetch(apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/studio/lead/rotate`), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    handover?: import('@cockpit/contracts').StudioLeadHandoverRecord;
    error?: string;
  };
  if (!res.ok || !data.handover) throw new Error(data.error ?? `组长轮值失败 (${res.status})`);
  return { ok: true, handover: data.handover };
}

export async function openStudioThread(
  roomId: string,
  body: { taskId: string; topic: string; participantRunIds: string[]; openingMessage: string }
): Promise<{ ok: boolean; thread: import('@cockpit/contracts').StudioMiniThreadRecord }> {
  const res = await fetch(apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/studio/threads`), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    thread?: import('@cockpit/contracts').StudioMiniThreadRecord;
    error?: string;
  };
  if (!res.ok || !data.thread) throw new Error(data.error ?? `发起卡内短聊失败 (${res.status})`);
  return { ok: true, thread: data.thread };
}

export async function postStudioThreadMessage(
  roomId: string,
  threadId: string,
  body: {
    content: string;
    escalateToChangeCard?: boolean;
    scopeKind?: 'minor_internal' | 'contract_or_scope' | 'permission_or_budget';
    changeTitle?: string;
    impactedTaskIds?: string[];
  }
): Promise<{
  ok: boolean;
  thread: import('@cockpit/contracts').StudioMiniThreadRecord;
  changeCard?: import('@cockpit/contracts').StudioChangeCardRecord;
}> {
  const res = await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/studio/threads/${encodeURIComponent(threadId)}/messages`),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify(body),
    }
  );
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    thread?: import('@cockpit/contracts').StudioMiniThreadRecord;
    changeCard?: import('@cockpit/contracts').StudioChangeCardRecord;
    error?: string;
  };
  if (!res.ok || !data.thread) throw new Error(data.error ?? `发送短聊消息失败 (${res.status})`);
  return { ok: true, thread: data.thread, changeCard: data.changeCard };
}

export async function decideStudioChangeCard(
  roomId: string,
  changeCardId: string,
  body: { decision: 'approve' | 'reject'; reason?: string }
): Promise<{
  ok: boolean;
  duplicate?: boolean;
  changeCard: import('@cockpit/contracts').StudioChangeCardRecord;
  notifiedTaskIds: string[];
  contractVersion?: number;
}> {
  const res = await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/studio/change-cards/${encodeURIComponent(changeCardId)}/decide`),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify(body),
    }
  );
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    duplicate?: boolean;
    changeCard?: import('@cockpit/contracts').StudioChangeCardRecord;
    notifiedTaskIds?: string[];
    contractVersion?: number;
    error?: string;
  };
  if (!res.ok || !data.changeCard) throw new Error(data.error ?? `审批变更卡失败 (${res.status})`);
  return {
    ok: true,
    duplicate: data.duplicate,
    changeCard: data.changeCard,
    notifiedTaskIds: data.notifiedTaskIds ?? [],
    contractVersion: data.contractVersion,
  };
}

/** 一键派发计划前置体检（逐卡标绿/标红，不阻断其余就绪项） */
export async function fetchStudioPreflight(
  roomId: string,
  groupId?: string
): Promise<import('@cockpit/contracts').StudioPreflightReport> {
  const qs = groupId ? `?groupId=${encodeURIComponent(groupId)}` : '';
  const res = await fetch(apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/studio/preflight${qs}`), {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    report?: import('@cockpit/contracts').StudioPreflightReport;
    error?: string;
  };
  if (!res.ok || !data.report) throw new Error(data.error ?? `计划体检失败 (${res.status})`);
  return data.report;
}

/** 人类一键「下发计划」（同事务批准草案/切执行态/按依赖入队；就绪直发、忙席排队、缺条件仅标红该项） */
async function dispatchStudioPlanRequest(
  roomId: string,
  groupIdOrOpts?:
    | string
    | {
        groupId?: string;
        draftId?: string;
        expectedHostTerm?: number;
        allowLocalCommands?: boolean;
        taskOverrides?: Array<{ draftTaskKey: string; ownerRunId?: string; extraCannot?: string[]; rationale?: string }>;
      }
): Promise<{
  ok: boolean;
  groupId?: string;
  roomStatus?: string;
  approvedDraftId?: string;
  report: import('@cockpit/contracts').StudioPreflightReport;
  dispatched: Array<{ taskId: string; relayId?: string; status: string; duplicate?: boolean }>;
  queuedByDep: Array<{ taskId: string; title: string; reason?: string }>;
  manualPickup: Array<{ taskId: string; title: string; ownerLabel: string; note: string }>;
  blocked: Array<{ taskId: string; title: string; reasons: string[] }>;
}> {
  const payload =
    typeof groupIdOrOpts === 'string'
      ? groupIdOrOpts
        ? { groupId: groupIdOrOpts }
        : {}
      : groupIdOrOpts ?? {};
  const res = await fetch(apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/studio/dispatch-plan`), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify(payload),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    groupId?: string;
    roomStatus?: string;
    approvedDraftId?: string;
    report?: import('@cockpit/contracts').StudioPreflightReport;
    dispatched?: Array<{ taskId: string; relayId?: string; status: string; duplicate?: boolean }>;
    queuedByDep?: Array<{ taskId: string; title: string; reason?: string }>;
    manualPickup?: Array<{ taskId: string; title: string; ownerLabel: string; note: string }>;
    blocked?: Array<{ taskId: string; title: string; reasons: string[] }>;
    error?: string;
  };
  if (!res.ok || !data.report) throw new Error(data.error ?? `一键派发计划失败 (${res.status})`);
  return {
    ok: true,
    groupId: data.groupId,
    roomStatus: data.roomStatus,
    approvedDraftId: data.approvedDraftId,
    report: data.report,
    dispatched: data.dispatched ?? [],
    queuedByDep: data.queuedByDep ?? [],
    manualPickup: data.manualPickup ?? [],
    blocked: data.blocked ?? [],
  };
}

export function dispatchStudioPlan(...args: Parameters<typeof dispatchStudioPlanRequest>): ReturnType<typeof dispatchStudioPlanRequest> {
  // All approval/dispatch entry points for the same topic share one network request.
  return dispatchPlanSingleFlight(args[0], () => dispatchStudioPlanRequest(...args));
}

/** 人类操作者修改单项任务定义（仅改定义才更新 specDigest；仅改标题保留有效验收记录） */
export async function updateStudioTaskDefinition(
  roomId: string,
  taskId: string,
  body: {
    title?: string;
    executionInstruction?: string;
    inputVersion?: string;
    deliverable?: string;
    acceptanceCriteria?: string;
    dependsOn?: import('@cockpit/contracts').StudioDependencyRef[];
  }
): Promise<{ ok: boolean; task: import('@cockpit/contracts').StudioTaskRecord }> {
  const res = await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/studio/tasks/${encodeURIComponent(taskId)}/definition`),
    {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify(body),
    }
  );
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    task?: import('@cockpit/contracts').StudioTaskRecord;
    error?: string;
  };
  if (!res.ok || !data.task) throw new Error(data.error ?? `修改任务定义失败 (${res.status})`);
  return { ok: true, task: data.task };
}

/** 人类操作者撤销计划中的待派/等依赖任务（上游完成后亦不再派发已撤销任务） */
export async function cancelStudioTaskDispatch(
  roomId: string,
  taskId: string,
  reason?: string
): Promise<{ ok: boolean; task: import('@cockpit/contracts').StudioTaskRecord }> {
  const res = await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/studio/tasks/${encodeURIComponent(taskId)}/dispatch/cancel`),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify(reason ? { reason } : {}),
    }
  );
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    task?: import('@cockpit/contracts').StudioTaskRecord;
    error?: string;
  };
  if (!res.ok || !data.task) throw new Error(data.error ?? `撤销计划派发失败 (${res.status})`);
  return { ok: true, task: data.task };
}

/** 读取群内成员互 @ 接力队列 */
export async function fetchRoomRelays(
  roomId: string
): Promise<import('@cockpit/contracts').RoomRelayRecord[]> {
  const res = await fetch(apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/relays`), {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (!res.ok) return [];
  const data = (await res.json().catch(() => ({}))) as {
    relays?: import('@cockpit/contracts').RoomRelayRecord[];
  };
  return Array.isArray(data.relays) ? data.relays : [];
}

/** 群内 @同事协作（立即上群聊，对方空闲直发原会话，忙碌按席位排队） */
export async function postRoomRelay(
  roomId: string,
  body: {
    toRunId: string;
    content: string;
    kind?: import('@cockpit/contracts').RoomRelayKind;
    fromRunId?: string;
    fromLabel?: string;
    groupId?: string;
    taskId?: string;
    threadRootTurnId?: string;
    idempotencyKey?: string;
    requiresScopeChange?: boolean;
  }
): Promise<{
  ok: boolean;
  duplicate?: boolean;
  relay?: import('@cockpit/contracts').RoomRelayRecord;
  turn?: import('@cockpit/contracts').RoomTurnRecord;
  error?: string;
}> {
  const res = await fetch(apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/relay`), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    duplicate?: boolean;
    relay?: import('@cockpit/contracts').RoomRelayRecord;
    turn?: import('@cockpit/contracts').RoomTurnRecord;
    error?: string;
  };
  if (!res.ok && !data.relay) throw new Error(data.error ?? `发送群内 @协作失败 (${res.status})`);
  return {
    ok: Boolean(data.ok),
    duplicate: data.duplicate,
    relay: data.relay,
    turn: data.turn,
    error: data.error,
  };
}

/** 对超时待核对的接力单执行原会话只读对账（支持 Codex / Antigravity；结果不明绝不自动重发） */
export async function reconcileRoomRelay(
  roomId: string,
  relayId: string,
  opts?: { autoComplete?: boolean }
): Promise<{
  ok: boolean;
  probe?: import('@cockpit/contracts').RoomRelayReconciliationResult;
  autoCompleted?: boolean;
  relay?: import('@cockpit/contracts').RoomRelayRecord;
  error?: string;
}> {
  const res = await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/relays/${encodeURIComponent(relayId)}/reconcile`),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify(opts ?? {}),
    }
  );
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    probe?: import('@cockpit/contracts').RoomRelayReconciliationResult;
    autoCompleted?: boolean;
    relay?: import('@cockpit/contracts').RoomRelayRecord;
    error?: string;
  };
  if (!res.ok) throw new Error(data.error ?? `原会话只读对账失败 (${res.status})`);
  return {
    ok: Boolean(data.ok),
    probe: data.probe,
    autoCompleted: data.autoCompleted,
    relay: data.relay,
    error: data.error,
  };
}

/** 人类操作者核清超时待核对队列（保留旧记录且绝不重发旧单，核清后自动放行后续排队项） */
export async function resolveRoomRelay(
  roomId: string,
  relayId: string,
  body: {
    action: 'mark_failed' | 'mark_completed' | 'mark_cancelled';
    reason: string;
    replyText?: string;
    confirmSandboxRestored?: boolean;
    sandboxRestoreReason?: string;
  }
): Promise<{
  ok: boolean;
  duplicate?: boolean;
  drained?: boolean;
  relay?: import('@cockpit/contracts').RoomRelayRecord;
  error?: string;
}> {
  const res = await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/relays/${encodeURIComponent(relayId)}/resolve`),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify(body),
    }
  );
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    duplicate?: boolean;
    drained?: boolean;
    relay?: import('@cockpit/contracts').RoomRelayRecord;
    error?: string;
  };
  if (!res.ok) throw new Error(data.error ?? `队列核清失败 (${res.status})`);
  return {
    ok: Boolean(data.ok),
    duplicate: data.duplicate,
    drained: data.drained,
    relay: data.relay,
    error: data.error,
  };
}

export interface StudioTaskCommandApproval {
  allowSandboxedCommands: true;
  expectedTaskRevision: number;
  expectedActivePlanDispatchKey: string;
}

export interface RoomRelayRetryOptions {
  commandScopeApproval?: StudioTaskCommandApproval;
}

export async function approveStudioTaskCommands(
  roomId: string,
  taskId: string,
  confirmation: StudioTaskCommandApproval
): Promise<{
  ok: boolean;
  task: import('@cockpit/contracts').StudioTaskRecord;
  relay?: import('@cockpit/contracts').RoomRelayRecord;
  waitingDependency?: boolean;
}> {
  const res = await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/studio/tasks/${encodeURIComponent(taskId)}/command-scope`),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify(confirmation),
    }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok || !data.task) throw new Error(data.error ?? `确认本任务命令授权失败 (${res.status})`);
  return data;
}

/** 对已失败或已撤销的群内协作/计划单，保留旧失败现场并以全新批次重新派发 */
export async function retryRoomRelay(
  roomId: string,
  relayId: string,
  options: RoomRelayRetryOptions = {}
): Promise<{
  ok: boolean;
  previousRelayId?: string;
  relay?: import('@cockpit/contracts').RoomRelayRecord;
  turn?: import('@cockpit/contracts').RoomTurnRecord;
  error?: string;
}> {
  const res = await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/relays/${encodeURIComponent(relayId)}/retry`),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify(options),
    }
  );
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    previousRelayId?: string;
    relay?: import('@cockpit/contracts').RoomRelayRecord;
    turn?: import('@cockpit/contracts').RoomTurnRecord;
    error?: string;
  };
  if (!res.ok) throw new Error(data.error ?? `新批次重派失败 (${res.status})`);
  return {
    ok: Boolean(data.ok),
    previousRelayId: data.previousRelayId,
    relay: data.relay,
    turn: data.turn,
    error: data.error,
  };
}

/** 一键直接确认完成交付结案（不绕繁琐流程，直接推进话题至「交付」） */
export async function quickCompleteRoomStudio(
  roomId: string,
  summary?: string
): Promise<{
  ok: boolean;
  group?: import('@cockpit/contracts').StudioGroupRecord;
  reportTurnId?: string;
  error?: string;
}> {
  const res = await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/studio/quick-complete`),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify(summary ? { summary } : {}),
    }
  );
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    group?: import('@cockpit/contracts').StudioGroupRecord;
    reportTurnId?: string;
    error?: string;
  };
  if (!res.ok) throw new Error(data.error ?? `确认完成交付失败 (${res.status})`);
  return {
    ok: Boolean(data.ok),
    group: data.group,
    reportTurnId: data.reportTurnId,
    error: data.error,
  };
}

/** 查询讨论组内 WorkBuddy / 拉取席位的待办请求与旧房间状态 */
export async function fetchRoomTurnRequests(
  roomId: string,
  speakerRunId?: string
): Promise<{
  requests: import('@cockpit/contracts').RoomTurnRequestRecord[];
  activeRequest: import('@cockpit/contracts').RoomTurnRequestRecord | null;
  legacyState?: {
    status: 'has_request' | 'needs_review' | 'not_applicable';
    activeRequest?: import('@cockpit/contracts').RoomTurnRequestRecord;
    reason?: string;
  };
}> {
  const qs = speakerRunId ? `?speakerRunId=${encodeURIComponent(speakerRunId)}` : '';
  const res = await fetch(apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/turn-requests${qs}`), {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (!res.ok) return { requests: [], activeRequest: null };
  const data = (await res.json().catch(() => ({}))) as {
    requests?: import('@cockpit/contracts').RoomTurnRequestRecord[];
    activeRequest?: import('@cockpit/contracts').RoomTurnRequestRecord | null;
    legacyState?: {
      status: 'has_request' | 'needs_review' | 'not_applicable';
      activeRequest?: import('@cockpit/contracts').RoomTurnRequestRecord;
      reason?: string;
    };
  };
  return {
    requests: Array.isArray(data.requests) ? data.requests : [],
    activeRequest: data.activeRequest ?? null,
    legacyState: data.legacyState,
  };
}

/** 旧房间经人工确认后显式签发新的 WorkBuddy 待办请求 */
export async function issueRoomTurnRequest(
  roomId: string,
  speakerRunId: string
): Promise<{ ok: boolean; request: import('@cockpit/contracts').RoomTurnRequestRecord }> {
  const res = await fetch(apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/turn-requests/issue`), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify({ speakerRunId }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    request?: import('@cockpit/contracts').RoomTurnRequestRecord;
    error?: string;
  };
  if (!res.ok || !data.request) throw new Error(data.error ?? `签发待办请求失败 (${res.status})`);
  return { ok: true, request: data.request };
}

/** 人类操作者确认按原 requestId 入队派发 WorkBuddy 待办请求（幂等，严禁对 needs_review 盲目重发） */
export async function dispatchRoomTurnRequest(
  roomId: string,
  requestId: string
): Promise<{
  ok: boolean;
  idempotent?: boolean;
  request?: import('@cockpit/contracts').RoomTurnRequestRecord;
  error?: string;
}> {
  const res = await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/turn-requests/${encodeURIComponent(requestId)}/dispatch`),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify({}),
    }
  );
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    idempotent?: boolean;
    request?: import('@cockpit/contracts').RoomTurnRequestRecord;
    error?: string;
  };
  if (!res.ok) throw new Error(data.error ?? `按原请求入队派发失败 (${res.status})`);
  return {
    ok: Boolean(data.ok),
    idempotent: data.idempotent,
    request: data.request,
    error: data.error,
  };
}

/** 只读核对 WorkBuddy 目标原会话 .jsonl 日志，通过则单事务原子入账并推进发言 */
export async function verifyRoomTurnRequest(
  roomId: string,
  requestId: string
): Promise<{
  ok: boolean;
  verified?: boolean;
  idempotent?: boolean;
  status?: string;
  reason?: string;
  error?: string;
  buddyIdCorroborated?: boolean;
}> {
  const res = await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/turn-requests/${encodeURIComponent(requestId)}/verify`),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify({}),
    }
  );
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    verified?: boolean;
    idempotent?: boolean;
    status?: string;
    reason?: string;
    error?: string;
    buddyIdCorroborated?: boolean;
  };
  if (!res.ok) throw new Error(data.error ?? `核对原日志失败 (${res.status})`);
  return {
    ok: Boolean(data.ok),
    verified: data.verified,
    idempotent: data.idempotent,
    status: data.status,
    reason: data.reason,
    error: data.error,
    buddyIdCorroborated: data.buddyIdCorroborated,
  };
}

/** 单事务超时跳席（CAS 保护，防旧超时把下一轮误跳过） */
export async function expireRoomTurnRequest(
  roomId: string,
  requestId: string,
  reason?: string
): Promise<{ ok: boolean; advanced: boolean; status?: string }> {
  const res = await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/turn-requests/${encodeURIComponent(requestId)}/expire`),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify({ reason }),
    }
  );
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    advanced?: boolean;
    status?: string;
    error?: string;
  };
  if (!res.ok) throw new Error(data.error ?? `跳过本轮失败 (${res.status})`);
  return { ok: true, advanced: Boolean(data.advanced), status: data.status };
}

export async function sendDshChat(opts: {
  isMasterBrain?: boolean;
  sessionId?: string;
  cwd?: string;
  message: string;
} & ({
  singleSubmission: true;
  roomId: string;
  claimKey: string;
  previousTargetSessionId?: string;
} | {
  singleSubmission?: undefined;
})): Promise<{ ok: boolean; sessionId: string; model: string }> {
  if (!IS_DSH_EMBEDDED) {
    throw new Error('请从 DeepSeek Harness 左侧「联调工作台」进入，即可使用本机 DSH 原生对话');
  }
  const res = await fetchDshChatResponse(`${DSH_PLUGIN_BASE}/dsh-chat`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'x-solo-cockpit-workbench': '1' },
    body: JSON.stringify(opts),
  }, opts.singleSubmission === true);
  const data = (await res.json()) as { ok?: boolean; sessionId?: string; model?: string; error?: string };
  if (!res.ok) throw new Error(data.error ?? `发送给 DeepSeek Harness 失败 (${res.status})`);
  return { ok: true, sessionId: data.sessionId ?? opts.sessionId ?? '', model: data.model ?? 'deepseek-flash' };
}

/** 拉取待处理的 DSH Flash 群主脑总管请求队列 */
export async function fetchPendingBrainRequests(
  roomId?: string
): Promise<import('@cockpit/contracts').RoomBrainRequestRecord[]> {
  const q = roomId ? `?roomId=${encodeURIComponent(roomId)}` : '';
  const res = await fetch(apiUrl(`/api/brain-requests/pending${q}`), {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (!res.ok) return [];
  const data = (await res.json().catch(() => ({}))) as {
    requests?: import('@cockpit/contracts').RoomBrainRequestRecord[];
  };
  return Array.isArray(data.requests) ? data.requests : [];
}

/** 原子认领主脑总管请求（与 DSH 后端常驻轮询互斥防重） */
export async function claimRoomBrainRequest(
  roomId: string,
  requestId: string,
  claimedBy = 'dsh-web-embedded'
): Promise<{
  ok: boolean;
  claimed: boolean;
  resumeOnly: boolean;
  request?: import('@cockpit/contracts').RoomBrainRequestRecord;
}> {
  const res = await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/brain-requests/${encodeURIComponent(requestId)}/claim`),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify({ claimedBy }),
    }
  );
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    claimed?: boolean;
    resumeOnly?: boolean;
    request?: import('@cockpit/contracts').RoomBrainRequestRecord;
  };
  if (!res.ok) return { ok: false, claimed: false, resumeOnly: false };
  return {
    ok: data.ok === true,
    claimed: data.claimed === true,
    resumeOnly: data.resumeOnly === true,
    request: data.request,
  };
}

/** 提交 DSH Flash 主脑回复（服务端自动解析并执行受控动作块） */
export async function completeRoomBrainRequest(
  roomId: string,
  requestId: string,
  payload: { rawReply: string; model?: string; sessionId?: string }
): Promise<{ ok: boolean }> {
  const res = await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/brain-requests/${encodeURIComponent(requestId)}/complete`),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify(payload),
    }
  );
  return { ok: res.ok };
}

/** 登记 DSH Flash 主脑失败原因，避免界面一直转圈 */
export async function failRoomBrainRequest(
  roomId: string,
  requestId: string,
  errorReason: string,
  claimedBy = 'dsh-web-embedded'
): Promise<void> {
  await fetch(
    apiUrl(`/api/rooms/${encodeURIComponent(roomId)}/brain-requests/${encodeURIComponent(requestId)}/fail`),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: writeHeaders(true),
      body: JSON.stringify({ errorReason, claimedBy }),
    }
  ).catch(() => {});
}

export interface ChatGptMcpConfig {
  endpointPath: string;
  localUrl: string;
  defaultModel: string;
  defaultReasoningEffort: string;
  tools: string[];
}

export async function fetchChatGptMcpConfig(): Promise<ChatGptMcpConfig> {
  const res = await fetch(apiUrl('/api/settings/chatgpt-mcp'), { credentials: 'same-origin', cache: 'no-store' });
  if (!res.ok) throw new Error(`读取 ChatGPT MCP 配置失败 (${res.status})`);
  return res.json();
}

export async function rotateChatGptMcpSecret(): Promise<ChatGptMcpConfig> {
  const res = await fetch(apiUrl('/api/settings/chatgpt-mcp'), {
    method: 'POST',
    credentials: 'same-origin',
    headers: writeHeaders(true),
    body: JSON.stringify({}),
  });
  if (!res.ok) throw new Error(`重置 ChatGPT MCP 路径令牌失败 (${res.status})`);
  return res.json();
}

export interface WsCallbacks {
  onStatus: (status: 'connected' | 'reconnecting' | 'disconnected', attempt: number) => void;
  onBatch: (msg: Extract<UiWsServerMsg, { type: 'event.batch' }>) => void;
  onResyncRequired: (reason: string) => void;
}

export function connectEventStream(cbs: WsCallbacks): () => void {
  let disposed = false;

  const handleServerMsg = (raw: string) => {
    try {
      const msg = JSON.parse(raw) as UiWsServerMsg;
      if (msg.type === 'resync_required') {
        cbs.onResyncRequired(msg.reason);
        return;
      }
      if (msg.type === 'event.batch') {
        if (msg.throughSeq > lastAppliedSeq) lastAppliedSeq = msg.throughSeq;
        cbs.onBatch(msg);
      }
    } catch {
      // ignore
    }
  };

  if (IS_DSH_EMBEDDED) {
    const openSse = () => {
      if (disposed) return;
      const url = apiUrl(
        `/api/events/stream?streamId=${encodeURIComponent(currentStreamId)}&afterSeq=${encodeURIComponent(String(lastAppliedSeq))}`
      );
      const source = new EventSource(url, { withCredentials: true });
      es = source;
      source.onopen = () => {
        reconnectCount = 0;
        cbs.onStatus('connected', 0);
      };
      source.onmessage = (ev) => handleServerMsg(String(ev.data));
      source.onerror = () => {
        source.close();
        if (disposed) return;
        reconnectCount++;
        cbs.onStatus('reconnecting', reconnectCount);
        const delay = Math.min(15_000, 1000 * Math.pow(2, Math.min(reconnectCount - 1, 4)));
        reconnectTimer = setTimeout(openSse, delay);
      };
    };
    openSse();
    return () => {
      disposed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      es?.close();
      es = null;
      cbs.onStatus('disconnected', 0);
    };
  }

  const openSocket = () => {
    if (disposed) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(`${proto}//${location.host}/ws`);
    ws = socket;

    socket.onopen = () => {
      reconnectCount = 0;
      cbs.onStatus('connected', 0);
      socket.send(JSON.stringify({ type: 'subscribe', streamId: currentStreamId, afterSeq: lastAppliedSeq }));
    };

    socket.onmessage = (ev) => handleServerMsg(String(ev.data));

    socket.onclose = () => {
      if (disposed) return;
      reconnectCount++;
      cbs.onStatus('reconnecting', reconnectCount);
      const delay = Math.min(15_000, 1000 * Math.pow(2, Math.min(reconnectCount - 1, 4)));
      reconnectTimer = setTimeout(openSocket, delay);
    };
  };

  openSocket();

  return () => {
    disposed = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    ws?.close();
    ws = null;
  };
}
