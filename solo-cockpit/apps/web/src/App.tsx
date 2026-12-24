import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Columns2,
  Copy,
  CornerUpLeft,
  Crown,
  Edit3,
  ExternalLink,
  EyeOff,
  Folder,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  Forward,
  Loader2,
  Lock,
  Moon,
  Paperclip,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Scale,
  Search,
  Settings,
  ShieldAlert,
  SquarePen,
  Sun,
  Terminal,
  Trash2,
  Undo2,
  Users,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import type {
  DshPermissionTriageResult,
  ExternalChatMessage,
  ExternalSessionDetail,
  ExternalSessionSummary,
  ExternalToolKind,
  RoomParticipant,
  RoomRequestUsageItem,
  RoomSandboxRestoreStatus,
  RoomSquadPresetId,
  RoomTurnRequestRecord,
  SessionArtifactItem,
} from '@cockpit/contracts';
import { SQUAD_PRESETS, getTacticalRoleMeta } from '@cockpit/contracts/room-roles';
import {
  IS_DSH_EMBEDDED,
  approveStudioTaskCommands,
  changeRoomHost,
  checkSession,
  claimDshRoomTurn,
  claimRoomBrainRequest,
  completeRoomBrainRequest,
  connectEventStream,
  createGroupChat,
  decideRoomTransfer,
  DeleteRoomBlockedError,
  deleteRoom,
  dispatchRoomExecution,
  dispatchRoomTurnRequest,
  dispatchStudioPlan,
  expireRoomTurnRequest,
  failRoomBrainRequest,
  fetchAllSessions,
  fetchDshLiveSession,
  fetchDshMasterBrain,
  fetchPendingBrainRequests,
  fetchRoomDialoguePrompt,
  fetchRoomStudio,
  fetchRoomTurnRequests,
  fetchSessionDetail,
  fetchMasterBrainHistory,
  fetchSnapshot,
  forwardSessionMessage,
  isDshHostSummaryPending,
  issueRoomTurnRequest,
  openStandaloneWindow,
  parseStrictTrailingSignal,
  postRoomTurn,
  quickCompleteRoomStudio,
  reconcileRoomRelay,
  releaseCodexLocks,
  renameRoomTitle,
  resolveRoomRelay,
  retryRoomRelay,
  selectDshSessionModel,
  sendDshChat,
  sendToSession,
  setRoomParticipantOnline,
  startRoomStudio,
  submitCommand,
  triageDshPermission,
  updateRoomProposal,
  verifyRoomTurnRequest,
  withdrawRoomAgreement,
  type RoomStudioResponse,
} from './core/api.js';
import { dshRoomReceiptAction, inspectDshRoomTurn } from './core/dsh-room-turn.js';
import {
  createPathAttachment,
  formatAttachmentsBlock,
  formatBytes,
  readLocalFilesToAttachments,
  type MessageFileAttachment,
} from './core/attachments.js';
import { useCockpitStore } from './state/store.js';
import { PairingGate } from './components/PairingGate.js';
import { SettingsModal } from './components/SettingsModal.js';
import { ArtifactDrawer } from './components/ArtifactDrawer.js';
import { ChatView } from './components/ChatView.js';
import { MarkdownBody } from './components/MarkdownBody.js';
import { CreateGroupChatModal, ForwardModal, NewChatModal, type GroupMemberDraft } from './components/SimpleModals.js';
import { SplitSessionPane } from './components/SplitSessionPane.js';
import { StudioBoard, describeTaskPlanDispatch } from './components/StudioBoard.js';
import { ToolBadge, TOOL_BADGE_META } from './components/ToolBadge.js';
import { TopicWorkflowBar } from './components/TopicWorkflowBar.js';
import { WorkflowSwimlanes } from './components/WorkflowSwimlanes.js';
import { DecisionPanel } from './components/DecisionPanel.js';
import { buildWorkflowLanes } from './core/workflow-lanes.js';
import { describeTopicWorkflow, groupTopicRooms, isTopicSyncEvent, type TopicRoomExtras } from './core/topic-workflow.js';
import {
  buildStudioDraftOwnerOverrides,
  isCurrentStudioDraft,
  studioDraftBlockReason,
  studioDraftOwnerOptions,
} from './core/studio-draft.js';
import {
  draftCommandConsentLabel,
  studioDraftScopeRows,
  studioRelayRetryPolicy,
  studioUnsentCommandApproval,
  type StudioCommandApproval,
} from './core/studio-command-scope.js';

const HIDDEN_SESSIONS_KEY = 'solo_cockpit_hidden_sessions_v1';
const ROOM_DRAFTS_KEY = 'solo_cockpit_room_drafts_v1';
const STUDIO_DRAFT_COMMAND_OPTOUTS_KEY = 'solo_cockpit_studio_draft_command_optouts_v1';

interface RoomReplyTarget {
  turnId: string;
  shortId: string;
  speakerLabel: string;
  excerpt: string;
}

interface RoomDraftEntry {
  text: string;
  replyTo?: RoomReplyTarget;
}

/** 构造与后端全文核验器严格一致的 WorkBuddy 手动唤醒指令（仅含公开参数） */
function buildWbWakePrompt(roomId: string, req: RoomTurnRequestRecord): string {
  return [
    `请通过 agent-room MCP 取件并回复当前讨论组（仅限公开参数，不含任何密钥）：`,
    `- 先调用 room_read 读取房间 ${roomId}`,
    `- 再调用 room_post 暂存：roomName=${roomId}，seatRunId=${req.speakerRunId}，requestId=${req.requestId}，content 为完整正文，signal 为你的表决（AGREE / ASK_PEER / ESCALATE）`,
    req.targetSessionId ? `- 目标原会话 sessionId：${req.targetSessionId}` : '',
    `最终助手回复必须严格按以下格式输出（暂存后由 Hub 自动只读全文核验原日志并入账）：`,
    `1) 第 1 行只写裸 requestId：${req.requestId}（不加任何前缀、空格或符号）`,
    `2) 第 2 行只写裸 verifyCode：${req.verifyCode}（不加任何前缀、空格或符号）`,
    `3) 第 3 行起逐字原样输出与 room_post 完全一致的完整正文（保留行首与内部缩进/空格/空行，勿 trim 改动）`,
    `4) 最后独立一行只写 [SIGNAL: AGREE]、[SIGNAL: ASK_PEER] 或 [SIGNAL: ESCALATE]`,
  ]
    .filter(Boolean)
    .join('\n');
}

interface WbTurnUiState {
  badge: string;
  sidebarBadge: string;
  barTitle: string;
  bannerDesc: string;
  deliveryTag: string;
  tone: 'ok' | 'warn' | 'accent' | 'idle';
  spinning: boolean;
  canDispatch: boolean;
  canCopyWake: boolean;
  note?: string;
}

/** 统一映射 RoomTurnRequestRecord.status + deliveryStatus + deliveryNote 的前端展示态 */
function describeWbTurnUiState(
  req: RoomTurnRequestRecord | null,
  legacyNeedsReview: boolean,
  legacyReason?: string
): WbTurnUiState {
  const ds = req?.deliveryStatus;
  if (req?.status === 'pending_verify') {
    return {
      badge: '待核对',
      sidebarBadge: '待核对',
      barTitle: '待核对 · WB 已暂存回复，Hub 自动核验原日志后入账',
      bannerDesc: 'WB 已提交暂存回复，Hub 正在自动只读核验原日志并原子入账（也可手动点核对）',
      deliveryTag: ds === 'delivered' ? '已送达 · 自动核验中' : '自动核验中',
      tone: 'ok',
      spinning: false,
      canDispatch: false,
      canCopyWake: true,
      note: req.verificationNote || req.deliveryNote,
    };
  }
  if (req?.status === 'needs_review' || ds === 'needs_review' || legacyNeedsReview) {
    return {
      badge: '投递待核对',
      sidebarBadge: '投递待核对',
      barTitle: req
        ? '投递待核对 · 保留原请求号（严禁盲目重发）'
        : '投递待核对 · 旧房间 WB 席位待人工确认（needs_review）',
      bannerDesc:
        req?.deliveryNote ||
        req?.verificationNote ||
        legacyReason ||
        '保留原请求号，请核对 WB 原会话日志后再决定下一步（严禁盲目重发）',
      deliveryTag: '投递待核对',
      tone: 'warn',
      spinning: false,
      canDispatch: false,
      canCopyWake: false,
      note: req?.deliveryNote || req?.verificationNote || legacyReason,
    };
  }
  if (req?.status === 'pending' && ds === 'sending') {
    return {
      badge: 'WB 派发中',
      sidebarBadge: 'WB派发中',
      barTitle: 'WB 派发中 · 正在按原请求号投递目标原会话',
      bannerDesc: req.deliveryNote || '正在按原请求号向目标 WorkBuddy 原会话投递，请等待通道回执',
      deliveryTag: '派发中',
      tone: 'accent',
      spinning: true,
      canDispatch: false,
      canCopyWake: false,
      note: req.deliveryNote,
    };
  }
  if (req?.status === 'pending' && ds === 'queued') {
    return {
      badge: 'WB 已入队',
      sidebarBadge: 'WB排队中',
      barTitle: 'WB 已入队 · 等待目标原会话空闲后单次投递',
      bannerDesc: req.deliveryNote || '已按原请求号入队，等待目标原会话空闲后单次投递',
      deliveryTag: '排队中',
      tone: 'accent',
      spinning: false,
      canDispatch: false,
      canCopyWake: true,
      note: req.deliveryNote,
    };
  }
  if (req?.status === 'pending' && ds === 'delivered') {
    return {
      badge: '已送达 · 待核对',
      sidebarBadge: '已送达WB',
      barTitle: '已送达 WB · 等待暂存与原日志全文核验入账',
      bannerDesc: req.deliveryNote || '原会话已应答，等待暂存与 Hub 自动核验原日志后入账',
      deliveryTag: '已送达',
      tone: 'ok',
      spinning: false,
      canDispatch: false,
      canCopyWake: true,
      note: req.deliveryNote,
    };
  }
  if (req?.status === 'pending' && ds === 'not_started') {
    return {
      badge: '未启动 · 手动取件',
      sidebarBadge: '待WB取件',
      barTitle: '进程未启动 · 已安全回退待 WB 手动取件',
      bannerDesc: '发送进程未启动，已安全回退手动取件；请复制唤醒词粘贴到 WB 原会话',
      deliveryTag: '进程未启动 · 回退手动',
      tone: 'warn',
      spinning: false,
      canDispatch: false,
      canCopyWake: true,
      note: req.deliveryNote || req.verificationNote,
    };
  }
  return {
    badge: '待 WB 手动取件',
    sidebarBadge: '待WB取件',
    barTitle: '待 WB 手动取件 · 请粘贴唤醒词到 WB 原会话',
    bannerDesc: '建群不会自动唤醒 WB 桌面端，请复制唤醒词粘贴到 WB 原会话',
    deliveryTag: '手动取件',
    tone: 'idle',
    spinning: false,
    canDispatch: Boolean(req && req.status === 'pending' && ds === 'manual' && req.targetSessionId),
    canCopyWake: Boolean(req),
    note: req?.deliveryNote || req?.verificationNote,
  };
}

function loadRoomDrafts(): Record<string, RoomDraftEntry> {
  try {
    const raw = localStorage.getItem(ROOM_DRAFTS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, RoomDraftEntry> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        const entry = v as Record<string, unknown>;
        const text = typeof entry.text === 'string' ? entry.text : '';
        const rt = entry.replyTo as Record<string, unknown> | undefined;
        const replyTo =
          rt && typeof rt.turnId === 'string' && typeof rt.shortId === 'string'
            ? {
                turnId: rt.turnId,
                shortId: rt.shortId,
                speakerLabel: typeof rt.speakerLabel === 'string' ? rt.speakerLabel : '',
                excerpt: typeof rt.excerpt === 'string' ? rt.excerpt : '',
              }
            : undefined;
        if (text || replyTo) out[k] = { text, replyTo };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function saveRoomDrafts(drafts: Record<string, RoomDraftEntry>): void {
  try {
    localStorage.setItem(ROOM_DRAFTS_KEY, JSON.stringify(drafts));
  } catch {
    // 忽略隐私模式或配额异常
  }
}

function loadStudioDraftCommandOptOuts(): Set<string> {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(STUDIO_DRAFT_COMMAND_OPTOUTS_KEY) ?? '[]');
    if (Array.isArray(saved)) return new Set(saved.filter((id): id is string => typeof id === 'string'));
  } catch {
    // Storage may be unavailable in an embedded or private browser context.
  }
  return new Set();
}

function StudioCommandApprovalDetails({
  approval,
  testId,
  buttonLabel,
  busy,
  disabled,
  onConfirm,
}: {
  approval: StudioCommandApproval;
  testId: { review: string; confirm: string };
  buttonLabel: string;
  busy: boolean;
  disabled: boolean;
  onConfirm: () => void;
}) {
  return (
    <details className="rounded-xl border px-2.5 py-2" style={{ borderColor: 'var(--border)', color: 'var(--text)' }}>
      <summary data-testid={testId.review} className="cursor-pointer font-medium">
        核对本地命令权限
      </summary>
      <div className="pt-2 space-y-1.5">
        <p>{approval.currentCommands} → 允许 Codex 沙箱内本地命令。</p>
        <p>此次授权只适用于当前任务。Codex 禁止访问外网，写入限以下已批准目录。</p>
        <ul className="list-disc pl-4">
          {approval.writableRoots.map((root, index) => (
            <li key={`${index}:${root}`} className="break-all font-mono">{root}</li>
          ))}
        </ul>
        {approval.worktreePath && (
          <p className="break-all">实际写入限上述目录与工作树 {approval.worktreePath} 的交集。</p>
        )}
        <button
          type="button"
          data-testid={testId.confirm}
          disabled={disabled}
          onClick={onConfirm}
          className="rounded-lg px-2.5 py-0.5 text-[11px] font-semibold cursor-pointer disabled:opacity-45"
          style={{ background: 'var(--appr)', color: '#fff' }}
        >
          {busy ? '正在确认…' : buttonLabel}
        </button>
      </div>
    </details>
  );
}

const CIRCLE_NUMS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'];
function seatCircle(seatNumber: number): string {
  return CIRCLE_NUMS[Math.max(1, seatNumber) - 1] ?? `(${seatNumber})`;
}

function formatAppShort(tool?: ExternalToolKind, fallbackLabel?: string): string {
  if (tool === 'codex') return 'Codex';
  if (tool === 'chatgpt') return 'ChatGPT';
  if (tool === 'antigravity') return 'Anti';
  if (tool === 'workbuddy') return 'WB';
  if (tool === 'grok') return 'Grok';
  if (tool === 'dsh') return 'DSH';
  if (tool === 'claude') return 'Claude';
  if (tool === 'opencode') return 'OpenCode';
  return fallbackLabel?.slice(0, 10) || 'AI';
}

function formatMemberBadge(p: RoomParticipant, hostRunId: string | undefined, idx: number): string {
  const seat = p.seatNumber ?? idx + 1;
  const appName = formatAppShort(p.tool, p.roleLabel);
  const isHost = hostRunId ? p.runId === hostRunId : idx === 0;
  return `${seatCircle(seat)} ${appName}${isHost ? '｜主持' : ''}`;
}

function formatDispatchShortTitle(p: RoomParticipant): string {
  const raw = (p.sessionTitle || p.roleLabel || '').trim();
  if (!raw) return formatAppShort(p.tool, '会话');
  return raw.length > 14 ? `${raw.slice(0, 14)}…` : raw;
}

function loadHiddenSessionKeys(): Set<string> {
  try {
    const raw = localStorage.getItem(HIDDEN_SESSIONS_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? new Set(arr.filter((x): x is string => typeof x === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

type ActiveTarget =
  | { kind: 'master_brain' }
  | { kind: 'session'; nodeId: string; tool: ExternalToolKind; sessionId: string }
  | { kind: 'room'; roomId: string };

type FilterTab = 'all' | ExternalToolKind | 'room';

const TOOL_META: Record<ExternalToolKind, { label: string; short: string; color: string; bg: string }> = {
  dsh: { label: 'DeepSeek Harness', short: 'DSH', color: '#a371f7', bg: 'rgba(163,113,247,0.16)' },
  codex: { label: 'Codex', short: 'Codex', color: '#3fb950', bg: 'rgba(63,185,80,0.16)' },
  chatgpt: { label: 'ChatGPT 聊天', short: 'ChatGPT', color: '#10a37f', bg: 'rgba(16,163,127,0.16)' },
  antigravity: { label: 'Antigravity', short: 'Anti', color: '#06b6d4', bg: 'rgba(6,182,212,0.16)' },
  workbuddy: { label: 'WorkBuddy', short: 'WB', color: '#ec4899', bg: 'rgba(236,72,153,0.16)' },
  grok: { label: 'Grok Build', short: 'Grok', color: '#f97316', bg: 'rgba(249,115,22,0.16)' },
  claude: { label: 'Claude Code', short: 'Claude', color: '#f0a020', bg: 'rgba(240,160,32,0.16)' },
  opencode: { label: 'OpenCode', short: 'OpenCode', color: '#58a6ff', bg: 'rgba(88,166,255,0.16)' },
};

function formatRelTime(ts: number): string {
  if (!ts) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}小时前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function App() {
  const {
    authenticated,
    setAuthenticated,
    setConnectionStatus,
    applySnapshot,
    applyEventBatch,
    theme,
    setTheme,
    nodes,
    rooms,
    roomTurns,
    approvals,
    setSettingsOpen,
    toasts,
    pushToast,
  } = useCockpitStore();

  // 核心极简三栏状态
  const [sessions, setSessions] = useState<ExternalSessionSummary[]>([]);
  const [loadingSessions, setLoadingSessions] = useState(false);
  const [search, setSearch] = useState('');
  const [filterTab, setFilterTab] = useState<FilterTab>('all');
  const [active, setActive] = useState<ActiveTarget>({ kind: 'master_brain' });

  // 主脑会话状态（复用 DeepSeek Harness 原生会话）
  const [brainSessionId, setBrainSessionId] = useState('session-solo-cockpit-master-brain');
  const [brainModel, setBrainModel] = useState('deepseek-flash');
  const [brainDshLive, setBrainDshLive] = useState(IS_DSH_EMBEDDED);
  const [needsDshRestart, setNeedsDshRestart] = useState(false);
  const [brainMessages, setBrainMessages] = useState<ExternalChatMessage[]>([]);
  const [brainRunning, setBrainRunning] = useState(false);

  // 当前选中工具会话的详情与产物 + 按会话隔离的发送状态（不同会话 0 阻塞并发）
  const [detail, setDetail] = useState<ExternalSessionDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const silentDetailInFlightRef = useRef(false);
  const [sendingSessions, setSendingSessions] = useState<
    Record<string, { startedAt: number; optimisticUser: ExternalChatMessage }>
  >({});
  const activeTargetRef = useRef<ActiveTarget>(active);
  activeTargetRef.current = active;
  const detailReqSeqRef = useRef(0);
  const makeSessionKey = useCallback(
    (nodeId: string, tool: ExternalToolKind, sessionId: string) => `${nodeId}:${tool}:${sessionId}`,
    []
  );
  const [artifactOpen, setArtifactOpen] = useState(false);
  const [splitTarget, setSplitTarget] = useState<{ nodeId: string; tool: ExternalToolKind; sessionId: string } | null>(null);
  const [dshSwitchOpen, setDshSwitchOpen] = useState(false);
  const [dshTargetModel, setDshTargetModel] = useState('deepseek-reasoner');
  const [dshSwitching, setDshSwitching] = useState(false);
  const [dshTriageBanner, setDshTriageBanner] = useState<DshPermissionTriageResult | null>(null);
  const [decidingTransferId, setDecidingTransferId] = useState<string | null>(null);
  const [roomMoreOpen, setRoomMoreOpen] = useState(false);

  const copyRefText = useCallback(
    (text: string, label: string) => {
      const done = () => pushToast('ok', `已复制${label}：${text}`);
      if (navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(text).then(done).catch(() => {
          try {
            const ta = document.createElement('textarea');
            ta.value = text;
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            document.body.removeChild(ta);
            done();
          } catch {
            pushToast('info', `${label}：${text}`);
          }
        });
      } else {
        pushToast('info', `${label}：${text}`);
      }
    },
    [pushToast]
  );
  const [hiddenKeys, setHiddenKeys] = useState<Set<string>>(() => loadHiddenSessionKeys());
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(new Set());
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(new Set());
  const [showAllRecent, setShowAllRecent] = useState(false);
  const [liveRoomTrace, setLiveRoomTrace] = useState<
    Record<string, { speakerLabel: string; phase: string; detail: string; ts: number }>
  >({});
  const [expandedTurnMeta, setExpandedTurnMeta] = useState<Set<string>>(new Set());
  const [followRoomSpeaker, setFollowRoomSpeaker] = useState(true);

  const hideSessionKey = useCallback(
    (key: string) => {
      setHiddenKeys((prev) => {
        const next = new Set(prev);
        next.add(key);
        try {
          localStorage.setItem(HIDDEN_SESSIONS_KEY, JSON.stringify([...next]));
        } catch {}
        return next;
      });
      pushToast('info', '已从左侧列表隐藏该旧会话（不会删除原软件记录，随时可在左下角恢复）');
    },
    [pushToast]
  );

  const restoreHiddenSessions = useCallback(() => {
    setHiddenKeys(new Set());
    try {
      localStorage.removeItem(HIDDEN_SESSIONS_KEY);
    } catch {}
    pushToast('ok', '已恢复全部隐藏会话');
  }, [pushToast]);

  const toggleSplitView = useCallback(() => {
    if (splitTarget) {
      setSplitTarget(null);
      return;
    }
    const candidate =
      sessions.find((s) => s.sessionId !== brainSessionId && !hiddenKeys.has(s.key) && (active.kind !== 'session' || s.sessionId !== active.sessionId)) ??
      sessions[0];
    if (!candidate) {
      pushToast('info', '目前还没有其他会话可供并排对照');
      return;
    }
    setArtifactOpen(false);
    setSplitTarget({ nodeId: candidate.nodeId, tool: candidate.tool, sessionId: candidate.sessionId });
  }, [splitTarget, sessions, brainSessionId, hiddenKeys, active, pushToast]);

  // 弹窗状态
  const [newChatOpen, setNewChatOpen] = useState(false);
  const [dualChatOpen, setDualChatOpen] = useState(false);
  const [groupDraft, setGroupDraft] = useState<{
    topic?: string;
    sourceRoomId?: string;
    squadPreset?: RoomSquadPresetId;
    maxRounds?: number;
    members?: GroupMemberDraft[];
  } | null>(null);
  const [dispatchDraft, setDispatchDraft] = useState<{
    roomId: string;
    targetRunId: string;
    targetRoleLabel: string;
    targetTool?: ExternalToolKind;
    targetSeat?: number;
    targetOriginName?: string;
    channelHint: string;
    instruction: string;
    dispatchId: string;
  } | null>(null);
  const [dispatchSending, setDispatchSending] = useState(false);
  const [forwardDraft, setForwardDraft] = useState<{
    sourceLabel: string;
    fromNodeId: string;
    fromTool: ExternalToolKind;
    fromSessionId: string;
    text: string;
    availableArtifacts?: SessionArtifactItem[];
  } | null>(null);
  const [roomAttachments, setRoomAttachments] = useState<MessageFileAttachment[]>([]);
  const [roomShowPathBar, setRoomShowPathBar] = useState(false);
  const [roomPathDraft, setRoomPathDraft] = useState('');
  const roomFileInputRef = useRef<HTMLInputElement | null>(null);
  // 工作室（Studio）一屏极简任务板状态
  const [loadedRoomStudio, setLoadedRoomStudio] = useState<{ roomId: string; data: RoomStudioResponse } | null>(null);
  const [studioLoading, setStudioLoading] = useState(false);
  const [studioOpen, setStudioOpen] = useState(false);
  const [focusedStudioTaskId, setFocusedStudioTaskId] = useState<string | null>(null);
  const [oneClickDispatching, setOneClickDispatching] = useState(false);
  const [studioDraftOwnerChoices, setStudioDraftOwnerChoices] = useState<Record<string, Record<string, string>>>({});
  const [studioDraftCommandOptOuts, setStudioDraftCommandOptOuts] = useState(loadStudioDraftCommandOptOuts);
  const setStudioDraftCommandChoice = (draftId: string, allowed: boolean) => {
    setStudioDraftCommandOptOuts((prev) => {
      const next = new Set(prev);
      if (allowed) next.delete(draftId);
      else next.add(draftId);
      return next;
    });
  };
  useEffect(() => {
    try {
      sessionStorage.setItem(STUDIO_DRAFT_COMMAND_OPTOUTS_KEY, JSON.stringify([...studioDraftCommandOptOuts]));
    } catch {
      // Keep the selection in memory if browser storage is unavailable.
    }
  }, [studioDraftCommandOptOuts]);
  const [roomDiagnosticsOpen, setRoomDiagnosticsOpen] = useState(false);
  const [withdrawPromptRoomId, setWithdrawPromptRoomId] = useState<string | null>(null);
  const roomActionKeysRef = useRef(new Set<string>());
  const studioRequestEpochRef = useRef(0);
  const activeStudioRoomRef = useRef('');
  const snapshotRefreshRef = useRef<Promise<void> | null>(null);
  const snapshotRefreshAgainRef = useRef(false);
  const [relayActionBusy, setRelayActionBusy] = useState<string | null>(null);
  const [relayReplyDraft, setRelayReplyDraft] = useState<{ relayId: string; text: string } | null>(null);
  const [sandboxRestoreConfirmedRelayId, setSandboxRestoreConfirmedRelayId] = useState<string | null>(null);
  const sandboxRestoreReview = (relay?: { relayId?: string; sandboxRestoreStatus?: RoomSandboxRestoreStatus }) => {
    const relayId = relay?.relayId;
    const required = relay?.sandboxRestoreStatus === 'pending' || relay?.sandboxRestoreStatus === 'failed';
    const confirmed = Boolean(relayId && sandboxRestoreConfirmedRelayId === relayId);
    const blocked = required && !confirmed;
    return {
      blocked,
      checkbox: required && relayId ? (
        <label className="flex items-start gap-1.5 leading-relaxed" style={{ color: 'var(--text)' }}>
          <input
            type="checkbox"
            data-testid={`relay-sandbox-restored-${relayId}`}
            className="mt-0.5 shrink-0"
            checked={confirmed}
            disabled={Boolean(relayActionBusy)}
            onChange={(event) => setSandboxRestoreConfirmedRelayId(event.currentTarget.checked ? relayId : null)}
          />
          <span>已在原软件核实该会话权限已恢复</span>
        </label>
      ) : null,
      resolve(roomId: string, targetRelayId: string, body: Parameters<typeof resolveRoomRelay>[2]) {
        if (!required) return resolveRoomRelay(roomId, targetRelayId, body);
        if (blocked || targetRelayId !== relayId) return Promise.reject(new Error('请先在原软件核实该会话权限已恢复'));
        setSandboxRestoreConfirmedRelayId(null);
        return resolveRoomRelay(roomId, targetRelayId, {
          ...body,
          confirmSandboxRestored: true,
          sandboxRestoreReason: '操作者已在原软件核实会话权限恢复。',
        });
      },
    };
  };
  // WorkBuddy 手动取件与两段核验状态（按当前讨论组拉取）
  const [wbTurnState, setWbTurnState] = useState<{
    roomId: string;
    activeRequest: RoomTurnRequestRecord | null;
    requests: RoomTurnRequestRecord[];
    legacyState?: {
      status: 'has_request' | 'needs_review' | 'not_applicable';
      activeRequest?: RoomTurnRequestRecord;
      reason?: string;
    };
  } | null>(null);
  const [wbBusyAction, setWbBusyAction] = useState<string | null>(null);
  // ChatGPT 聊天模式（GPT-6.2 · Extra High）零额度手动/远程 MCP 讨论回填状态
  const [chatGptPasteOpenRoomId, setChatGptPasteOpenRoomId] = useState<string | null>(null);
  const [chatGptPasteText, setChatGptPasteText] = useState('');
  const [chatGptPasteSignal, setChatGptPasteSignal] = useState<'auto' | 'ASK_PEER' | 'AGREE' | 'ESCALATE'>('auto');
  const [chatGptBusy, setChatGptBusy] = useState(false);

  // 房间草稿与待回复引用按 roomId 独立隔离持久化 + 窄屏抽屉响应 + 跳回高亮
  const [roomDrafts, setRoomDrafts] = useState<Record<string, RoomDraftEntry>>(() => loadRoomDrafts());
  const [sendingRoomIds, setSendingRoomIds] = useState<Record<string, boolean>>({});
  const [viewportWidth, setViewportWidth] = useState<number>(() => (typeof window !== 'undefined' ? window.innerWidth : 1440));
  const [highlightedTurnId, setHighlightedTurnId] = useState<string | null>(null);
  const [expandedOlderRooms, setExpandedOlderRooms] = useState<Set<string>>(new Set());
  const [expandedSummaryRooms, setExpandedSummaryRooms] = useState<Set<string>>(new Set());
  const [decisionPanelOpenRooms, setDecisionPanelOpenRooms] = useState<Set<string>>(new Set());
  const [expandedStaleSummaryIds, setExpandedStaleSummaryIds] = useState<Set<string>>(new Set());
  const [openMemberCardKey, setOpenMemberCardKey] = useState<string | null>(null);
  const [titleEditDraft, setTitleEditDraft] = useState<{ roomId: string; value: string } | null>(null);
  const [proposalEditDraft, setProposalEditDraft] = useState<{ roomId: string; baseVersion: number; value: string } | null>(null);
  const roomComposingRef = useRef(false);
  const roomScrollContainerRef = useRef<HTMLDivElement | null>(null);
  const roomStickToBottomRef = useRef(true);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dshRelayLockRef = useRef<Set<string>>(new Set());
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const activeRoomKeyForReset = active.kind === 'room' ? active.roomId : '';
  activeStudioRoomRef.current = activeRoomKeyForReset;
  const roomStudio = loadedRoomStudio?.roomId === activeRoomKeyForReset ? loadedRoomStudio.data : null;
  const loadRoomStudio = useCallback(async (rid: string, silent = false) => {
    if (rid !== activeStudioRoomRef.current) return;
    const epoch = ++studioRequestEpochRef.current;
    if (!rid) {
      setLoadedRoomStudio(null);
      return;
    }
    if (!silent) setStudioLoading(true);
    try {
      const data = await fetchRoomStudio(rid);
      if (rid === activeStudioRoomRef.current && epoch === studioRequestEpochRef.current) {
        setLoadedRoomStudio({ roomId: rid, data });
      }
    } catch {
      if (!silent && rid === activeStudioRoomRef.current && epoch === studioRequestEpochRef.current) setLoadedRoomStudio(null);
    } finally {
      if (rid === activeStudioRoomRef.current && epoch === studioRequestEpochRef.current) setStudioLoading(false);
    }
  }, []);

  useEffect(() => {
    setRoomAttachments([]);
    setSandboxRestoreConfirmedRelayId(null);
    setRoomShowPathBar(false);
    setRoomPathDraft('');
    setFocusedStudioTaskId(null);
    setRoomDiagnosticsOpen(false);
    setStudioOpen(false);
    roomStickToBottomRef.current = true;
    if (activeRoomKeyForReset) {
      void loadRoomStudio(activeRoomKeyForReset, false);
    } else {
      setLoadedRoomStudio(null);
      setStudioOpen(false);
    }
  }, [activeRoomKeyForReset, loadRoomStudio]);

  const activeRoomStatusForStudio = activeRoomKeyForReset
    ? rooms.find((r) => r.roomId === activeRoomKeyForReset)?.status
    : undefined;
  useEffect(() => {
    if (!authenticated || !activeRoomKeyForReset) return;
    if (activeRoomStatusForStudio === 'consensus' || activeRoomStatusForStudio === 'executing') {
      void loadRoomStudio(activeRoomKeyForReset, true);
    }
  }, [authenticated, activeRoomKeyForReset, activeRoomStatusForStudio, loadRoomStudio]);

  const activeRoomTurnsForScroll = activeRoomKeyForReset
    ? roomTurns.filter((t) => t.roomId === activeRoomKeyForReset)
    : [];
  const activeRoomTurnCountForScroll = activeRoomTurnsForScroll.length;
  const activeRoomLastTurnIdForScroll = activeRoomTurnsForScroll[activeRoomTurnsForScroll.length - 1]?.turnId ?? '';
  const activeRoomSummarySeqForScroll = activeRoomKeyForReset
    ? rooms.find((r) => r.roomId === activeRoomKeyForReset)?.pinnedSummary?.watermarkShortId ?? ''
    : '';
  const activeRoomStudioVersionForScroll = roomStudio
    ? `${roomStudio.groups.length}:${roomStudio.tasks.length}:${roomStudio.drafts?.length ?? 0}:${roomStudio.tasks.map((t) => t.revision).join(',')}`
    : '';
  const activeRoomDecisionSigForScroll = activeRoomKeyForReset
    ? (() => {
        const ds = rooms.find((r) => r.roomId === activeRoomKeyForReset)?.decisions ?? [];
        return `${ds.length}:${ds.filter((d) => d.status === 'open').length}:${ds.map((d) => `${d.decisionId}:${d.status}`).join(',')}`;
      })()
    : '';

  // 打开群聊默认定位在最底部；用户停留在底部附近时跟随新消息与底部泳道加载，主动上翻历史时绝不抢滚动条
  useEffect(() => {
    if (!authenticated || !activeRoomKeyForReset || highlightedTurnId) return;
    if (!roomStickToBottomRef.current) return;
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      const el = roomScrollContainerRef.current;
      if (el && roomStickToBottomRef.current) {
        el.scrollTop = el.scrollHeight;
      }
      raf2 = requestAnimationFrame(() => {
        const el2 = roomScrollContainerRef.current;
        if (el2 && roomStickToBottomRef.current) {
          el2.scrollTop = el2.scrollHeight;
        }
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
    };
  }, [
    authenticated,
    activeRoomKeyForReset,
    activeRoomTurnCountForScroll,
    activeRoomLastTurnIdForScroll,
    activeRoomSummarySeqForScroll,
    activeRoomStudioVersionForScroll,
    activeRoomDecisionSigForScroll,
    highlightedTurnId,
  ]);

  const updateRoomDraft = useCallback((roomId: string, updater: (prev: RoomDraftEntry) => RoomDraftEntry) => {
    setRoomDrafts((prev) => {
      const cur = prev[roomId] ?? { text: '' };
      const updated = updater(cur);
      const next = { ...prev };
      if (!updated.text && !updated.replyTo) {
        delete next[roomId];
      } else {
        next[roomId] = updated;
      }
      saveRoomDrafts(next);
      return next;
    });
  }, []);

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const rightPaneAsDrawer = viewportWidth < 1180;

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  const pendingApprovals = useMemo(() => approvals.filter((a) => a.status === 'pending'), [approvals]);

  useEffect(() => {
    document.title = pendingApprovals.length > 0 ? `(${pendingApprovals.length}) 待确认 · 指挥中心` : '指挥中心 · 联调工作台';
  }, [pendingApprovals.length]);

  const refreshSnapshot = useCallback(async () => {
    snapshotRefreshAgainRef.current = true;
    if (snapshotRefreshRef.current) return snapshotRefreshRef.current;
    const refresh = (async () => {
      do {
        snapshotRefreshAgainRef.current = false;
        try { applySnapshot(await fetchSnapshot()); }
        catch (err) { pushToast('err', err instanceof Error ? err.message : '同步状态失败'); }
      } while (snapshotRefreshAgainRef.current);
    })();
    snapshotRefreshRef.current = refresh;
    try { await refresh; } finally { snapshotRefreshRef.current = null; }
  }, [applySnapshot, pushToast]);

  const handleDeleteRoom = useCallback(
    async (roomId: string, topic?: string) => {
      try {
        await deleteRoom(roomId);
        if (active.kind === 'room' && active.roomId === roomId) {
          setActive({ kind: 'master_brain' });
        }
        await refreshSnapshot();
        pushToast('ok', `已删除讨论组${topic ? `「${topic.slice(0, 18)}」` : ''}`);
      } catch (err) {
        if (err instanceof DeleteRoomBlockedError && err.canForceDelete) {
          const tip =
            err.inFlightCount > 0
              ? `该讨论组仍有 ${err.inFlightCount} 条正在进行的在途请求`
              : `该讨论组残留 ${err.needsReviewCount} 条历史待核对记录（例如之前重启遗留）`;
          const ok = window.confirm(
            `${tip}，默认保护未删除。\n\n确定要强制删除讨论组${topic ? `「${topic.slice(0, 24)}」` : ''}并一并清理这些遗留记录吗？`
          );
          if (!ok) {
            pushToast('info', '已取消删除，保留原讨论组与记录');
            return;
          }
          try {
            await deleteRoom(roomId, { force: true });
            if (active.kind === 'room' && active.roomId === roomId) {
              setActive({ kind: 'master_brain' });
            }
            await refreshSnapshot();
            pushToast('ok', `已强制删除讨论组${topic ? `「${topic.slice(0, 18)}」` : ''}并清理残留记录`);
          } catch (forceErr) {
            pushToast('err', forceErr instanceof Error ? forceErr.message : '强制删除讨论组失败');
          }
          return;
        }
        pushToast('err', err instanceof Error ? err.message : '删除讨论组失败');
      }
    },
    [active, refreshSnapshot, pushToast]
  );

  const refreshSessions = useCallback(
    async (force = false) => {
      setLoadingSessions(true);
      try {
        const res = await fetchAllSessions({ refresh: force });
        setSessions(res.items);
      } catch (err) {
        if (force) pushToast('err', err instanceof Error ? err.message : '刷新会话列表失败');
      } finally {
        setLoadingSessions(false);
      }
    },
    [pushToast]
  );

  const refreshMasterBrain = useCallback(async () => {
    try {
      if (IS_DSH_EMBEDDED) {
        const res = await fetchDshMasterBrain();
        setBrainSessionId(res.sessionId);
        setBrainModel(res.model || 'deepseek-flash');
        setBrainDshLive(res.dshLiveAvailable);
        setNeedsDshRestart(Boolean(res.needsDshRestart));
        setBrainRunning(res.isRunning);
        if (res.messages.length > 0) {
          setBrainMessages(res.messages);
          return;
        }
      }
      // 独立浏览器或主机未返回实时消息时，直接从磁盘读取主脑 DSH 会话历史
      const d = await fetchMasterBrainHistory(brainSessionId).catch(() => null);
      if (d) {
        setBrainMessages(d.messages);
      }
    } catch {
      // 首次尚未发言时允许为空
    }
  }, [brainSessionId]);

  // 1. 启动检查登录会话
  useEffect(() => {
    void checkSession().then((res) => {
      if (res.authenticated) setAuthenticated(true);
    });
  }, [setAuthenticated]);

  // 2. 登录后：拉快照 + 扫 4 大工具真实会话 + 建实时流
  useEffect(() => {
    if (!authenticated) return;
    let disconnect: (() => void) | null = null;
    let alive = true;

    void (async () => {
      await refreshSnapshot();
      if (!alive) return;
      await Promise.all([refreshSessions(false), refreshMasterBrain()]);
      if (!alive) return;
      disconnect = connectEventStream({
        onStatus: (st, attempt) => setConnectionStatus(st, attempt),
        onBatch: (batch) => {
          applyEventBatch(batch.events);
          // 实时捕获群聊中 AI 的思考/工具/执行进度轨迹
          let hasNewRoomTurn = false;
          for (const e of batch.events) {
            if (e.kind === 'system.notice' && e.roomId && e.body?.liveTrace) {
              const rid = e.roomId;
              const speakerLabel = String(e.body.speakerLabel ?? '');
              const phase = String(e.body.phase ?? 'working');
              const detail = String(e.body.detail ?? e.body.notice ?? '');
              setLiveRoomTrace((prev) => ({
                ...prev,
                [rid]: { speakerLabel, phase, detail, ts: e.ts },
              }));
            } else if (e.kind === 'room.turn' && e.roomId) {
              hasNewRoomTurn = true;
              const rid = e.roomId;
              setLiveRoomTrace((prev) => {
                if (!prev[rid]) return prev;
                const next = { ...prev };
                delete next[rid];
                return next;
              });
            }
          }
          if (hasNewRoomTurn) {
            void refreshSessions(true);
          }
          const hasStudioUpdate = batch.events.some(
            (e) =>
              e.kind === 'system.notice' &&
              Boolean(e.body?.studioTaskUpdated) &&
              (!e.roomId || e.roomId === activeStudioRoomRef.current)
          );
          if (hasStudioUpdate && activeStudioRoomRef.current) {
            void loadRoomStudio(activeStudioRoomRef.current, true);
          }
          const hasDecisionUpdate = batch.events.some(
            (e) => e.kind === 'system.notice' && Boolean(e.body?.roomDecisionUpdated)
          );
          if (hasDecisionUpdate) {
            void refreshSnapshot();
          }
          const needsRefresh = batch.events.some(isTopicSyncEvent);
          if (needsRefresh) {
            if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
            refreshTimerRef.current = setTimeout(() => {
              void refreshSnapshot();
              if (activeStudioRoomRef.current) void loadRoomStudio(activeStudioRoomRef.current, true);
            }, 250);
          }
        },
        onResyncRequired: () => {
          void refreshSnapshot();
          if (activeStudioRoomRef.current) void loadRoomStudio(activeStudioRoomRef.current, true);
        },
      });
    })();

    // 每 10 秒静默刷新一次跨机真实会话列表（0 Token）
    const sessionPoll = setInterval(() => {
      if (document.visibilityState === 'visible') void refreshSessions(false);
    }, 10_000);

    return () => {
      alive = false;
      clearInterval(sessionPoll);
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
      disconnect?.();
    };
  }, [authenticated, refreshSnapshot, refreshSessions, refreshMasterBrain, applyEventBatch, setConnectionStatus]);

  // 3. 当主脑正在回复时，每 1.2 秒轮询实时事件直到本轮结束
  useEffect(() => {
    if (!authenticated || active.kind !== 'master_brain') return;
    void refreshMasterBrain();
    if (!brainRunning) return;
    const t = setInterval(() => void refreshMasterBrain(), 1200);
    return () => clearInterval(t);
  }, [authenticated, active.kind, brainRunning, refreshMasterBrain]);

  // 4. 切换选中外部工具会话时读取完整对话与产物（带请求序号、静默防重入与当前会话校验，彻底消除转圈卡死竞态）
  const loadSelectedSession = useCallback(
    async (nodeId: string, tool: ExternalToolKind, sessionId: string, silent = false) => {
      if (silent && silentDetailInFlightRef.current) return;
      if (silent) silentDetailInFlightRef.current = true;
      const reqSeq = ++detailReqSeqRef.current;
      if (!silent) {
        setLoadingDetail(true);
        setDetailError(null);
      }
      try {
        const d = await fetchSessionDetail(nodeId, tool, sessionId, 80);
        // 若是本机 DSH 会话且内嵌在 DSH 中，优先叠加实时内存消息（零延迟）
        if (tool === 'dsh' && IS_DSH_EMBEDDED) {
          const live = await fetchDshLiveSession(sessionId);
          if (live.messages.length >= d.messages.length) {
            d.messages = live.messages;
          }
        }
        const cur = activeTargetRef.current;
        if (
          cur.kind === 'session' &&
          cur.nodeId === nodeId &&
          cur.tool === tool &&
          cur.sessionId === sessionId &&
          reqSeq === detailReqSeqRef.current
        ) {
          setDetail(d);
          setDetailError(null);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : '读取会话记录失败';
        if (!silent && reqSeq === detailReqSeqRef.current) {
          setDetailError(msg);
          pushToast('err', msg);
        }
      } finally {
        if (silent) silentDetailInFlightRef.current = false;
        // 无论本次是显式加载还是静默刷新，只要仍是最新序号就确保清掉 loadingDetail，绝不锁死转圈！
        if (reqSeq === detailReqSeqRef.current) setLoadingDetail(false);
      }
    },
    [pushToast]
  );

  const activeSessionKey =
    active.kind === 'session' ? `${active.nodeId}:${active.tool}:${active.sessionId}` : '';

  useEffect(() => {
    if (!authenticated || active.kind !== 'session') return;
    setDetail(null);
    setDetailError(null);
    void loadSelectedSession(active.nodeId, active.tool, active.sessionId, false);
  }, [authenticated, activeSessionKey, loadSelectedSession]);

  // 4b. 当前打开原会话时持续低频同步（运行中每 3 秒、空闲每 6 秒），避免原对话停在旧快照像卡住
  const activeSummaryForSync =
    active.kind === 'session'
      ? sessions.find(
          (s) => s.nodeId === active.nodeId && s.tool === active.tool && s.sessionId === active.sessionId
        )
      : undefined;
  const activeSessionIsRunning = Boolean(
    detail?.session.status === 'running' || activeSummaryForSync?.status === 'running'
  );

  useEffect(() => {
    if (!authenticated || active.kind !== 'session') return;
    const nodeId = active.nodeId;
    const tool = active.tool;
    const sessionId = active.sessionId;
    const intervalMs = activeSessionIsRunning ? 3000 : 6000;
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadSelectedSession(nodeId, tool, sessionId, true);
      }
    }, intervalMs);
    return () => clearInterval(t);
  }, [authenticated, activeSessionKey, activeSessionIsRunning, loadSelectedSession]);

  // 4b-2. 当左侧列表扫描到当前打开会话有更新时间戳时，立即触发一次静默补拉
  useEffect(() => {
    if (!authenticated || active.kind !== 'session' || !activeSummaryForSync || !detail) return;
    if (
      detail.session.sessionId === active.sessionId &&
      activeSummaryForSync.updatedAt > detail.session.updatedAt
    ) {
      void loadSelectedSession(active.nodeId, active.tool, active.sessionId, true);
    }
  }, [authenticated, activeSessionKey, activeSummaryForSync?.updatedAt, detail?.session.updatedAt, loadSelectedSession]);

  // 4c. 在 DeepSeek Harness 内置工作台中，当讨论组轮到 DSH 成员发言时自动同源接力并回传群聊
  useEffect(() => {
    if (!authenticated || !IS_DSH_EMBEDDED) return;
    for (const rm of rooms) {
      if (rm.status !== 'active' || !rm.activeSpeakerRunId) continue;
      const speakerIdx = rm.participants.findIndex((p) => p.runId === rm.activeSpeakerRunId);
      const speaker = speakerIdx >= 0 ? rm.participants[speakerIdx] : undefined;
      if (!speaker || speaker.tool !== 'dsh') continue;
      const lockKey = `${rm.roomId}:${rm.revision}:${speaker.runId}`;
      if (dshRelayLockRef.current.has(lockKey)) continue;
      dshRelayLockRef.current.add(lockKey);

      void (async () => {
        try {
          const pin = rm.pinnedSummary;
          if (pin?.status === 'host_timeout_fallback' && pin.triggerReason === 'host_timeout' && pin.stage === rm.stage
            && pin.proposalVersion === rm.proposalVersion && pin.hostTerm === rm.hostTerm && pin.memberVer === rm.memberVer
            && rm.participants.some(p => p.runId === rm.hostRunId && p.tool === 'dsh')
            && await isDshHostSummaryPending(rm.roomId)) return;
          const dialoguePrompt = await fetchRoomDialoguePrompt(rm.roomId, rm.revision, speaker.runId);
          const claim = await claimDshRoomTurn(rm.roomId, rm.revision, speaker.runId);
          if (!claim.claimed && !claim.resumeOnly) return;
          if (!claim.claimKey) throw new Error('领单回执缺少校验编号');
          const maySend = claim.claimed && !claim.resumeOnly;

          const sentProposalVersion = rm.proposalVersion ?? 1;
          const selfBadge = formatMemberBadge(speaker, rm.hostRunId, speakerIdx);
          const roomTurnAnchor = `[ROOM_TURN:${rm.roomId}:r${rm.currentRound}:rev${rm.revision}]`;
          const prompt = `${roomTurnAnchor}\n${dialoguePrompt}`;

          const participantSessionId = speaker.actualSessionId || speaker.sessionId;
          if (claim.resumeOnly && !claim.targetSessionId) return;
          let targetSessionId = claim.targetSessionId || participantSessionId || '';
          let fallbackReason = claim.targetSessionId && claim.targetSessionId !== participantSessionId
            ? '从已登记的承载会话核对本轮回执'
            : undefined;
          const roomDelivery = { roomId: rm.roomId, claimKey: claim.claimKey, singleSubmission: true as const };

          const pollWebDshReply = async (sid: string) => {
            for (let i = 0; i < 120; i++) {
              await new Promise((r) => setTimeout(r, 1200));
              const live = await fetchDshLiveSession(sid);
              const checked = inspectDshRoomTurn(sid, roomTurnAnchor, live);
              if (checked.reply || checked.error) return checked;
            }
            return {};
          };

          let receipt = claim.targetSessionId
            ? inspectDshRoomTurn(targetSessionId, roomTurnAnchor, await fetchDshLiveSession(targetSessionId)) : {};
          let sentThisAttempt = false;
          if (!receipt.reply && !receipt.error && receipt.expectedMinSeq) {
            receipt = await pollWebDshReply(targetSessionId);
          } else if (maySend && !claim.targetSessionId) {
            const sent = await sendDshChat({ ...roomDelivery, sessionId: targetSessionId || undefined, cwd: speaker.cwd, message: prompt })
              .catch(() => null);
            if (!sent) return;
            targetSessionId = sent.sessionId;
            sentThisAttempt = true;
            receipt = await pollWebDshReply(targetSessionId);
          }

          // 若旧 hermes-governed 会话因 MCP 工具列表更新触发 CAPABILITY_SNAPSHOT_MISMATCH，
          // 尊重快照不可篡改原则，合法热交接至带最新工具集的新 DSH 会话继续讨论
          if (dshRoomReceiptAction(receipt, sentThisAttempt, speaker.allowFallback) === 'handoff') {
            const addedTools = receipt.error?.addedTools;
            const addedList =
              Array.isArray(addedTools) && addedTools.length > 0
                ? `（新增工具：${addedTools.join('、')}）`
                : '';
            const handoffNote = `【系统说明】原 DSH 会话（${targetSessionId}）因 MCP 工具已更新${addedList} 触发 hermes-governed 快照保护，已自动热交接至带最新工具集的新会话续接本轮讨论。\n\n`;
            const handoffSent = await sendDshChat({
              ...roomDelivery,
              previousTargetSessionId: targetSessionId,
              cwd: speaker.cwd,
              message: `${roomTurnAnchor}\n${handoffNote}${dialoguePrompt}`,
            }).catch(() => null);
            if (!handoffSent) return;
            targetSessionId = handoffSent.sessionId;
            receipt = await pollWebDshReply(targetSessionId);
            fallbackReason = `原 DSH 会话因 MCP 工具更新${addedList} 触发 CAPABILITY_SNAPSHOT_MISMATCH，已自动热交接至带最新工具集的新会话继续`;
          }

          if (dshRoomReceiptAction(receipt, false, speaker.allowFallback) !== 'post') return;
          const { reply: verifiedReply, seq: matchedSeq, expectedMinSeq, error: caughtTurnError } = receipt;
          const originSid = speaker.sourceSessionId ?? speaker.sessionId;
          const isVerifiedWriteback = Boolean(verifiedReply && (!originSid || targetSessionId === originSid));
          const raw = verifiedReply
            ? verifiedReply.text.trim()
            : `（DSH 本轮运行失败 [${caughtTurnError?.code ?? 'NEEDS_REVIEW'}]：${caughtTurnError?.message ?? '原生会话返回错误'}）\n[SIGNAL: ESCALATE]`;
          const { signal, cleanText } = parseStrictTrailingSignal(raw);
          const replyExtra = verifiedReply as (ExternalChatMessage & {
            selectedModel?: string;
            selectedReasoningEffort?: string;
            model?: string;
            models?: string[];
            mixed?: boolean;
            modelSource?: 'response_receipt' | 'event_stream' | 'unknown';
            reasoningEffort?: string;
            requestUsages?: RoomRequestUsageItem[];
          }) | null;
          const replyModels =
            Array.isArray(replyExtra?.models) && replyExtra.models.length > 0
              ? replyExtra.models
              : replyExtra?.model && replyExtra.model !== 'unknown'
                ? [replyExtra.model]
                : ['unknown'];
          await postRoomTurn(rm.roomId, {
            speakerRunId: speaker.runId,
            speakerLabel: selfBadge,
            nodeId: speaker.nodeId,
            claimKey: claim.claimKey,
            sessionId: targetSessionId,
            artifactRevision: rm.artifactRevision,
            proposalVersion: sentProposalVersion,
            content: cleanText,
            signal,
            meta: {
              tool: 'dsh',
              sessionId: targetSessionId,
              sourceSessionId: originSid,
              resumedOriginal: isVerifiedWriteback,
              ...(fallbackReason ? { fallbackReason } : {}),
              selectedModel: replyExtra?.selectedModel,
              selectedReasoningEffort: replyExtra?.selectedReasoningEffort,
              model: replyModels[0] ?? 'unknown',
              models: replyModels,
              mixed: replyModels.length > 1,
              modelSource: replyExtra?.modelSource ?? 'unknown',
              reasoningEffort: replyExtra?.reasoningEffort,
              requestUsages: replyExtra?.requestUsages,
              proposalVersion: sentProposalVersion,
              dshWriteback: {
                sessionId: targetSessionId,
                expectedMinSeq,
                matchedMessageId: verifiedReply?.id,
                matchedTs: verifiedReply?.ts,
                verified: isVerifiedWriteback,
              },
              ...(matchedSeq
                ? {}
                : {
                    errorCode:
                      caughtTurnError?.code === 'CAPABILITY_SNAPSHOT_MISMATCH'
                        ? ('PERMISSION_DENIED' as const)
                        : ('NEEDS_REVIEW' as const),
                  }),
            },
          });
          await refreshSnapshot();
        } catch (err) {
          pushToast('err', `DSH 群成员接力失败：${err instanceof Error ? err.message : String(err)}`);
        } finally {
          dshRelayLockRef.current.delete(lockKey);
        }
      })();
    }
  }, [authenticated, rooms, refreshSnapshot, pushToast]);

  // 4c-2. 在 DeepSeek Harness 内置工作台中，即时消费群主脑总管请求（稳定单实例轮询，绝不因快照刷新撕毁在途轮询或误杀宿主请求！）
  const dshBrainReqLockRef = useRef<Set<string>>(new Set());
  const drainBrainNowRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!authenticated || !IS_DSH_EMBEDDED) return;
    let disposed = false;
    const drainPendingBrainRequests = async () => {
      if (disposed) return;
      const pending = await fetchPendingBrainRequests().catch(() => []);
      for (const req of pending) {
        if (disposed || !req?.requestId || dshBrainReqLockRef.current.has(req.requestId)) continue;
        dshBrainReqLockRef.current.add(req.requestId);
        void (async () => {
          let ownedByWeb = false;
          try {
            const claim = await claimRoomBrainRequest(req.roomId, req.requestId, 'dsh-web-embedded');
            if (disposed || !claim.ok || (!claim.claimed && !claim.resumeOnly)) return;
            const activeReq = claim.request ?? req;
            const hostOwned = Boolean(activeReq.claimedBy && activeReq.claimedBy.startsWith('dsh-host:'));
            ownedByWeb = claim.claimed || !hostOwned;
            let targetSid = activeReq.targetSessionId || `session-cockpit-brain-${activeReq.roomId}`;
            const anchor = activeReq.anchor || `[ROOM_BRAIN:${activeReq.requestId}]`;

            const pollReply = async (sid: string) => {
              for (let i = 0; i < 180 && !disposed; i++) {
                const live = await fetchDshLiveSession(sid).catch(() => ({ sessionId: sid, messages: [] }));
                const checked = inspectDshRoomTurn(sid, anchor, live);
                if (checked.reply || checked.error) return checked;
                await new Promise((r) => setTimeout(r, 900));
              }
              return {};
            };

            const preLive = await fetchDshLiveSession(targetSid).catch(() => ({ sessionId: targetSid, messages: [] }));
            const preCheck = inspectDshRoomTurn(targetSid, anchor, preLive);
            if (!preCheck.expectedMinSeq) {
              if (!claim.claimed) {
                // 已由后端 dsh-host 认领，等其提交后再核对回执（切勿重复提交或提前标失败）
                if (!hostOwned) return;
              } else {
                const sent = await sendDshChat({
                  isMasterBrain: false,
                  sessionId: targetSid,
                  message: activeReq.prompt,
                });
                if (sent.sessionId) targetSid = sent.sessionId;
              }
            }

            let checked = await pollReply(targetSid);
            if (disposed) return;
            if (checked.error?.code === 'CAPABILITY_SNAPSHOT_MISMATCH' && ownedByWeb) {
              targetSid = `${targetSid}-r${Date.now().toString(36)}`;
              const sent = await sendDshChat({
                isMasterBrain: false,
                sessionId: targetSid,
                message: activeReq.prompt,
              });
              if (sent.sessionId) targetSid = sent.sessionId;
              checked = await pollReply(targetSid);
              if (disposed) return;
            }

            if (checked.reply?.text?.trim()) {
              const replyExtra = checked.reply as ExternalChatMessage & { model?: string; models?: string[] };
              const model =
                (Array.isArray(replyExtra.models) && replyExtra.models[0]) || replyExtra.model || 'deepseek-flash';
              await completeRoomBrainRequest(activeReq.roomId, activeReq.requestId, {
                rawReply: checked.reply.text.trim(),
                model,
                sessionId: targetSid,
              });
              await Promise.all([refreshSnapshot(), loadRoomStudio(activeReq.roomId, true)]);
            } else if (ownedByWeb && !disposed) {
              await failRoomBrainRequest(
                activeReq.roomId,
                activeReq.requestId,
                checked.error?.message || 'DSH Flash 主脑在 160 秒内未返回有效回复',
                'dsh-web-embedded'
              );
              await Promise.all([refreshSnapshot(), loadRoomStudio(activeReq.roomId, true)]);
            }
          } catch (err) {
            if (ownedByWeb && !disposed) {
              await failRoomBrainRequest(
                req.roomId,
                req.requestId,
                err instanceof Error ? err.message : String(err),
                'dsh-web-embedded'
              );
              await refreshSnapshot();
            }
          } finally {
            dshBrainReqLockRef.current.delete(req.requestId);
          }
        })();
      }
    };
    drainBrainNowRef.current = () => void drainPendingBrainRequests();
    void drainPendingBrainRequests();
    const timer = setInterval(() => void drainPendingBrainRequests(), 1800);
    return () => {
      disposed = true;
      drainBrainNowRef.current = null;
      clearInterval(timer);
    };
  }, [authenticated, refreshSnapshot, loadRoomStudio]);

  // 4d. 在讨论组中打开了右屏对照且启用「跟随发言者」时，自动把右屏切到当前正在发言或刚落盘的新承载对话，让用户全程看得见真实交互！
  useEffect(() => {
    if (active.kind !== 'room' || !followRoomSpeaker || !splitTarget) return;
    const rm = rooms.find((r) => r.roomId === active.roomId);
    if (!rm) return;
    const speaker = rm.participants.find((p) => p.runId === rm.activeSpeakerRunId) ?? rm.participants[0];
    if (!speaker || !speaker.tool) return;
    const sid = speaker.actualSessionId || speaker.sessionId;
    if (!sid) return;
    if (splitTarget.nodeId !== speaker.nodeId || splitTarget.tool !== speaker.tool || splitTarget.sessionId !== sid) {
      setSplitTarget({ nodeId: speaker.nodeId, tool: speaker.tool, sessionId: sid });
    }
  }, [active, rooms, followRoomSpeaker, splitTarget]);

  // 4e. 拉取当前讨论组的 WorkBuddy 待办工单与旧房间人工复核状态（支持 3 秒自动同步，免重进房间即可从「待取件」切到「待核对/已入账」）
  const prevWbOpenReqIdRef = useRef<string | null>(null);
  const loadWbTurnRequests = useCallback(
    async (roomId: string) => {
      try {
        const res = await fetchRoomTurnRequests(roomId);
        const nextOpenId =
          res.activeRequest && (res.activeRequest.status === 'pending' || res.activeRequest.status === 'pending_verify')
            ? res.activeRequest.requestId
            : null;
        const prevOpenId = prevWbOpenReqIdRef.current;
        prevWbOpenReqIdRef.current = nextOpenId;
        setWbTurnState({
          roomId,
          activeRequest: res.activeRequest,
          requests: res.requests,
          legacyState: res.legacyState,
        });
        // 若此前挂起的 WB 工单已被后端自动核验入账（状态离开 pending/pending_verify），立即同步房间快照展现新回帖
        if (prevOpenId && prevOpenId !== nextOpenId) {
          void refreshSnapshot();
        }
      } catch {
        // 忽略瞬时网络波动
      }
    },
    [refreshSnapshot]
  );

  const activeRoomIdForWb = active.kind === 'room' ? active.roomId : '';
  const activeRoomHasWb = Boolean(
    activeRoomIdForWb &&
      rooms.find((r) => r.roomId === activeRoomIdForWb)?.participants.some((p) => p.tool === 'workbuddy')
  );
  const activeRoomWaitingWb = Boolean(
    activeRoomIdForWb &&
      (() => {
        const rm = rooms.find((r) => r.roomId === activeRoomIdForWb);
        if (!rm || rm.status !== 'active') return false;
        const sp = rm.participants.find((p) => p.runId === rm.activeSpeakerRunId);
        return sp?.tool === 'workbuddy';
      })()
  );

  useEffect(() => {
    if (!authenticated || !activeRoomIdForWb || !activeRoomHasWb) {
      prevWbOpenReqIdRef.current = null;
      setWbTurnState(null);
      return;
    }
    void loadWbTurnRequests(activeRoomIdForWb);
  }, [authenticated, activeRoomIdForWb, activeRoomHasWb, rooms, roomTurns.length, loadWbTurnRequests]);

  useEffect(() => {
    if (!authenticated || !activeRoomIdForWb || !activeRoomHasWb) return;
    if (!activeRoomWaitingWb && !wbTurnState?.activeRequest) return;
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadWbTurnRequests(activeRoomIdForWb);
      }
    }, 3000);
    return () => clearInterval(t);
  }, [authenticated, activeRoomIdForWb, activeRoomHasWb, activeRoomWaitingWb, wbTurnState?.activeRequest?.requestId, loadWbTurnRequests]);

  // 给主脑的 DeepSeek Harness 原生会话发消息
  const handleSendMasterBrain = async (text: string) => {
    const tempUser: ExternalChatMessage = { id: `tmp_u_${Date.now()}`, role: 'user', text, ts: Date.now() };
    setBrainMessages((prev) => [...prev, tempUser]);
    setBrainRunning(true);
    try {
      const res = await sendDshChat({ isMasterBrain: true, message: text });
      setBrainSessionId(res.sessionId);
      setTimeout(() => void refreshMasterBrain(), 800);
      setTimeout(() => void refreshSessions(true), 2500);
    } catch (err) {
      setBrainRunning(false);
      pushToast('err', err instanceof Error ? err.message : '发送给主脑失败');
    }
  };

  // 给当前选中的外部工具会话续聊（按会话 key 独立锁定，切换去浏览或同时发送其他会话零阻塞）
  const handleSendCurrentSession = async (text: string) => {
    if (active.kind !== 'session') return;
    const targetNodeId = active.nodeId;
    const targetTool = active.tool;
    const targetSessionId = active.sessionId;
    const targetCwd = detail?.session.cwd;
    const targetTitle =
      sessions.find((s) => s.nodeId === targetNodeId && s.tool === targetTool && s.sessionId === targetSessionId)?.title ??
      detail?.session.title ??
      targetSessionId.slice(0, 8);
    const targetKey = makeSessionKey(targetNodeId, targetTool, targetSessionId);
    if (sendingSessions[targetKey]) return;

    const optimisticUser: ExternalChatMessage = {
      id: `tmp_u_${Date.now()}`,
      role: 'user',
      sourceLabel: '控制台发送',
      text,
      ts: Date.now(),
    };
    const isStillActive = () => {
      const cur = activeTargetRef.current;
      return cur.kind === 'session' && cur.nodeId === targetNodeId && cur.tool === targetTool && cur.sessionId === targetSessionId;
    };

    setSendingSessions((prev) => ({ ...prev, [targetKey]: { startedAt: Date.now(), optimisticUser } }));
    try {
      if (targetTool === 'dsh') {
        const dshSendAt = Date.now();
        await sendDshChat({ sessionId: targetSessionId, cwd: targetCwd, message: text });
        // 轮询等待 DSH 回复或即时捕获运行级错误（如 CAPABILITY_SNAPSHOT_MISMATCH）
        let dshTurnErr: { code?: string; message?: string; addedTools?: string[] } | null = null;
        for (let i = 0; i < 45; i++) {
          await new Promise((r) => setTimeout(r, 1200));
          const live = await fetchDshLiveSession(targetSessionId);
          if (live.messages.length > 0 && isStillActive()) {
            setDetail((prev) => (prev ? { ...prev, messages: live.messages } : prev));
          }
          if (
            !live.isRunning &&
            live.lastTurnError &&
            (!live.lastTurnError.ts || live.lastTurnError.ts >= dshSendAt - 5000)
          ) {
            dshTurnErr = live.lastTurnError;
            break;
          }
          if (!live.isRunning && i >= 1) break;
        }
        if (dshTurnErr) {
          const errSummary = `${dshTurnErr.code ?? 'DSH_ERROR'}: ${dshTurnErr.message ?? '运行失败'}`;
          pushToast('err', `DSH 会话运行失败：${errSummary}`);
          void triageDshPermission(errSummary)
            .then((t) => setDshTriageBanner(t))
            .catch(() => {});
        } else if (isStillActive()) {
          await loadSelectedSession(targetNodeId, targetTool, targetSessionId, true);
        } else {
          pushToast('ok', `「${targetTitle}」已回复`);
        }
      } else {
        const res = await sendToSession({
          nodeId: targetNodeId,
          tool: targetTool,
          sessionId: targetSessionId,
          cwd: targetCwd,
          message: text,
        });
        const replyMsg: ExternalChatMessage = {
          id: `tmp_a_${Date.now()}`,
          role: 'assistant',
          text: res.reply,
          thoughts: res.thoughts,
          tools: res.tools,
          ts: Date.now(),
        };
        if (isStillActive()) {
          setDetail((prev) => (prev ? { ...prev, messages: [...prev.messages, optimisticUser, replyMsg] } : prev));
        }
        // 若工具返回了新 sessionId（如桌面端占用/存储隔离触发同模型热交接），诚实提示并平滑切到实际会话
        if (res.sessionId && res.sessionId !== targetSessionId) {
          pushToast(
            'warn',
            res.fallbackReason ||
              `原对话暂不可直连，已用相同模型（${res.model || '原模型'}）切换到新承载会话继续`
          );
          if (isStillActive()) {
            setActive({ kind: 'session', nodeId: targetNodeId, tool: targetTool, sessionId: res.sessionId });
          }
        } else {
          if (isStillActive()) {
            if (res.resumedOriginal) {
              pushToast(
                'ok',
                `已在原对话内直接回复${res.model ? `（${res.model}${res.reasoningEffort ? ` · ${res.reasoningEffort}` : ''}）` : ''}`
              );
            }
            setTimeout(() => void loadSelectedSession(targetNodeId, targetTool, targetSessionId, true), 600);
          } else {
            pushToast('ok', `后台会话「${targetTitle}」已完成回复`);
          }
        }
      }
      void refreshSessions(true);
    } catch (err) {
      pushToast('err', `「${targetTitle}」${err instanceof Error ? err.message : '发送消息失败'}`);
    } finally {
      setSendingSessions((prev) => {
        if (!prev[targetKey]) return prev;
        const next = { ...prev };
        delete next[targetKey];
        return next;
      });
    }
  };

  // 新建一个任意电脑+任意工具的对话
  const handleCreateNewChat = async (opts: { nodeId: string; tool: ExternalToolKind; cwd: string; message: string }) => {
    try {
      if (opts.tool === 'dsh') {
        const res = await sendDshChat({ cwd: opts.cwd || undefined, message: opts.message });
        pushToast('ok', '已在 DeepSeek Harness 新建对话');
        await refreshSessions(true);
        setActive({ kind: 'session', nodeId: opts.nodeId, tool: 'dsh', sessionId: res.sessionId });
        return;
      }
      pushToast('info', `正在启动 ${TOOL_META[opts.tool].label} 对话，请稍候…`);
      const res = await sendToSession({
        nodeId: opts.nodeId,
        tool: opts.tool,
        cwd: opts.cwd || undefined,
        message: opts.message,
      });
      await refreshSessions(true);
      setActive({ kind: 'session', nodeId: opts.nodeId, tool: opts.tool, sessionId: res.sessionId });
      pushToast('ok', `${TOOL_META[opts.tool].label} 已回复`);
    } catch (err) {
      pushToast('err', err instanceof Error ? err.message : '新建对话失败');
    }
  };

  // 转发到主脑或任意其他会话（支持同时附带同机文件路径与跨机小文本文件内容）
  const handleConfirmForward = async (target: {
    kind: 'master_brain' | 'session' | 'new_tool';
    nodeId: string;
    tool: ExternalToolKind;
    sessionId?: string;
    cwd?: string;
    instruction: string;
    attachments: MessageFileAttachment[];
  }) => {
    if (!forwardDraft) return;
    const attList = target.attachments ?? [];
    const attBlock = formatAttachmentsBlock(attList);
    const attHint = attList.length > 0 ? `（含 ${attList.length} 个文件）` : '';
    const combinedParts = [
      target.instruction,
      `【转发自 ${forwardDraft.sourceLabel}】\n${forwardDraft.text.slice(0, 3000)}`,
    ];
    if (attBlock) combinedParts.push(attBlock);
    const combined = combinedParts.join('\n\n');
    try {
      if (target.kind === 'master_brain') {
        setActive({ kind: 'master_brain' });
        await handleSendMasterBrain(combined);
        pushToast('ok', `已转发给主脑处理${attHint}`);
        return;
      }
      if (target.tool === 'dsh') {
        const res = await sendDshChat({ sessionId: target.sessionId, message: combined });
        setActive({ kind: 'session', nodeId: target.nodeId, tool: 'dsh', sessionId: res.sessionId });
        pushToast('ok', `已转发到 DeepSeek Harness 会话${attHint}`);
        return;
      }
      pushToast('info', `正在转发给 ${TOOL_META[target.tool].label}${attHint}，等待对方回复…`);
      const res = await forwardSessionMessage({
        fromNodeId: forwardDraft.fromNodeId,
        fromTool: forwardDraft.fromTool,
        fromSessionId: forwardDraft.fromSessionId,
        toNodeId: target.nodeId,
        toTool: target.tool,
        toSessionId: target.sessionId,
        toCwd: target.cwd,
        explicitText: forwardDraft.text,
        instruction: target.instruction,
        attachments: attList.map((a) => ({
          name: a.name,
          path: a.path,
          content: a.content,
          sizeBytes: a.sizeBytes,
          note: a.note,
        })),
      });
      await refreshSessions(true);
      if (res.sessionId) {
        setActive({ kind: 'session', nodeId: target.nodeId, tool: target.tool, sessionId: res.sessionId });
      }
      pushToast('ok', `已转发${attHint}并收到 ${TOOL_META[target.tool].label} 回复`);
    } catch (err) {
      pushToast('err', err instanceof Error ? err.message : '转发失败');
    }
  };

  // 一键把当前会话送给主脑看
  const sendCurrentToMasterBrain = () => {
    if (active.kind === 'session' && detail) {
      const prompt = `请用 solo_cockpit 读取 ${detail.session.nodeId} 上 ${TOOL_META[detail.session.tool].label} 会话「${detail.session.title}」(sessionId=${detail.session.sessionId}) 的最新对话和产物，帮我总结重点并决定下一步怎么分配或转发。`;
      setActive({ kind: 'master_brain' });
      void handleSendMasterBrain(prompt);
    } else if (active.kind === 'room') {
      const rm = rooms.find((r) => r.roomId === active.roomId);
      if (!rm) return;
      const prompt = `请用 solo_cockpit 查一下双 AI 互聊房间 ${rm.roomId}（议题：${rm.topic}）的完整对话与结论，帮我总结并推进下一步。`;
      setActive({ kind: 'master_brain' });
      void handleSendMasterBrain(prompt);
    }
  };

  // 审批放行/拒绝
  const handleQuickApproval = async (approvalId: string, decision: 'allow_once' | 'deny') => {
    const a = pendingApprovals.find((x) => x.approvalId === approvalId);
    if (!a) return;
    try {
      await submitCommand({
        kind: 'approval.decide',
        targetId: a.approvalId,
        expectedRevision: a.revision,
        payload: { decision, actionDigest: a.actionDigest },
      });
      pushToast('ok', decision === 'deny' ? '已拒绝该操作' : '已允许执行');
      await refreshSnapshot();
    } catch (err) {
      pushToast('err', err instanceof Error ? err.message : '审批失败');
    }
  };

  // 过滤 & 按「项目」文件夹 + 「最近」分组（直接对齐 Codex 桌面端清爽层级）
  const filteredSessions = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sessions.filter((s) => {
      if (s.sessionId === brainSessionId) return false; // 主脑已置顶，不在下方重复
      if (hiddenKeys.has(s.key)) return false;
      if (filterTab !== 'all' && filterTab !== 'room' && s.tool !== filterTab) return false;
      if (filterTab === 'room') return false;
      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q) ||
        (s.projectName ?? '').toLowerCase().includes(q) ||
        (s.model ?? '').toLowerCase().includes(q) ||
        s.cwd.toLowerCase().includes(q) ||
        s.nodeLabel.toLowerCase().includes(q) ||
        (s.preview ?? '').toLowerCase().includes(q)
      );
    });
  }, [sessions, brainSessionId, hiddenKeys, filterTab, search]);

  const filteredRooms = useMemo(() => {
    if (filterTab !== 'all' && filterTab !== 'room') return [];
    const q = search.trim().toLowerCase();
    return rooms.filter((r) => !q || r.topic.toLowerCase().includes(q) || r.question.toLowerCase().includes(q));
  }, [rooms, filterTab, search]);

  const projectGroups = useMemo(() => {
    const map = new Map<string, { projectId: string; projectName: string; position: number; items: ExternalSessionSummary[] }>();
    for (const s of filteredSessions) {
      if (!s.projectName) continue;
      const pid = s.projectId || s.projectName;
      const existing = map.get(pid);
      if (existing) {
        existing.items.push(s);
        if ((s.projectPosition ?? 99) < existing.position) existing.position = s.projectPosition ?? 99;
      } else {
        map.set(pid, {
          projectId: pid,
          projectName: s.projectName,
          position: s.projectPosition ?? 99,
          items: [s],
        });
      }
    }
    return [...map.values()].sort((a, b) => a.position - b.position || a.projectName.localeCompare(b.projectName, 'zh-CN'));
  }, [filteredSessions]);

  const multiNodeOnline = useMemo(() => new Set(filteredSessions.map((s) => s.nodeId)).size > 1, [filteredSessions]);

  const toggleProjectCollapse = (projectId: string) => {
    setCollapsedProjects((prev) => {
      const next = new Set(prev);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  };

  const toggleProjectExpandItems = (projectId: string) => {
    setExpandedProjects((prev) => {
      const next = new Set(prev);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  };

  if (!authenticated) {
    return <PairingGate onPaired={() => setAuthenticated(true)} />;
  }

  const activeRoom = active.kind === 'room' ? rooms.find((r) => r.roomId === active.roomId) : undefined;
  const activeRoomTurns = activeRoom
    ? roomTurns
        .filter((t) => t.roomId === activeRoom.roomId)
        .sort((a, b) => (a.turnSeq ?? 0) - (b.turnSeq ?? 0) || a.ts - b.ts)
    : [];

  const renderSessionRow = (s: ExternalSessionSummary, opts?: { indent?: boolean; keyPrefix?: string }) => {
    const meta = TOOL_META[s.tool];
    const isSelected =
      active.kind === 'session' &&
      active.nodeId === s.nodeId &&
      active.tool === s.tool &&
      active.sessionId === s.sessionId;
    const settingTip = [
      meta.label,
      s.model ? `${s.model}${s.reasoningEffort ? ` ${s.reasoningEffort}` : ''}` : '',
      s.accessMode ?? '',
      s.cwd ? s.cwd : '',
    ]
      .filter(Boolean)
      .join(' · ');

    return (
      <div
        key={`${opts?.keyPrefix ?? 'r'}:${s.key}`}
        onClick={() => setActive({ kind: 'session', nodeId: s.nodeId, tool: s.tool, sessionId: s.sessionId })}
        className={`group w-full flex items-center justify-between gap-2 rounded-lg transition cursor-pointer ${
          opts?.indent ? 'pl-7 pr-2 py-1.5' : 'px-2.5 py-1.5'
        }`}
        style={{
          background: isSelected ? 'var(--active-item)' : 'transparent',
          color: 'var(--text)',
        }}
        title={settingTip}
      >
        <div className="flex items-center gap-1.5 min-w-0 flex-1">
          <ToolBadge tool={s.tool} size="xs" title={meta.label} />
          <span className={`text-[13px] truncate ${isSelected ? 'font-medium' : 'font-normal'}`}>{s.title}</span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {multiNodeOnline && (
            <span className="text-[10px] px-1 rounded opacity-70 group-hover:hidden" style={{ background: 'var(--panel-2)', color: 'var(--muted)' }}>
              {s.nodeLabel}
            </span>
          )}
          {(s.status === 'running' || Boolean(sendingSessions[makeSessionKey(s.nodeId, s.tool, s.sessionId)])) && (
            <Loader2
              className="w-3.5 h-3.5 animate-spin shrink-0 group-hover:hidden"
              style={{ color: sendingSessions[makeSessionKey(s.nodeId, s.tool, s.sessionId)] ? 'var(--accent)' : 'var(--muted)' }}
              aria-label="运行中"
            />
          )}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setArtifactOpen(false);
              setSplitTarget({ nodeId: s.nodeId, tool: s.tool, sessionId: s.sessionId });
            }}
            className="hidden group-hover:inline-flex p-0.5 rounded hover:opacity-100 opacity-75 cursor-pointer"
            style={{ color: 'var(--accent)' }}
            title="在右屏并排打开对照看"
          >
            <Columns2 className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              hideSessionKey(s.key);
            }}
            className="hidden group-hover:inline-flex p-0.5 rounded hover:opacity-100 opacity-75 cursor-pointer"
            style={{ color: 'var(--muted)' }}
            title="从左侧列表隐藏这条旧会话（不删原记录）"
          >
            <EyeOff className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className="h-screen w-screen max-w-full flex overflow-hidden relative" style={{ background: 'var(--bg)', color: 'var(--text)' }}>
      {/* ==================== 最左栏：置顶主脑 + 「项目」文件夹 + 「最近」列表（Codex 极简风） ==================== */}
      <aside
        className={`${viewportWidth < 960 ? 'w-[220px]' : 'w-[264px]'} shrink-0 border-r flex flex-col min-h-0 select-none`}
        style={{ background: 'var(--sidebar)', borderColor: 'var(--border)' }}
      >
        {/* 顶栏 */}
        <div className="h-12 px-3.5 flex items-center justify-between gap-1 shrink-0">
          <div className="font-semibold text-[14px] tracking-tight flex items-center gap-2 truncate">
            <span>指挥中心</span>
            <span
              className="w-2 h-2 rounded-full shrink-0"
              style={{ background: nodes.some((n) => n.status === 'online') ? 'var(--run)' : 'var(--dim)' }}
              title={`${nodes.filter((n) => n.status === 'online').length} 台电脑在线`}
            />
          </div>
          <div className="flex items-center gap-0.5 shrink-0">
            <button
              onClick={() => void Promise.all([refreshSessions(true), refreshSnapshot()])}
              className="p-1.5 rounded-md hover:opacity-80 cursor-pointer"
              style={{ color: 'var(--muted)' }}
              title="立即重新扫描所有电脑上的最新会话"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingSessions ? 'animate-spin' : ''}`} />
            </button>
            <button
              onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
              className="p-1.5 rounded-md hover:opacity-80 cursor-pointer"
              style={{ color: 'var(--muted)' }}
              title="切换浅色 / 深色主题"
            >
              {theme === 'dark' ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
            </button>
            <button
              onClick={() => setSettingsOpen(true)}
              className="p-1.5 rounded-md hover:opacity-80 cursor-pointer"
              style={{ color: 'var(--muted)' }}
              title="设置（接第二台电脑 / 常用目录 / 备用 API）"
            >
              <Settings className="w-3.5 h-3.5" />
            </button>
            {IS_DSH_EMBEDDED && (
              <button
                onClick={() => {
                  void openStandaloneWindow()
                    .then(() => pushToast('ok', '已在独立全屏窗口打开'))
                    .catch((e) => pushToast('err', e instanceof Error ? e.message : '打开失败'));
                }}
                className="p-1.5 rounded-md hover:opacity-80 cursor-pointer"
                style={{ color: 'var(--accent)' }}
                title="弹出独立全屏窗口"
              >
                <ExternalLink className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* 快捷动作（新聊天 + 拉群） */}
        <div className="px-2.5 pb-1.5 space-y-1 shrink-0">
          <div className="flex items-center gap-1.5">
            <button
              onClick={() => setNewChatOpen(true)}
              className="flex-1 px-2.5 py-1.5 rounded-lg text-[13px] inline-flex items-center gap-2 cursor-pointer transition hover:opacity-85"
              style={{ background: 'transparent', color: 'var(--text)' }}
            >
              <SquarePen className="w-4 h-4 opacity-75" />
              <span>新聊天</span>
            </button>
            <button
              onClick={() => {
                setGroupDraft(null);
                setDualChatOpen(true);
              }}
              className="px-2.5 py-1.5 rounded-lg text-[12px] inline-flex items-center gap-1.5 cursor-pointer transition hover:opacity-85"
              style={{ background: 'var(--panel-2)', color: 'var(--text)' }}
              title="拉 2~5 位 AI（支持把左侧已有会话直接拉进群）建讨论组"
            >
              <Users className="w-3.5 h-3.5" style={{ color: '#8b5cf6' }} />
              <span>拉群</span>
            </button>
          </div>

          {/* 置顶独立主脑会话 */}
          <button
            onClick={() => setActive({ kind: 'master_brain' })}
            className="w-full text-left px-2.5 py-2 rounded-xl border transition cursor-pointer"
            style={{
              background: active.kind === 'master_brain' ? 'var(--active-item)' : 'var(--panel)',
              borderColor: active.kind === 'master_brain' ? 'var(--border)' : 'var(--border)',
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-medium text-[13px] min-w-0">
                <Brain className="w-4 h-4 shrink-0" style={{ color: '#8b5cf6' }} />
                <span className="truncate" title={`主脑 · 配置模型 ${brainModel}`}>主脑 · 配置 {brainModel}</span>
              </div>
              {brainRunning ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" style={{ color: '#8b5cf6' }} />
              ) : (
                <span className="text-[10px] px-1.5 py-0.5 rounded-full shrink-0" style={{ background: 'var(--panel-2)', color: 'var(--muted)' }}>
                  置顶
                </span>
              )}
            </div>
          </button>
        </div>

        {/* 轻量搜索 + 工具筛选 */}
        <div className="px-2.5 pb-2 space-y-1.5 shrink-0">
          <div
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border"
            style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
          >
            <Search className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--dim)' }} />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索项目、会话或模型…"
              className="flex-1 bg-transparent text-[12px] outline-none min-w-0"
              style={{ color: 'var(--text)' }}
            />
          </div>
          <div className="flex items-center gap-1 flex-wrap px-0.5">
            {(
              [
                ['all', '全部'],
                ['codex', 'Codex'],
                ['antigravity', 'Anti'],
                ['workbuddy', 'WB'],
                ['grok', 'Grok'],
                ['dsh', 'DSH'],
                ['claude', 'Claude'],
                ['opencode', 'OpenCode'],
                ['room', '讨论组'],
              ] as Array<[FilterTab, string]>
            ).map(([id, label]) => (
              <button
                key={id}
                onClick={() => setFilterTab(id)}
                className="px-2 py-0.5 rounded-full text-[11px] cursor-pointer transition"
                style={{
                  background: filterTab === id ? 'var(--text)' : 'transparent',
                  color: filterTab === id ? 'var(--bg)' : 'var(--muted)',
                }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {/* ==================== 滚动主列表：项目文件夹 + 最近 ==================== */}
        <div className="flex-1 overflow-y-auto px-2 pb-3 space-y-4">
          {/* AI 讨论组（支持多成员与悬停一键删除） */}
          {filteredRooms.length > 0 && (
            <div className="space-y-0.5">
              <div className="px-2.5 py-1 text-[11.5px] font-medium flex items-center justify-between" style={{ color: 'var(--muted)' }}>
                <span>群与话题</span>
                <span className="text-[10.5px] opacity-75">{filteredRooms.length}</span>
              </div>
              {groupTopicRooms(filteredRooms).map((team) => <div key={team.id} data-testid="topic-team" className="space-y-0.5">
                <div className="px-2.5 pt-2 pb-1 text-[11px] font-medium truncate" style={{ color: 'var(--muted)' }}>{team.label} · {team.rooms.length} 个话题</div>
                {team.rooms.map((r) => {
                const isSelected = active.kind === 'room' && active.roomId === r.roomId;
                return (
                  <div
                    key={r.roomId}
                    onClick={() => setActive({ kind: 'room', roomId: r.roomId })}
                    className="group w-full text-left px-2.5 py-1.5 rounded-lg transition cursor-pointer flex items-center justify-between gap-2"
                    style={{
                      background: isSelected ? 'var(--active-item)' : 'transparent',
                      color: 'var(--text)',
                    }}
                    title={`${r.topic}（${r.participants.map((p) => p.roleLabel).join(' · ')}）`}
                  >
                    <div className="flex items-center gap-2 min-w-0 flex-1">
                      <Users className="w-3.5 h-3.5 shrink-0" style={{ color: '#8b5cf6' }} />
                      <span className={`text-[13px] truncate ${isSelected ? 'font-medium' : ''}`}>{r.topic}</span>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {(() => {
                        const openCnt = (r.decisions ?? []).filter((d) => d.status === 'open').length;
                        if (openCnt <= 0) return null;
                        return (
                          <span
                            data-testid={`room-sidebar-decisions-${r.roomId}`}
                            className="text-[10px] px-1.5 py-0.5 rounded-full font-semibold group-hover:hidden"
                            style={{ background: 'rgba(240,160,32,0.2)', color: 'var(--appr)' }}
                            title={`有 ${openCnt} 项待你取舍 / 拍板`}
                          >
                            取舍 {openCnt}
                          </span>
                        );
                      })()}
                      {r.status === 'active' ? (() => {
                        const sp = r.participants.find((p) => p.runId === r.activeSpeakerRunId);
                        if (sp?.tool === 'workbuddy') {
                          const st = wbTurnState && wbTurnState.roomId === r.roomId ? wbTurnState : null;
                          const ui = st
                            ? describeWbTurnUiState(
                                st.activeRequest,
                                st.legacyState?.status === 'needs_review',
                                st.legacyState?.reason
                              )
                            : null;
                          const label = ui?.sidebarBadge ?? '待WB取件';
                          const isOk = ui?.tone === 'ok';
                          const isAccent = ui?.tone === 'accent';
                          return (
                            <span
                              data-testid={`room-sidebar-wb-wait-${r.roomId}`}
                              className="text-[10px] px-1.5 py-0.5 rounded-full font-medium group-hover:hidden"
                              style={{
                                background: isOk
                                  ? 'rgba(45,164,78,0.16)'
                                  : isAccent
                                    ? 'rgba(139,92,246,0.16)'
                                    : 'rgba(240,160,32,0.16)',
                                color: isOk ? '#2da44e' : isAccent ? '#8b5cf6' : 'var(--appr)',
                              }}
                              title={ui?.bannerDesc ?? '轮到 WorkBuddy 桌面原会话手动取件（不会自动唤醒）'}
                            >
                              {label}
                            </span>
                          );
                        }
                        if (sp?.tool === 'chatgpt') {
                          return (
                            <span
                              data-testid={`room-sidebar-chatgpt-wait-${r.roomId}`}
                              className="text-[10px] px-1.5 py-0.5 rounded-full font-medium group-hover:hidden"
                              style={{ background: 'rgba(16,163,127,0.16)', color: '#10a37f' }}
                              title="轮到 ChatGPT 聊天模式（GPT-6.2 · Extra High）通过远程 MCP 或手动回填发言"
                            >
                              待ChatGPT
                            </span>
                          );
                        }
                        return <Loader2 className="w-3.5 h-3.5 animate-spin group-hover:hidden" style={{ color: '#8b5cf6' }} />;
                      })() : (
                        <span
                          className="text-[10.5px] group-hover:hidden"
                          style={{
                            color:
                              r.status === 'consensus'
                                ? 'var(--run)'
                                : r.status === 'executing'
                                  ? 'var(--accent)'
                                  : 'var(--muted)',
                          }}
                        >
                          {r.status === 'consensus'
                            ? '已共识'
                            : r.status === 'executing'
                              ? '执行中'
                              : r.status === 'paused'
                                ? '已暂停'
                                : formatRelTime(r.updatedAt)}
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDeleteRoom(r.roomId, r.topic);
                        }}
                        className="hidden group-hover:inline-flex p-0.5 rounded hover:opacity-100 opacity-75 cursor-pointer"
                        style={{ color: 'var(--fail)' }}
                        title="永久删除这个讨论组"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}</div>)}
            </div>
          )}

          {/* 第一块：项目（按真实项目文件夹分组，支持折叠与「展开显示」） */}
          {projectGroups.length > 0 && (
            <div className="space-y-1.5">
              <div className="px-2.5 pt-1 text-[11.5px] font-medium" style={{ color: 'var(--muted)' }}>
                项目
              </div>
              {projectGroups.map((pg) => {
                const isCollapsed = collapsedProjects.has(pg.projectId);
                const isExpandedAll = expandedProjects.has(pg.projectId);
                const visibleItems = isExpandedAll ? pg.items : pg.items.slice(0, 5);
                const hiddenCount = pg.items.length - visibleItems.length;
                return (
                  <div key={pg.projectId} className="space-y-0.5">
                    <button
                      type="button"
                      onClick={() => toggleProjectCollapse(pg.projectId)}
                      className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[13px] font-medium cursor-pointer transition hover:opacity-85"
                      style={{ color: 'var(--text)' }}
                    >
                      {isCollapsed ? (
                        <Folder className="w-4 h-4 shrink-0 opacity-70" />
                      ) : (
                        <FolderOpen className="w-4 h-4 shrink-0 opacity-75" />
                      )}
                      <span className="truncate flex-1 text-left">{pg.projectName}</span>
                      <span className="text-[11px] opacity-55">
                        {isCollapsed ? <ChevronRight className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                      </span>
                    </button>

                    {!isCollapsed && (
                      <div className="space-y-0.5">
                        {visibleItems.map((s) => renderSessionRow(s, { indent: true, keyPrefix: `p:${pg.projectId}` }))}
                        {hiddenCount > 0 && (
                          <button
                            type="button"
                            onClick={() => toggleProjectExpandItems(pg.projectId)}
                            className="w-full text-left pl-7 pr-2 py-1 text-[12px] cursor-pointer hover:underline"
                            style={{ color: 'var(--muted)' }}
                          >
                            展开显示（还有 {hiddenCount} 条）
                          </button>
                        )}
                        {isExpandedAll && pg.items.length > 5 && (
                          <button
                            type="button"
                            onClick={() => toggleProjectExpandItems(pg.projectId)}
                            className="w-full text-left pl-7 pr-2 py-1 text-[12px] cursor-pointer hover:underline"
                            style={{ color: 'var(--muted)' }}
                          >
                            收起
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* 第二块：最近（全部最新活跃会话按时间排序） */}
          <div className="space-y-0.5">
            <div className="px-2.5 pt-1 text-[11.5px] font-medium flex items-center justify-between" style={{ color: 'var(--muted)' }}>
              <span>最近</span>
              <span className="text-[10.5px] opacity-75">{filteredSessions.length}</span>
            </div>
            {filteredSessions.length === 0 ? (
              <div className="px-3 py-6 text-center text-xs" style={{ color: 'var(--muted)' }}>
                {loadingSessions ? '正在扫描各电脑上的 AI 会话…' : '暂无匹配的会话'}
              </div>
            ) : (
              <>
                {(showAllRecent ? filteredSessions : filteredSessions.slice(0, 12)).map((s) =>
                  renderSessionRow(s, { indent: false, keyPrefix: 'recent' })
                )}
                {!showAllRecent && filteredSessions.length > 12 && (
                  <button
                    type="button"
                    onClick={() => setShowAllRecent(true)}
                    className="w-full text-left px-2.5 py-1.5 text-[12px] cursor-pointer hover:underline"
                    style={{ color: 'var(--muted)' }}
                  >
                    展开显示全部（还有 {filteredSessions.length - 12} 条）
                  </button>
                )}
                {showAllRecent && filteredSessions.length > 12 && (
                  <button
                    type="button"
                    onClick={() => setShowAllRecent(false)}
                    className="w-full text-left px-2.5 py-1.5 text-[12px] cursor-pointer hover:underline"
                    style={{ color: 'var(--muted)' }}
                  >
                    收起列表
                  </button>
                )}
              </>
            )}
          </div>
        </div>

        {/* 底部极简图例 / 恢复隐藏 */}
        <div
          className="px-3 py-2 border-t flex items-center justify-between text-[11px] shrink-0"
          style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}
        >
          {hiddenKeys.size > 0 ? (
            <>
              <span>已隐藏 {hiddenKeys.size} 条旧会话</span>
              <button onClick={restoreHiddenSessions} className="hover:underline cursor-pointer" style={{ color: 'var(--accent)' }}>
                恢复显示
              </button>
            </>
          ) : (
            <div className="flex items-center gap-1.5 flex-wrap">
              {(['codex', 'chatgpt', 'antigravity', 'workbuddy', 'grok', 'dsh', 'claude', 'opencode'] as ExternalToolKind[]).map((tk) => (
                <ToolBadge key={tk} tool={tk} size="xs" />
              ))}
            </div>
          )}
        </div>
      </aside>

      {/* ==================== 中间栏：清晰对话交互主画布 ==================== */}
      <main className="flex-1 flex flex-col min-w-0 min-h-0">
        {/* 若有待确认的高危操作，顶部弹一条大白话确认条 */}
        {pendingApprovals.length > 0 && (
          <div
            className="px-4 py-2 border-b flex items-center justify-between gap-3 text-xs shrink-0"
            style={{ background: 'rgba(240,160,32,0.14)', borderColor: 'var(--appr)' }}
          >
            <div className="flex items-center gap-2 min-w-0">
              <ShieldAlert className="w-4 h-4 shrink-0" style={{ color: 'var(--appr)' }} />
              <span className="truncate font-medium">
                有 {pendingApprovals.length} 条操作等你确认：{pendingApprovals[0]!.actionSummary}
              </span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                onClick={() => void handleQuickApproval(pendingApprovals[0]!.approvalId, 'allow_once')}
                className="px-2.5 py-1 rounded text-xs font-medium cursor-pointer"
                style={{ background: '#238636', color: '#fff' }}
              >
                允许
              </button>
              <button
                onClick={() => void handleQuickApproval(pendingApprovals[0]!.approvalId, 'deny')}
                className="px-2.5 py-1 rounded border text-xs cursor-pointer"
                style={{ background: 'var(--panel)', borderColor: 'var(--fail)', color: 'var(--fail)' }}
              >
                拒绝
              </button>
            </div>
          </div>
        )}

        {/* 场景 A：置顶主脑会话 */}
        {active.kind === 'master_brain' && (
          <>
            <header
              className="h-12 px-4 border-b flex items-center justify-between gap-2 shrink-0"
              style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
            >
              <div className="flex items-center gap-2 min-w-0">
                <Brain className="w-4 h-4 shrink-0" style={{ color: '#a371f7' }} />
                <span className="font-semibold text-sm truncate">主脑总指挥</span>
                <span
                  className="px-2 py-0.5 rounded-full text-[11px] shrink-0"
                  style={{ background: 'rgba(163,113,247,0.16)', color: '#a371f7' }}
                >
                  配置模型 {brainModel}
                </span>
                <span className="text-[11px] truncate" style={{ color: 'var(--muted)' }}>
                  {brainDshLive ? '（直连你的 DeepSeek 账号，免填 API Key）' : '（在 DSH 左侧「联调工作台」打开即可直接对话）'}
                </span>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  onClick={toggleSplitView}
                  className="px-2.5 py-1 rounded-lg border text-xs inline-flex items-center gap-1 cursor-pointer"
                  style={{
                    background: splitTarget ? 'rgba(88,166,255,0.16)' : 'var(--panel-2)',
                    borderColor: splitTarget ? 'var(--accent)' : 'var(--border)',
                    color: splitTarget ? 'var(--accent)' : 'var(--text)',
                  }}
                  title="并排打开另一个 AI 会话，方便一边指挥主脑一边看工兵进度"
                >
                  <Columns2 className="w-3.5 h-3.5" />
                  {splitTarget ? '关闭并排' : '并排看'}
                </button>
                <button
                  onClick={() => void refreshMasterBrain()}
                  className="px-2.5 py-1 rounded-lg border text-xs inline-flex items-center gap-1 cursor-pointer"
                  style={{ background: 'var(--panel-2)', borderColor: 'var(--border)' }}
                >
                  <RefreshCw className="w-3 h-3" />
                  同步
                </button>
              </div>
            </header>

            {needsDshRestart && (
              <div
                className="px-4 py-2.5 border-b text-xs leading-5 shrink-0"
                style={{ background: 'rgba(240,160,32,0.14)', borderColor: 'var(--appr)', color: 'var(--text)' }}
              >
                ⚠️ 检测到 DeepSeek Harness 尚未加载刚更新的主脑后端插件：请<strong>完全退出（含右下角托盘图标）并重新打开 DeepSeek Harness</strong>，即可免 API Key 直接唤醒主脑对话。
              </div>
            )}

            <ChatView
              messages={brainMessages}
              sending={brainRunning}
              sendingHint="主脑正在处理…"
              disabled={!brainDshLive}
              sessionMeta={{
                model: `配置 ${brainModel}`,
                accessMode: '主脑统筹 · MCP',
                status: brainRunning ? 'running' : 'idle',
              }}
              placeholder={
                brainDshLive
                  ? '直接对主脑下令，例如：“看看 Codex 和 Antigravity 示例项目会话进展如何，拉个群一起对齐”'
                  : '请从 DeepSeek Harness 左侧栏「联调工作台」进入，即可免 Key 直接唤醒主脑'
              }
              quickPrompts={
                brainDshLive
                  ? [
                      '查一下现在所有电脑上有哪些 AI 会话，帮我简明汇总进度',
                      '查一下最近一次双 AI 互聊的完整结论，总结给我',
                    ]
                  : undefined
              }
              emptyTitle="🧠 你好，我是指挥中心主脑"
              emptyDesc="我是一个独立置顶会话，沿用你本机 DeepSeek Harness 的账号与用量，实际费用以原软件为准。你可以让我查看左边任意 AI 工具的对话与产物、给它们下发消息、或者把 A 会话的结论转发给 B 会话。"
              onSend={handleSendMasterBrain}
              onForwardMessage={(m) =>
                setForwardDraft({
                  sourceLabel: '主脑',
                  fromNodeId: 'local-win11',
                  fromTool: 'dsh',
                  fromSessionId: brainSessionId,
                  text: m.text,
                })
              }
            />
          </>
        )}

        {/* 场景 B：任意电脑、任意工具的真实会话 */}
        {active.kind === 'session' && (() => {
          const activeSum =
            detail?.session ??
            sessions.find((s) => s.nodeId === active.nodeId && s.tool === active.tool && s.sessionId === active.sessionId);
          return (
          <>
            <header
              className="h-12 px-5 border-b flex items-center justify-between gap-3 shrink-0"
              style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
            >
              <div className="flex items-center gap-2 min-w-0">
                <Folder className="w-4 h-4 shrink-0 opacity-65" />
                {activeSum?.projectName && (
                  <>
                    <span className="text-[13px] shrink-0" style={{ color: 'var(--muted)' }}>
                      {activeSum.projectName}
                    </span>
                    <span className="text-[12px] opacity-40 shrink-0">/</span>
                  </>
                )}
                <span className="font-semibold text-[14px] truncate" title={activeSum?.cwd || undefined}>
                  {activeSum?.title ?? active.sessionId}
                </span>
                <ToolBadge tool={active.tool} size="sm" />
                {active.tool === 'dsh' && (
                  <button
                    type="button"
                    data-testid="dsh-switch-model-btn"
                    onClick={() => {
                      setDshTargetModel(activeSum?.model || 'deepseek-reasoner');
                      setDshSwitchOpen((v) => !v);
                    }}
                    className="px-2 py-0.5 rounded-lg border text-[11px] inline-flex items-center gap-1 cursor-pointer hover:opacity-85 shrink-0"
                    style={{
                      background: dshSwitchOpen ? 'var(--active-item)' : 'var(--panel-2)',
                      borderColor: dshSwitchOpen ? 'var(--accent)' : 'var(--border)',
                      color: dshSwitchOpen ? 'var(--accent)' : 'var(--text)',
                    }}
                    title="同会话切模（session.selectModel · 下次请求生效，保留原权限与沙箱）"
                  >
                    <span>切模</span>
                  </button>
                )}
                {activeSum?.status === 'running' && (
                  <span
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10.5px] shrink-0"
                    style={{ background: 'var(--panel-2)', color: 'var(--run)' }}
                  >
                    <Loader2 className="w-3 h-3 animate-spin" />
                    运行中
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  onClick={() => void loadSelectedSession(active.nodeId, active.tool, active.sessionId, false)}
                  className="p-1.5 rounded-lg hover:opacity-80 cursor-pointer"
                  style={{ color: 'var(--muted)' }}
                  title="立即拉取最新消息"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loadingDetail ? 'animate-spin' : ''}`} />
                </button>
                <button
                  onClick={sendCurrentToMasterBrain}
                  className="px-2.5 py-1 rounded-lg border text-xs inline-flex items-center gap-1 cursor-pointer transition hover:opacity-85"
                  style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--text)' }}
                  title="把当前会话交给主脑读取分析并决定下一步"
                >
                  <Brain className="w-3.5 h-3.5" style={{ color: '#8b5cf6' }} />
                  给主脑看
                </button>
                <button
                  onClick={() => {
                    const msgs = detail?.messages ?? [];
                    const lastA =
                      [...msgs].reverse().find((m) => m.role === 'assistant' && m.kind !== 'activity' && m.kind !== 'compaction') ??
                      msgs[msgs.length - 1];
                    setForwardDraft({
                      sourceLabel: `${TOOL_META[active.tool].short} · ${activeSum?.title ?? active.sessionId}`,
                      fromNodeId: active.nodeId,
                      fromTool: active.tool,
                      fromSessionId: active.sessionId,
                      text: lastA?.text ?? '（无正文）',
                      availableArtifacts: detail?.artifacts ?? [],
                    });
                  }}
                  className="px-2.5 py-1 rounded-lg border text-xs inline-flex items-center gap-1 cursor-pointer transition hover:opacity-85"
                  style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--text)' }}
                  title="把本会话最新结论转发到其他 AI 会话或主脑"
                >
                  <Forward className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
                  转发
                </button>
                <button
                  onClick={toggleSplitView}
                  className="px-2.5 py-1 rounded-lg border text-xs inline-flex items-center gap-1 cursor-pointer transition hover:opacity-85"
                  style={{
                    background: splitTarget ? 'var(--active-item)' : 'var(--panel-2)',
                    borderColor: splitTarget ? 'var(--accent)' : 'var(--border)',
                    color: splitTarget ? 'var(--accent)' : 'var(--text)',
                  }}
                  title="并排同时看两个 AI 会话"
                >
                  <Columns2 className="w-3.5 h-3.5" />
                  {splitTarget ? '关闭并排' : '并排'}
                </button>
                <button
                  onClick={() => {
                    if (!artifactOpen) setSplitTarget(null);
                    setArtifactOpen((o) => !o);
                  }}
                  className="px-2.5 py-1 rounded-lg border text-xs inline-flex items-center gap-1 cursor-pointer transition hover:opacity-85"
                  style={{
                    background: artifactOpen && !splitTarget ? 'var(--active-item)' : 'var(--panel-2)',
                    borderColor: artifactOpen && !splitTarget ? 'var(--accent)' : 'var(--border)',
                    color: artifactOpen && !splitTarget ? 'var(--accent)' : 'var(--text)',
                  }}
                  title="展开或收起右侧产物与代码改动预览栏"
                >
                  <FolderOpen className="w-3.5 h-3.5" />
                  产物 ({detail?.artifacts.length ?? 0})
                </button>
              </div>
            </header>

            {active.tool === 'dsh' && dshSwitchOpen && (
              <div
                data-testid="dsh-switch-model-bar"
                className="px-5 py-2 border-b flex items-center justify-between gap-2 flex-wrap text-[12px] shrink-0"
                style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
              >
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-medium" style={{ color: 'var(--text)' }}>
                    DSH 同会话切模
                  </span>
                  <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
                    （下次请求生效 · 保留原权限与沙箱）
                  </span>
                  <input
                    type="text"
                    list="dsh-model-presets"
                    value={dshTargetModel}
                    onChange={(e) => setDshTargetModel(e.target.value)}
                    placeholder="目标模型名（如 deepseek-reasoner）"
                    className="px-2 py-0.5 rounded border text-[12px] w-48"
                    style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
                  />
                  <datalist id="dsh-model-presets">
                    <option value="deepseek-flash" />
                    <option value="deepseek-chat" />
                    <option value="deepseek-reasoner" />
                  </datalist>
                  <button
                    type="button"
                    disabled={dshSwitching || !dshTargetModel.trim()}
                    onClick={() => {
                      setDshSwitching(true);
                      void selectDshSessionModel({
                        sessionId: active.sessionId,
                        model: dshTargetModel.trim(),
                      })
                        .then((r) => {
                          setDshSwitchOpen(false);
                          pushToast(
                            'ok',
                            `已切换至 ${r.selectedModel}（下次请求生效 · 已保留原权限 · ${r.method}）`
                          );
                          void loadSelectedSession(active.nodeId, active.tool, active.sessionId, true);
                        })
                        .catch((e) => {
                          const msg = e instanceof Error ? e.message : '切模失败';
                          pushToast('err', msg);
                          void triageDshPermission(msg)
                            .then((t) => {
                              if (t.layer !== 'other') setDshTriageBanner(t);
                            })
                            .catch(() => {});
                        })
                        .finally(() => setDshSwitching(false));
                    }}
                    className="px-2.5 py-0.5 rounded-lg text-[11.5px] font-medium cursor-pointer disabled:opacity-45"
                    style={{ background: 'var(--accent)', color: '#fff' }}
                  >
                    {dshSwitching ? '切换中…' : '应用切模'}
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => setDshSwitchOpen(false)}
                  className="p-0.5 rounded cursor-pointer"
                  style={{ color: 'var(--muted)' }}
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {active.tool === 'dsh' && dshTriageBanner && (
              <div
                data-testid="dsh-permission-triage"
                className="px-5 py-2 border-b flex items-start justify-between gap-2 text-[11.5px] shrink-0"
                style={{ background: 'rgba(240,160,32,0.1)', borderColor: 'rgba(240,160,32,0.4)' }}
              >
                <div className="space-y-0.5">
                  <div className="font-semibold" style={{ color: 'var(--appr)' }}>
                    DSH 权限分流诊断：{dshTriageBanner.title}
                  </div>
                  <div style={{ color: 'var(--text)' }}>原因：{dshTriageBanner.cause}</div>
                  <div style={{ color: 'var(--muted)' }}>建议：{dshTriageBanner.recommendedAction}</div>
                </div>
                <button
                  type="button"
                  onClick={() => setDshTriageBanner(null)}
                  className="p-0.5 rounded cursor-pointer shrink-0"
                  style={{ color: 'var(--muted)' }}
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {detailError && (
              <div
                className="px-5 py-2 border-b flex items-center justify-between gap-2 text-[12px] shrink-0"
                style={{ background: 'rgba(248,81,73,0.1)', borderColor: 'rgba(248,81,73,0.4)', color: 'var(--fail)' }}
              >
                <span className="truncate">同步会话记录失败：{detailError}</span>
                <button
                  type="button"
                  onClick={() => void loadSelectedSession(active.nodeId, active.tool, active.sessionId, false)}
                  className="px-2.5 py-0.5 rounded-lg border text-[11px] font-medium cursor-pointer shrink-0"
                  style={{ background: 'var(--panel)', borderColor: 'var(--fail)', color: 'var(--fail)' }}
                >
                  重试读取
                </button>
              </div>
            )}

            {(() => {
              const activeKey = makeSessionKey(active.nodeId, active.tool, active.sessionId);
              const activePending = sendingSessions[activeKey];
              const baseMessages = detail?.messages ?? [];
              const displayMessages =
                activePending && !baseMessages.some((m) => m.id === activePending.optimisticUser.id)
                  ? [...baseMessages, activePending.optimisticUser]
                  : baseMessages;
              return (
            <ChatView
              messages={displayMessages}
              mediaContext={{ nodeId: active.nodeId, cwd: detail?.session.cwd ?? activeSum?.cwd }}
              plan={detail?.plan}
              loading={loadingDetail}
              sending={Boolean(activePending)}
              sendingHint={`${TOOL_META[active.tool].label} 正在处理本会话消息，你可以先切去浏览或回复其他会话…`}
              disabled={active.tool === 'dsh' && !IS_DSH_EMBEDDED}
              sessionMeta={{
                model: activeSum?.model,
                reasoningEffort: activeSum?.reasoningEffort,
                accessMode: activeSum?.accessMode,
                gitBranch: activeSum?.gitBranch,
                status: activeSum?.status,
                diffStats: activeSum?.diffStats,
                artifactCount: detail?.artifacts.length ?? activeSum?.artifactCount ?? 0,
              }}
              onOpenArtifacts={() => {
                setSplitTarget(null);
                setArtifactOpen(true);
              }}
              placeholder={
                active.tool === 'dsh' && !IS_DSH_EMBEDDED
                  ? '查看历史记录已就绪；如需直接给 DSH 会话发消息，请在 DeepSeek Harness 左侧「联调工作台」中打开'
                  : `和 ${TOOL_META[active.tool].label} 一起工作（回车发送，Shift+Enter 换行）`
              }
              onSend={handleSendCurrentSession}
              onForwardMessage={(m) =>
                setForwardDraft({
                  sourceLabel: `${TOOL_META[active.tool].short} · ${activeSum?.title ?? active.sessionId}`,
                  fromNodeId: active.nodeId,
                  fromTool: active.tool,
                  fromSessionId: active.sessionId,
                  text: m.text,
                  availableArtifacts: detail?.artifacts ?? [],
                })
              }
            />
              );
            })()}
          </>
          );
        })()}

        {/* 场景 C：AI 讨论组（群聊） */}
        {active.kind === 'room' && (() => {
          const MEMBER_COLORS = ['#16a34a', '#7c3aed', '#0969da', '#d97706', '#db2777', '#0b7285'];
          const currentRoomId = activeRoom?.roomId ?? active.roomId;
          const currentDraft: RoomDraftEntry = roomDrafts[currentRoomId] ?? { text: '' };
          const roomBusy = Boolean(sendingRoomIds[currentRoomId]);

          const jumpToTurn = (targetTurnId: string) => {
            if (!activeRoom || !targetTurnId) return;
            // 若该消息处于早期折叠历史中，先自动展开再平滑滚回高亮
            setExpandedOlderRooms((prev) => {
              if (prev.has(activeRoom.roomId)) return prev;
              const next = new Set(prev);
              next.add(activeRoom.roomId);
              return next;
            });
            setExpandedStaleSummaryIds((prev) => {
              if (prev.has(targetTurnId)) return prev;
              const next = new Set(prev);
              next.add(targetTurnId);
              return next;
            });
            setHighlightedTurnId(targetTurnId);
            if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
            highlightTimerRef.current = setTimeout(() => setHighlightedTurnId(null), 2400);
            requestAnimationFrame(() => {
              requestAnimationFrame(() => {
                const el = document.querySelector(`[data-turn-id="${CSS.escape(targetTurnId)}"]`);
                if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
              });
            });
          };

          const handlePickRoomFiles = async (files: FileList | null) => {
            if (!files || files.length === 0) return;
            const res = await readLocalFilesToAttachments(files, roomAttachments.length);
            if (res.attachments.length > 0) {
              setRoomAttachments((prev) => [...prev, ...res.attachments]);
            }
            if (res.warnings.length > 0) {
              pushToast('warn', res.warnings.join('；'));
            }
            if (roomFileInputRef.current) roomFileInputRef.current.value = '';
          };

          const handleAddRoomPath = () => {
            const item = createPathAttachment(roomPathDraft);
            if (!item) return;
            if (roomAttachments.some((a) => a.path === item.path)) {
              setRoomPathDraft('');
              return;
            }
            if (roomAttachments.length >= 5) {
              pushToast('warn', '单次最多附带 5 个文件');
              return;
            }
            setRoomAttachments((prev) => [...prev, item]);
            setRoomPathDraft('');
            setRoomShowPathBar(false);
          };

          const sendRoomMessage = () => {
            if (!activeRoom) return;
            const sendRoomId = activeRoom.roomId;
            const draftSnapshot = roomDrafts[sendRoomId] ?? { text: '' };
            const baseText = draftSnapshot.text.trim();
            const attBlock = roomAttachments.length > 0 ? formatAttachmentsBlock(roomAttachments) : '';
            const textToSend =
              baseText && attBlock
                ? `${baseText}\n\n${attBlock}`
                : baseText || (attBlock ? `请结合以下附带文件继续讨论：\n\n${attBlock}` : '');
            if (!textToSend || sendingRoomIds[sendRoomId]) return;
            const replyToId = draftSnapshot.replyTo?.turnId;
            const expectedRev = activeRoom.revision;
            setSendingRoomIds((prev) => ({ ...prev, [sendRoomId]: true }));
            void submitCommand({
              kind: 'room.action',
              targetId: sendRoomId,
              expectedRevision: expectedRev,
              payload: {
                action: 'intervene',
                text: textToSend,
                ...(replyToId ? { replyToTurnId: replyToId } : {}),
              },
            })
              .then(async () => {
                // 严格按 sendRoomId 清理，绝不清空或污染用户已切换到的 B 群草稿与引用！
                updateRoomDraft(sendRoomId, () => ({ text: '', replyTo: undefined }));
                setRoomAttachments([]);
                drainBrainNowRef.current?.();
                await Promise.all([refreshSnapshot(), loadRoomStudio(sendRoomId, true)]);
              })
              .catch((e) => pushToast('err', e instanceof Error ? e.message : '发送失败'))
              .finally(() =>
                setSendingRoomIds((prev) => {
                  const next = { ...prev };
                  delete next[sendRoomId];
                  return next;
                })
              );
          };

          const runRoomControl = (action: 'pause' | 'resume' | 'withdraw' | 'converge' | 'extend', extra?: { addRounds?: number; text?: string }) => {
            if (!activeRoom) return;
            const targetRoomId = activeRoom.roomId;
            if (roomActionKeysRef.current.has(targetRoomId)) return;
            roomActionKeysRef.current.add(targetRoomId);
            setSendingRoomIds((prev) => ({ ...prev, [targetRoomId]: true }));
            void submitCommand({
              kind: 'room.action',
              targetId: targetRoomId,
              expectedRevision: activeRoom.revision,
              payload: { action, ...(extra ?? {}) },
            })
              .then(() => {
                if (action === 'extend') {
                  pushToast('ok', `已追加 ${extra?.addRounds ?? 3} 轮并重新唤醒讨论组继续深聊`);
                }
                if (action === 'withdraw') pushToast('info', '已撤回后续投递；已执行和在途工作的影响不会自动回滚。');
                return Promise.all([refreshSnapshot(), loadRoomStudio(targetRoomId, true)]);
              })
              .catch((e) => pushToast('err', e instanceof Error ? e.message : '操作失败'))
              .finally(() =>
                setSendingRoomIds((prev) => {
                  roomActionKeysRef.current.delete(targetRoomId);
                  const next = { ...prev };
                  delete next[targetRoomId];
                  return next;
                })
              );
          };

          const handleSaveTitle = async () => {
            if (!activeRoom || !titleEditDraft || titleEditDraft.roomId !== activeRoom.roomId) return;
            const nextTitle = titleEditDraft.value.trim();
            if (!nextTitle) return;
            try {
              await renameRoomTitle(activeRoom.roomId, { mode: 'manual', title: nextTitle });
              setTitleEditDraft(null);
              pushToast('ok', '已手动锁定群名（跨阶段保持手改名，随时可恢复自动命名）');
              await refreshSnapshot();
            } catch (e) {
              pushToast('err', e instanceof Error ? e.message : '修改群名失败');
            }
          };

          const handleRestoreAutoTitle = async () => {
            if (!activeRoom) return;
            try {
              await renameRoomTitle(activeRoom.roomId, { mode: 'auto_restore' });
              pushToast('ok', '已恢复自动命名');
              await refreshSnapshot();
            } catch (e) {
              pushToast('err', e instanceof Error ? e.message : '恢复自动命名失败');
            }
          };

          const handleSaveProposal = async () => {
            if (!activeRoom || !proposalEditDraft || proposalEditDraft.roomId !== activeRoom.roomId) return;
            const nextText = proposalEditDraft.value.trim();
            if (!nextText) return;
            try {
              const res = await updateRoomProposal(activeRoom.roomId, {
                proposalText: nextText,
                baseVersion: proposalEditDraft.baseVersion,
              });
              setProposalEditDraft(null);
              pushToast('ok', res.changed ? `提案已升级为 V${res.room.proposalVersion ?? 2}（旧版本投票作废）` : '提案正文无变化，沿用当前版本');
              await refreshSnapshot();
            } catch (e) {
              pushToast('err', e instanceof Error ? e.message : '更新提案失败');
            }
          };

          const handleChangeHost = async (newHostRunId: string, label: string) => {
            if (!activeRoom) return;
            try {
              await changeRoomHost(activeRoom.roomId, newHostRunId);
              setOpenMemberCardKey(null);
              pushToast('ok', `已将主持切换为 ${label}`);
              await refreshSnapshot();
            } catch (e) {
              pushToast('err', e instanceof Error ? e.message : '切换主持失败');
            }
          };

          const handleWithdrawVote = async (speakerRunId: string, label: string) => {
            if (!activeRoom) return;
            try {
              await withdrawRoomAgreement(activeRoom.roomId, {
                speakerRunId,
                reason: `${label} 撤回对当前版本方案的同意，需重新核对`,
              });
              setOpenMemberCardKey(null);
              pushToast('warn', `已记录 ${label} 撤回同意`);
              await refreshSnapshot();
            } catch (e) {
              pushToast('err', e instanceof Error ? e.message : '撤回同意失败');
            }
          };

          const handleToggleParticipantOnline = async (runId: string, nextOnline: boolean, label: string) => {
            if (!activeRoom) return;
            try {
              await setRoomParticipantOnline(activeRoom.roomId, runId, nextOnline);
              setOpenMemberCardKey(null);
              pushToast(
                nextOnline ? 'ok' : 'warn',
                nextOnline
                  ? `已将 ${label} 恢复在线（若正轮到它发言会自动继续）`
                  : `已将 ${label} 标记离线（不缩减共识分母，待其上线后补表态）`
              );
              await refreshSnapshot();
            } catch (e) {
              pushToast('err', e instanceof Error ? e.message : '切换成员在线状态失败');
            }
          };

          const handleReleaseCodexLocks = async (opts: {
            roomId: string;
            nodeId?: string;
            targetSessionId?: string;
            relayId?: string;
            busyKey: string;
            confirmMessage: string;
          }) => {
            if (!window.confirm(opts.confirmMessage)) return;
            setRelayActionBusy(opts.busyKey);
            try {
              const res = await releaseCodexLocks(opts.roomId, {
                nodeId: opts.nodeId,
                targetSessionId: opts.targetSessionId,
                relayId: opts.relayId,
              });
              setOpenMemberCardKey(null);
              pushToast('ok', res.summary);
              await Promise.all([refreshSnapshot(), loadRoomStudio(opts.roomId, true)]);
            } catch (e) {
              pushToast('err', e instanceof Error ? e.message : '释放 Codex 缓存锁失败');
            } finally {
              setRelayActionBusy(null);
            }
          };
          const openNewRoomWithSameMembers = () => {
            if (!activeRoom) return;
            const reusedMembers: GroupMemberDraft[] = activeRoom.participants.map((p, idx) => {
              const sid = p.sourceSessionId || p.actualSessionId || p.sessionId;
              const matched = sid ? sessions.find((s) => s.tool === p.tool && s.sessionId === sid) : undefined;
              return {
                id: `reuse_${Date.now()}_${idx}`,
                nodeId: p.nodeId,
                tool: (p.tool ?? 'codex') as ExternalToolKind,
                sessionId: sid,
                cwd: p.cwd ?? matched?.cwd,
                sessionTitle: p.sessionTitle ?? matched?.title,
                roleLabel: p.roleLabel,
                tacticalRole: p.tacticalRole,
                roleBrief: p.roleBrief,
                model: p.model ?? matched?.model,
                reasoningEffort: p.reasoningEffort ?? matched?.reasoningEffort,
                writerLocked: matched?.writerLocked,
                sourceStore: matched?.sourceStore,
                isRunning: matched?.status === 'running',
              };
            });
            setGroupDraft({
              topic: '',
              sourceRoomId: activeRoom.roomId,
              squadPreset: activeRoom.squadPreset,
              maxRounds: Math.max(10, Math.min(20, activeRoom.maxRounds)),
              members: reusedMembers,
            });
            setDualChatOpen(true);
          };
          const openDispatchComposer = (
            p: (typeof activeRoom extends undefined ? never : NonNullable<typeof activeRoom>)['participants'][number],
            defaultNextStep?: string
          ) => {
            if (!activeRoom) return;
            const seatIdx = activeRoom.participants.findIndex((x) => x.runId === p.runId);
            const seatNum = p.seatNumber ?? (seatIdx >= 0 ? seatIdx + 1 : 1);
            const originName = (p.sessionTitle || p.roleLabel || '').trim() || formatAppShort(p.tool, p.roleLabel);
            const channelHint =
              p.tool === 'antigravity'
                ? 'Antigravity 桌面 Sidecar+Stop 原通道'
                : p.tool === 'codex'
                  ? 'Codex thread/resume 原通道'
                  : `${p.tool ? TOOL_BADGE_META[p.tool].label : '原通道'}`;
            setDispatchDraft({
              roomId: activeRoom.roomId,
              targetRunId: p.runId,
              targetRoleLabel: p.roleLabel,
              targetTool: p.tool,
              targetSeat: seatNum,
              targetOriginName: originName,
              channelHint,
              instruction: defaultNextStep?.trim() || `请按本群最新结论卡落地执行，完成后汇报改动与验证结果。`,
              dispatchId: `disp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            });
          };
          const submitDispatchDraft = async () => {
            if (!dispatchDraft || !dispatchDraft.instruction.trim() || dispatchSending) return;
            setDispatchSending(true);
            try {
              const res = await dispatchRoomExecution({
                roomId: dispatchDraft.roomId,
                targetRunId: dispatchDraft.targetRunId,
                instruction: dispatchDraft.instruction.trim(),
                dispatchId: dispatchDraft.dispatchId,
              });
              setDispatchDraft(null);
              pushToast('ok', res.duplicate ? '该派单已受理，未重复派发' : `已派单给「${dispatchDraft.targetRoleLabel}」执行`);
              await refreshSnapshot();
            } catch (e) {
              pushToast('err', e instanceof Error ? e.message : '派单失败');
            } finally {
              setDispatchSending(false);
            }
          };
          const inFlightDispatchRunIds = new Set(
            activeRoomTurns
              .map((x) => x.meta?.dispatchReceipt)
              .filter((r): r is NonNullable<typeof r> => Boolean(r && (r.status === 'dispatched' || r.status === 'accepted')))
              .map((r) => r.targetRunId)
          );
          const activeSpeaker = activeRoom?.participants.find((p) => p.runId === activeRoom.activeSpeakerRunId);
          const curProposalVer = activeRoom?.proposalVersion ?? 1;
          const isEditingTitle = Boolean(activeRoom && titleEditDraft && titleEditDraft.roomId === activeRoom.roomId);
          const isEditingProposal = Boolean(activeRoom && proposalEditDraft && proposalEditDraft.roomId === activeRoom.roomId);
          const verifiedWorkflow = activeRoom && roomStudio ? buildWorkflowLanes(activeRoom, roomStudio) : null;
          const topicWorkflow = activeRoom ? describeTopicWorkflow(activeRoom, roomStudio?.groups, roomStudio?.drafts, verifiedWorkflow?.delivered ?? false) : null;
          const topicExtras = activeRoom as (NonNullable<typeof activeRoom> & TopicRoomExtras) | undefined;
          const pendingRoomApprovalCount =
            (roomStudio?.transfers ?? []).filter((x) => x.status === 'pending_approval').length +
            (roomStudio?.changeCards ?? []).filter((x) => x.status === 'pending_human_approval').length +
            (roomStudio?.drafts ?? []).filter((x) => x.status === 'pending_review').length;
          const unresolvedRoomCount = (activeRoom?.pendingQuestions ?? []).filter((q) => !q.resolved).length;
          const openDecisionCount = (activeRoom?.decisions ?? []).filter((d) => d.status === 'open').length;
          const roomSummaryFallback = activeRoom?.pinnedSummary?.status === 'host_timeout_fallback';
          return (
          <>
            {activeRoom && <>
              <header className="px-4 py-3 border-b flex items-center justify-between gap-2 shrink-0 flex-wrap" style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}>
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  <Users className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} />
                  <h1 className="font-semibold text-sm truncate" title={activeRoom.topic}>{activeRoom.topic}</h1>
                  {activeRoom.squadPreset && activeRoom.squadPreset !== 'free_chat' && (
                    <span
                      data-testid="room-squad-preset-badge"
                      className="px-2 py-0.5 rounded-full text-[10.5px] font-medium shrink-0"
                      style={{ background: 'rgba(139,92,246,0.14)', color: '#a78bfa' }}
                      title={SQUAD_PRESETS[activeRoom.squadPreset]?.desc}
                    >
                      {SQUAD_PRESETS[activeRoom.squadPreset]?.shortLabel}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2 text-xs flex-wrap">
                  <button
                    type="button"
                    data-testid="topic-decision-panel-btn"
                    onClick={() => {
                      const rid = activeRoom.roomId;
                      setDecisionPanelOpenRooms((prev) => {
                        const next = new Set(prev);
                        next.add(rid);
                        return next;
                      });
                      requestAnimationFrame(() => {
                        document
                          .getElementById(`room-decision-panel-${rid}`)
                          ?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                      });
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border cursor-pointer hover:opacity-90"
                    style={
                      openDecisionCount > 0
                        ? {
                            background: 'rgba(240,160,32,0.14)',
                            borderColor: 'var(--appr)',
                            color: 'var(--appr)',
                            fontWeight: 600,
                          }
                        : { borderColor: 'var(--border)', color: 'var(--text)' }
                    }
                    title={
                      openDecisionCount > 0
                        ? `有 ${openDecisionCount} 项待你取舍/拍板，点击直达取舍板块`
                        : '打开「待你取舍 / 拍板」专属板块，可一键请 DSH 总结取舍项'
                    }
                  >
                    <Scale className="w-3.5 h-3.5" />
                    {openDecisionCount > 0 ? `待取舍 ${openDecisionCount}` : '取舍板块'}
                  </button>
                  {pendingRoomApprovalCount > 0 && <button type="button" data-testid="topic-pending-approval" onClick={() => { setStudioOpen(true); void loadRoomStudio(activeRoom.roomId, true); }} className="px-2.5 py-1 rounded-lg border cursor-pointer" style={{ borderColor: 'var(--appr)', color: 'var(--appr)' }}>待你确认 {pendingRoomApprovalCount}</button>}
                  {!topicWorkflow?.delivered && !topicExtras?.topicWithdrawn && (activeRoom.status === 'executing' || (roomStudio?.groups.length ?? 0) > 0) && (
                    <button
                      type="button"
                      data-testid="topic-quick-complete"
                      disabled={roomBusy}
                      onClick={() => {
                        const targetId = activeRoom.roomId;
                        setSendingRoomIds((prev) => ({ ...prev, [targetId]: true }));
                        void quickCompleteRoomStudio(targetId)
                          .then(async () => {
                            pushToast('ok', '已直接确认完成交付');
                            await Promise.all([refreshSnapshot(), loadRoomStudio(targetId, true)]);
                          })
                          .catch((e) => pushToast('err', e instanceof Error ? e.message : '确认交付失败'))
                          .finally(() =>
                            setSendingRoomIds((prev) => {
                              const next = { ...prev };
                              delete next[targetId];
                              return next;
                            })
                          );
                      }}
                      className="px-2.5 py-1 rounded-lg font-medium cursor-pointer disabled:opacity-50"
                      style={{ background: '#2da44e', color: '#fff' }}
                    >
                      确认完成交付
                    </button>
                  )}
                  {(activeRoom.status === 'executing' || (roomStudio?.groups.length ?? 0) > 0) && <button type="button" data-testid="topic-studio-toggle" onClick={() => { setStudioOpen((v) => !v); void loadRoomStudio(activeRoom.roomId, true); }} className="px-2.5 py-1 rounded-lg border cursor-pointer" style={{ borderColor: studioOpen ? 'var(--accent)' : 'var(--border)', color: studioOpen ? 'var(--accent)' : 'var(--text)' }}>{studioOpen ? '收起交件面板' : '交件与验收'}</button>}
                  {!topicWorkflow?.paused && !topicWorkflow?.delivered && !topicExtras?.topicWithdrawn && (activeRoom.status === 'active' || activeRoom.status === 'executing') && <button type="button" disabled={roomBusy} onClick={() => runRoomControl('pause')} className="px-2.5 py-1 rounded-lg border cursor-pointer disabled:opacity-50" style={{ borderColor: 'var(--border)' }}>暂停</button>}
                  {topicWorkflow?.paused && <button type="button" disabled={roomBusy} onClick={() => runRoomControl('resume')} className="px-2.5 py-1 rounded-lg border cursor-pointer disabled:opacity-50" style={{ borderColor: 'var(--border)' }}>继续</button>}
                  {!topicExtras?.topicWithdrawn && !topicWorkflow?.delivered && activeRoom.status !== 'closed' && <button type="button" disabled={roomBusy} data-testid="topic-withdraw" onClick={() => setWithdrawPromptRoomId(activeRoom.roomId)} className="px-2.5 py-1 rounded-lg border cursor-pointer" style={{ borderColor: 'var(--border)', color: 'var(--appr)' }}>撤回</button>}
                  <button type="button" onClick={openNewRoomWithSameMembers} className="px-2.5 py-1 rounded-lg border cursor-pointer" style={{ borderColor: 'var(--border)' }}>新话题</button>
                  <button type="button" data-testid="topic-diagnostics-toggle" aria-expanded={roomDiagnosticsOpen} onClick={() => setRoomDiagnosticsOpen((v) => !v)} className="px-2.5 py-1 rounded-lg border cursor-pointer" style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}>{roomDiagnosticsOpen ? '收起诊断' : '诊断'}</button>
                </div>
              </header>
              <TopicWorkflowBar view={topicWorkflow!} loading={studioLoading} />
              {withdrawPromptRoomId === activeRoom.roomId && <div role="alert" className="px-4 py-3 border-b text-xs flex items-center justify-between gap-3 flex-wrap" style={{ borderColor: 'var(--appr)', background: 'var(--panel)' }}>
                <span>撤回将停止后续投递；已执行和在途工作的影响保留，不会自动回滚。</span>
                <div className="flex gap-2"><button type="button" disabled={roomBusy} data-testid="topic-confirm-withdraw" onClick={() => { setWithdrawPromptRoomId(null); runRoomControl('withdraw'); }} className="px-2 py-1 border rounded cursor-pointer" style={{ borderColor: 'var(--appr)' }}>确认撤回</button><button type="button" onClick={() => setWithdrawPromptRoomId(null)} className="px-2 py-1 cursor-pointer">继续保留</button></div>
              </div>}
            </>}
            {roomDiagnosticsOpen && <>
            <header
              className="cq-room-header relative min-h-12 px-3 py-1.5 border-b flex items-center justify-between gap-2 shrink-0"
              style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
            >
              <div className="flex items-center gap-1.5 min-w-0 flex-1">
                <Users className="w-4 h-4 shrink-0" style={{ color: '#8b5cf6' }} />
                {isEditingTitle && activeRoom ? (
                  <div className="inline-flex items-center gap-1 min-w-0 flex-1 max-w-[300px]">
                    <input
                      type="text"
                      value={titleEditDraft!.value}
                      onChange={(e) => setTitleEditDraft({ roomId: activeRoom.roomId, value: e.target.value })}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void handleSaveTitle();
                        if (e.key === 'Escape') setTitleEditDraft(null);
                      }}
                      className="flex-1 min-w-0 px-2 py-0.5 rounded border text-[13px] outline-none"
                      style={{ background: 'var(--panel)', borderColor: 'var(--accent)', color: 'var(--text)' }}
                      autoFocus
                    />
                    <button
                      type="button"
                      onClick={() => void handleSaveTitle()}
                      className="px-2 py-0.5 rounded text-[11px] font-medium cursor-pointer"
                      style={{ background: 'var(--accent)', color: '#fff' }}
                    >
                      锁定
                    </button>
                    <button
                      type="button"
                      onClick={() => setTitleEditDraft(null)}
                      className="p-0.5 rounded cursor-pointer"
                      style={{ color: 'var(--muted)' }}
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ) : (
                  <>
                    <span className="font-semibold text-[14px] truncate min-w-0 max-w-[220px]" title={activeRoom?.topic ?? active.roomId}>
                      {activeRoom?.topic ?? active.roomId}
                    </span>
                    {activeRoom && (
                      <button
                        type="button"
                        onClick={() => setTitleEditDraft({ roomId: activeRoom.roomId, value: activeRoom.topic })}
                        className="p-1 rounded hover:opacity-85 cursor-pointer shrink-0"
                        style={{ color: activeRoom.titleMode === 'manual' ? 'var(--appr)' : 'var(--muted)' }}
                        title={activeRoom.titleMode === 'manual' ? '群名已手改锁定（点击再次编辑）' : '手改群名（改后锁定，不被自动标题覆盖）'}
                      >
                        {activeRoom.titleMode === 'manual' ? <Lock className="w-3 h-3" /> : <Edit3 className="w-3 h-3" />}
                      </button>
                    )}
                    {activeRoom && activeRoom.titleMode === 'manual' && (
                      <button
                        type="button"
                        onClick={() => void handleRestoreAutoTitle()}
                        className="room-hdr-secondary inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border text-[10.5px] cursor-pointer hover:opacity-85 shrink-0"
                        style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--muted)' }}
                        title="解除手改锁定，恢复主持自动命名"
                      >
                        <RotateCcw className="w-2.5 h-2.5" />
                        恢复自动命名
                      </button>
                    )}
                  </>
                )}
                {activeRoom && (
                  <button
                    type="button"
                    data-testid="copy-room-id"
                    onClick={() => copyRefText(activeRoom.roomId, '会议号（单聊 AI 可凭此查原话）')}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg border font-mono text-[11px] cursor-pointer hover:opacity-85 shrink-0"
                    style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--accent)' }}
                    title={`点击一键复制完整会议号：${activeRoom.roomId}（粘贴到单聊窗口即可让 AI 查询本群原话并回传转交卡）`}
                  >
                    <Copy className="w-3 h-3 shrink-0" />
                    <span className="room-hdr-id-text">{activeRoom.roomId}</span>
                  </button>
                )}
                {activeRoom && (
                  <span
                    className="room-hdr-round-label px-2 py-0.5 rounded-full text-[11px] shrink-0 whitespace-nowrap"
                    style={{
                      background: 'var(--panel-2)',
                      color: activeRoom.status === 'consensus' ? 'var(--run)' : activeRoom.status === 'active' ? '#8b5cf6' : 'var(--muted)',
                    }}
                  >
                    第 {activeRoom.currentRound}/{activeRoom.maxRounds} 轮 · V{curProposalVer}
                  </span>
                )}
                {/* 待批与未读关键入口：严禁折叠进「更多」，窄屏下始终直显！ */}
                {(pendingRoomApprovalCount > 0 || unresolvedRoomCount > 0) && (
                  <div data-testid="room-critical-badges" className="inline-flex items-center gap-1 shrink-0">
                    {pendingRoomApprovalCount > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          setStudioOpen(true);
                          if (activeRoom) void loadRoomStudio(activeRoom.roomId, true);
                        }}
                        className="px-1.5 py-0.5 rounded-full text-[10.5px] font-semibold cursor-pointer whitespace-nowrap"
                        style={{ background: 'rgba(240,160,32,0.2)', color: 'var(--appr)' }}
                        title="待人类拍板事项（分工草案 / 变更卡 / 转交卡），永不收进更多菜单"
                      >
                        待批 {pendingRoomApprovalCount}
                      </button>
                    )}
                    {unresolvedRoomCount > 0 && (
                      <span
                        className="px-1.5 py-0.5 rounded-full text-[10.5px] font-semibold whitespace-nowrap"
                        style={{ background: 'rgba(248,81,73,0.16)', color: 'var(--fail)' }}
                        title="当前存在未读/未决异议待回应，永不收进更多菜单"
                      >
                        未决 {unresolvedRoomCount}
                      </span>
                    )}
                  </div>
                )}
                {activeRoom && (
                  <button
                    type="button"
                    onClick={() =>
                      setProposalEditDraft(
                        isEditingProposal
                          ? null
                          : { roomId: activeRoom.roomId, baseVersion: curProposalVer, value: activeRoom.proposalText ?? activeRoom.question }
                      )
                    }
                    className="room-hdr-secondary px-2 py-0.5 rounded-lg border text-[11px] cursor-pointer hover:opacity-85 shrink-0 whitespace-nowrap"
                    style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--text)' }}
                    title="编辑当前提案（改动正文后升级 V+1，旧版本投票作废）"
                  >
                    编辑提案
                  </button>
                )}
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {activeRoom && (() => {
                  const hasStudio = Boolean(roomStudio && (roomStudio.groups.length > 0 || (roomStudio.drafts ?? []).some((d) => d.status === 'pending_review')));
                  const pendingDraftCount = (roomStudio?.drafts ?? []).filter((d) => d.status === 'pending_review').length;
                  const intDone = roomStudio?.summary.integratedGroups ?? 0;
                  const intTotal = roomStudio?.summary.totalGroups ?? 0;
                  return (
                    <button
                      type="button"
                      data-testid="room-studio-toggle"
                      onClick={() => {
                        if (hasStudio) {
                          setStudioOpen((v) => !v);
                          void loadRoomStudio(activeRoom.roomId, true);
                          return;
                        }
                        void startRoomStudio(activeRoom.roomId)
                          .then(async () => {
                            await loadRoomStudio(activeRoom.roomId, false);
                            setStudioOpen(true);
                            pushToast('ok', '已开启「工作室」极简任务板，成员可并行分头交付与联测');
                            await refreshSnapshot();
                          })
                          .catch((e) => pushToast('err', e instanceof Error ? e.message : '开启工作室失败'));
                      }}
                      className="px-2.5 py-1 rounded-lg border text-xs font-medium inline-flex items-center gap-1 cursor-pointer hover:opacity-90 whitespace-nowrap"
                      style={{
                        background: studioOpen
                          ? 'rgba(139,92,246,0.18)'
                          : pendingDraftCount > 0
                            ? 'rgba(240,160,32,0.16)'
                            : hasStudio && intDone === intTotal && intTotal > 0
                              ? 'rgba(45,164,78,0.15)'
                              : 'rgba(139,92,246,0.12)',
                        borderColor: studioOpen
                          ? '#8b5cf6'
                          : pendingDraftCount > 0
                            ? 'rgba(240,160,32,0.5)'
                            : hasStudio && intDone === intTotal && intTotal > 0
                              ? 'rgba(45,164,78,0.45)'
                              : 'rgba(139,92,246,0.45)',
                        color:
                          pendingDraftCount > 0
                            ? 'var(--appr)'
                            : hasStudio && intDone === intTotal && intTotal > 0
                              ? '#2da44e'
                              : '#8b5cf6',
                      }}
                      title={
                        hasStudio
                          ? '展开或收起一屏极简工作室任务板（支持分工草案一审、独立 worktree、运行中插话与联测终报）'
                          : '点击「开始协作」在本群一键展开工作室任务板，从开会直接进入并行实干'
                      }
                    >
                      <FolderGit2 className="w-3.5 h-3.5" />
                      {pendingDraftCount > 0
                        ? studioOpen
                          ? '收起草案'
                          : `待审草案 (${pendingDraftCount})`
                        : hasStudio
                          ? studioOpen
                            ? `收起工作室 (${intDone}/${intTotal})`
                            : `工作室 ${intDone}/${intTotal}`
                          : '工作室'}
                    </button>
                  );
                })()}
                {activeRoom && (
                  <button
                    onClick={() => {
                      if (splitTarget) {
                        setSplitTarget(null);
                        return;
                      }
                      const p =
                        activeRoom.participants.find((x) => x.runId === activeRoom.activeSpeakerRunId && (x.actualSessionId || x.sessionId)) ??
                        activeRoom.participants.find((x) => x.tool && (x.actualSessionId || x.sessionId));
                      if (p && p.tool && (p.actualSessionId || p.sessionId)) {
                        setArtifactOpen(false);
                        setFollowRoomSpeaker(true);
                        setSplitTarget({ nodeId: p.nodeId, tool: p.tool, sessionId: (p.actualSessionId || p.sessionId)! });
                      } else {
                        pushToast('info', '等首位成员完成连接后即可在右屏查看实际对话');
                      }
                    }}
                    className="room-hdr-secondary px-2.5 py-1 rounded-lg border text-xs inline-flex items-center gap-1 cursor-pointer hover:opacity-85 whitespace-nowrap"
                    style={{
                      background: splitTarget ? 'var(--active-item)' : 'var(--panel-2)',
                      borderColor: splitTarget ? 'var(--accent)' : 'var(--border)',
                      color: splitTarget ? 'var(--accent)' : 'var(--text)',
                    }}
                    title={splitTarget ? '关闭右屏原生对话对照' : '在右侧分屏实时跟随查看当前发言 AI 的完整原生对话与工具调用'}
                  >
                    <Columns2 className="w-3.5 h-3.5" />
                    {splitTarget ? '关对照' : '原生对照'}
                  </button>
                )}
                {activeRoom && activeRoom.status === 'active' && (
                  <button
                    onClick={() => runRoomControl('pause')}
                    className="px-2 py-1 rounded-lg border text-xs inline-flex items-center gap-1 cursor-pointer hover:opacity-85 whitespace-nowrap"
                    style={{ background: 'var(--panel-2)', borderColor: 'var(--border)' }}
                    title="暂停下一轮发言"
                  >
                    <Pause className="w-3 h-3" />
                    暂停
                  </button>
                )}
                {activeRoom && activeRoom.status === 'paused' && (
                  <button
                    onClick={() => runRoomControl('resume')}
                    disabled={roomBusy}
                    className="px-2 py-1 rounded-lg border text-xs inline-flex items-center gap-1 cursor-pointer hover:opacity-85 disabled:opacity-45 whitespace-nowrap"
                    style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--run)' }}
                    title="继续讨论"
                  >
                    <Play className="w-3 h-3" />
                    继续
                  </button>
                )}
                {activeRoom && (activeRoom.status === 'active' || activeRoom.status === 'paused') && (
                  <button
                    onClick={() => runRoomControl('converge')}
                    disabled={roomBusy}
                    className="room-hdr-secondary px-2.5 py-1 rounded-lg border text-xs inline-flex items-center gap-1 cursor-pointer hover:opacity-85 disabled:opacity-45 whitespace-nowrap"
                    style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--run)' }}
                    title="手动结束当前讨论并立即生成三行结论卡（群聊不锁死，随时可继续聊或派单）"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    出结论
                  </button>
                )}
                {activeRoom && ['consensus', 'capped', 'escalated', 'closed'].includes(activeRoom.status) && (
                  <button
                    onClick={() => runRoomControl('extend', { addRounds: 3 })}
                    disabled={roomBusy}
                    className="px-2.5 py-1 rounded-lg border text-xs inline-flex items-center gap-1 cursor-pointer hover:opacity-85 disabled:opacity-45 font-medium whitespace-nowrap"
                    style={{ background: 'rgba(139,92,246,0.14)', borderColor: 'rgba(139,92,246,0.4)', color: '#8b5cf6' }}
                    title="在本讨论组原基础上追加 3 轮并继续自动讨论"
                  >
                    <Play className="w-3 h-3" />
                    +3轮
                  </button>
                )}
                {activeRoom && (
                  <button
                    onClick={openNewRoomWithSameMembers}
                    className="room-hdr-secondary px-2.5 py-1 rounded-lg border text-xs inline-flex items-center gap-1 cursor-pointer hover:opacity-85 whitespace-nowrap"
                    style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--text)' }}
                    title="保留当前这批成员和原对话，输入新议题快速新建一场讨论"
                  >
                    <SquarePen className="w-3.5 h-3.5" style={{ color: '#8b5cf6' }} />
                    新讨论
                  </button>
                )}
                <button
                  onClick={sendCurrentToMasterBrain}
                  className="room-hdr-secondary px-2.5 py-1 rounded-lg border text-xs inline-flex items-center gap-1 cursor-pointer hover:opacity-85 whitespace-nowrap"
                  style={{ background: 'var(--panel-2)', borderColor: 'var(--border)' }}
                >
                  <Brain className="w-3.5 h-3.5" style={{ color: '#8b5cf6' }} />
                  总结
                </button>
                <button
                  onClick={() => {
                    const summary = activeRoomTurns.map((t) => `[第${t.round}轮 ${t.speakerLabel}] ${t.content}`).join('\n\n');
                    setForwardDraft({
                      sourceLabel: `讨论组 · ${activeRoom?.topic ?? active.roomId}`,
                      fromNodeId: 'local-win11',
                      fromTool: 'dsh',
                      fromSessionId: brainSessionId,
                      text: summary || '（暂无发言）',
                    });
                  }}
                  className="room-hdr-secondary px-2.5 py-1 rounded-lg border text-xs inline-flex items-center gap-1 cursor-pointer hover:opacity-85 whitespace-nowrap"
                  style={{ background: 'var(--panel-2)', borderColor: 'var(--border)' }}
                >
                  <Forward className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
                  转发
                </button>
                {activeRoom && (
                  <button
                    onClick={() => void handleDeleteRoom(activeRoom.roomId, activeRoom.topic)}
                    className="room-hdr-secondary p-1.5 rounded-lg border text-xs inline-flex items-center cursor-pointer hover:opacity-85"
                    style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--fail)' }}
                    title="永久删除此讨论组"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
                {/* 窄面板时自动出现的「更多」溢出菜单（仅收纳次要按钮，永不隐藏待批与未决） */}
                {activeRoom && (
                  <div className="relative room-hdr-more-only">
                    <button
                      type="button"
                      data-testid="room-header-more"
                      onClick={() => setRoomMoreOpen((v) => !v)}
                      className="px-2 py-1 rounded-lg border text-xs cursor-pointer hover:opacity-85 whitespace-nowrap"
                      style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--text)' }}
                    >
                      更多 ▾
                    </button>
                    {roomMoreOpen && (
                      <div
                        className="absolute right-0 top-full mt-1 z-30 w-44 rounded-xl border shadow-lg p-1.5 space-y-1 text-xs"
                        style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setRoomMoreOpen(false);
                            setProposalEditDraft(
                              isEditingProposal
                                ? null
                                : { roomId: activeRoom.roomId, baseVersion: curProposalVer, value: activeRoom.proposalText ?? activeRoom.question }
                            );
                          }}
                          className="w-full text-left px-2 py-1 rounded hover:opacity-85 cursor-pointer"
                          style={{ color: 'var(--text)' }}
                        >
                          编辑当前提案 (V{curProposalVer})
                        </button>
                        {(activeRoom.status === 'active' || activeRoom.status === 'paused') && (
                          <button
                            type="button"
                            onClick={() => {
                              setRoomMoreOpen(false);
                              void runRoomControl('converge');
                            }}
                            className="w-full text-left px-2 py-1 rounded hover:opacity-85 cursor-pointer"
                            style={{ color: 'var(--run)' }}
                          >
                            结束并出结论卡
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            setRoomMoreOpen(false);
                            openNewRoomWithSameMembers();
                          }}
                          className="w-full text-left px-2 py-1 rounded hover:opacity-85 cursor-pointer"
                          style={{ color: 'var(--text)' }}
                        >
                          同成员新建讨论
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setRoomMoreOpen(false);
                            sendCurrentToMasterBrain();
                          }}
                          className="w-full text-left px-2 py-1 rounded hover:opacity-85 cursor-pointer"
                          style={{ color: 'var(--text)' }}
                        >
                          发给主脑总结
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setRoomMoreOpen(false);
                            void handleDeleteRoom(activeRoom.roomId, activeRoom.topic);
                          }}
                          className="w-full text-left px-2 py-1 rounded hover:opacity-85 cursor-pointer"
                          style={{ color: 'var(--fail)' }}
                        >
                          永久删除讨论组
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </header>
            </>}

            {/* 群顶直白状态条（停机原因 / 离线异议 / 撤票原话链接 / 新成员待表态） */}
            {activeRoom && roomDiagnosticsOpen && (activeRoom.statusBanner || isEditingProposal) && (
              <div
                className="px-4 py-1.5 border-b space-y-2 text-[12px] shrink-0"
                style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
              >
                {activeRoom.statusBanner && (
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2 min-w-0 flex-wrap">
                      <span
                        data-testid="room-status-banner"
                        className="font-semibold"
                        style={{
                          color:
                            activeRoom.status === 'consensus'
                              ? 'var(--run)'
                              : /异议|撤回|分歧|待补|待拍板/.test(activeRoom.statusBanner)
                                ? 'var(--appr)'
                                : 'var(--text)',
                        }}
                      >
                        当前状态：{activeRoom.statusBanner}
                      </span>
                      {activeRoom.statusLinkTurnId && (
                        <button
                          type="button"
                          onClick={() => jumpToTurn(activeRoom.statusLinkTurnId!)}
                          className="px-1.5 py-0.5 rounded border text-[11px] cursor-pointer hover:opacity-85"
                          style={{ background: 'var(--panel-2)', borderColor: 'var(--accent)', color: 'var(--accent)' }}
                        >
                          查看原话 {activeRoom.statusLinkShortId ?? ''}
                        </button>
                      )}
                    </div>
                    <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
                      提案 V{curProposalVer} · 主持任期 T{activeRoom.hostTerm ?? 1} · 成员版 #{activeRoom.memberVer ?? 1}
                    </span>
                  </div>
                )}

                {isEditingProposal && proposalEditDraft && (
                  <div className="rounded-xl border p-2.5 space-y-2" style={{ background: 'var(--bg)', borderColor: 'var(--accent)' }}>
                    <div className="flex items-center justify-between text-[11px]" style={{ color: 'var(--muted)' }}>
                      <span>编辑提案（基于 V{proposalEditDraft.baseVersion}，修改正文将升级为 V{proposalEditDraft.baseVersion + 1}）</span>
                      <button type="button" onClick={() => setProposalEditDraft(null)} className="cursor-pointer">
                        取消
                      </button>
                    </div>
                    <textarea
                      rows={2}
                      value={proposalEditDraft.value}
                      onChange={(e) => setProposalEditDraft({ ...proposalEditDraft, value: e.target.value })}
                      className="w-full rounded-lg border px-2.5 py-1.5 text-[12.5px] outline-none resize-none"
                      style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                    />
                    <div className="flex justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleSaveProposal()}
                        className="px-2.5 py-1 rounded-lg text-[11.5px] font-medium cursor-pointer"
                        style={{ background: 'var(--accent)', color: '#fff' }}
                      >
                        发布新版提案
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* 群成员栏（固定编号 + 彩色应用缩写框 + 实时在线/离线状态；点击弹出稳定操作卡片） */}
            {activeRoom && (() => {
              const onlineNodeIdSet = new Set(nodes.filter((n) => n.status === 'online').map((n) => n.nodeId));
              const computeMemberPresence = (p: RoomParticipant) => {
                if (p.online === false) {
                  const offlineLabel =
                    p.offlineLabel ||
                    (p.offlineReason === 'rate_limited'
                      ? '请求受限'
                      : p.offlineReason === 'quota_exhausted'
                        ? '额度用尽'
                        : p.offlineReason === 'disconnected'
                          ? '断连'
                          : '离线');
                  const retryHint = p.retryAfterAt
                    ? `，预计 ${new Date(p.retryAfterAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })} 恢复`
                    : '';
                  return {
                    online: false,
                    manualOffline: p.offlineReason === 'manual' || !p.offlineReason,
                    label: offlineLabel,
                    tip: `成员暂态${offlineLabel}${retryHint}（保留共识分母，返场仅补读结论与待答）`,
                  };
                }
                if (p.tool === 'dsh' && !IS_DSH_EMBEDDED) {
                  return {
                    online: false,
                    manualOffline: false,
                    label: '离线',
                    tip: '当前在独立浏览器页，无法直连 DSH，请打开 DeepSeek Harness 左侧「联调工作台」',
                  };
                }
                if (nodes.length > 0 && p.nodeId !== 'hub' && !onlineNodeIdSet.has(p.nodeId)) {
                  return {
                    online: false,
                    manualOffline: false,
                    label: '节点离线',
                    tip: `所在电脑节点 ${p.nodeId} 当前未连接`,
                  };
                }
                return {
                  online: true,
                  manualOffline: false,
                  label: '在线',
                  tip: '成员通道在线，可正常参与讨论与接收派单',
                };
              };
              const onlineCount = activeRoom.participants.filter((p) => computeMemberPresence(p).online).length;
              const totalCount = activeRoom.participants.length;
              return (
              <div
                className="px-4 py-2 border-b flex items-center gap-1.5 flex-wrap text-[11.5px] shrink-0"
                style={{ background: 'var(--sidebar)', borderColor: 'var(--border)' }}
              >
                <span className="inline-flex items-center gap-1.5 text-[11px] mr-1" style={{ color: 'var(--muted)' }}>
                  <span>群成员</span>
                  <span
                    data-testid="room-online-summary"
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium"
                    style={{
                      background: onlineCount === totalCount ? 'rgba(45,164,78,0.14)' : 'rgba(240,160,32,0.16)',
                      color: onlineCount === totalCount ? '#2da44e' : 'var(--appr)',
                    }}
                  >
                    {onlineCount === totalCount ? <Wifi className="w-2.5 h-2.5" /> : <WifiOff className="w-2.5 h-2.5" />}
                    在线 {onlineCount}/{totalCount}
                  </span>
                </span>
                {activeRoom.participants.map((p, idx) => {
                  const color = MEMBER_COLORS[idx % MEMBER_COLORS.length]!;
                  const isSpeaking = activeRoom.status === 'active' && activeRoom.activeSpeakerRunId === p.runId;
                  const isHost = activeRoom.hostRunId ? activeRoom.hostRunId === p.runId : idx === 0;
                  const presence = computeMemberPresence(p);
                  const isOffline = !presence.online;
                  const seat = p.seatNumber ?? idx + 1;
                  const badge = formatMemberBadge(p, activeRoom.hostRunId, idx);
                  const targetSessionId = p.actualSessionId || p.sessionId;
                  const cardKey = `${activeRoom.roomId}:${p.runId}`;
                  const cardOpen = openMemberCardKey === cardKey;
                  const fullOriginName = p.sessionTitle || p.roleLabel;

                  // 精准通道状态文案（在线/离线优先由独立状态徽章展示，这里只呈现附加通道提示）
                  let deliveryTag: { text: string; color: string; bg: string; tip?: string } | null = null;
                  if (p.tool === 'dsh' && !IS_DSH_EMBEDDED) {
                    deliveryTag = {
                      text: '请开 DSH 工作台',
                      color: 'var(--appr)',
                      bg: 'rgba(240,160,32,0.16)',
                      tip: '独立网页无法直接驱动 DSH，请打开 DeepSeek Harness 左侧「联调工作台」',
                    };
                  } else if (isOffline) {
                    deliveryTag = null;
                  } else if (p.resumedOriginal === true) {
                    deliveryTag = {
                      text: '已写回原对话',
                      color: 'var(--run)',
                      bg: 'rgba(63,185,80,0.16)',
                      tip: '已核对会话 ID 与本轮新回复，确认写回原对话',
                    };
                  } else if (p.resumedOriginal === false) {
                    deliveryTag = {
                      text: '分支续聊',
                      color: 'var(--appr)',
                      bg: 'rgba(240,160,32,0.18)',
                      tip: p.fallbackReason || '已用相同模型在分支会话中继续',
                    };
                  } else if (p.tool === 'dsh' && isSpeaking) {
                    deliveryTag = {
                      text: '原对话生成中',
                      color: '#8b5cf6',
                      bg: 'rgba(139,92,246,0.16)',
                      tip: '正在本机 DeepSeek Harness 原对话中处理本轮发言并自动写回',
                    };
                  } else if (p.tool === 'dsh' && !isSpeaking) {
                    deliveryTag = {
                      text: '等待发言',
                      color: 'var(--muted)',
                      bg: 'var(--panel-2)',
                      tip: '未轮到该 DSH 成员发言',
                    };
                  } else if (isSpeaking && (p.sourceSessionId || p.sessionId)) {
                    deliveryTag = {
                      text: '原对话生成中',
                      color: '#8b5cf6',
                      bg: 'rgba(139,92,246,0.16)',
                      tip: '正在原对话中处理本轮发言',
                    };
                  } else if (p.sourceSessionId || p.sessionId) {
                    deliveryTag = { text: '已绑定原对话', color: 'var(--muted)', bg: 'var(--panel-2)' };
                  }

                  return (
                    <div key={p.runId} className="relative inline-flex items-center">
                      <button
                        type="button"
                        aria-expanded={cardOpen}
                        onClick={() => setOpenMemberCardKey((cur) => (cur === cardKey ? null : cardKey))}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') {
                            setOpenMemberCardKey(null);
                          }
                        }}
                        className="inline-flex items-center gap-1.5 pl-2 pr-2 py-0.5 rounded-full border transition cursor-pointer outline-none focus:ring-2 hover:opacity-90"
                        style={{
                          background: cardOpen || isSpeaking ? 'var(--active-item)' : 'var(--panel)',
                          borderColor: cardOpen
                            ? 'var(--accent)'
                            : isOffline
                              ? 'rgba(248,81,73,0.45)'
                              : isSpeaking
                                ? color
                                : isHost
                                  ? '#8b5cf6'
                                  : 'var(--border)',
                          color: 'var(--text)',
                          opacity: isOffline ? 0.82 : 1,
                        }}
                        title={`点击打开操作菜单（完整原对话：${fullOriginName}${targetSessionId ? ` · ${targetSessionId.slice(0, 8)}` : ''}）`}
                      >
                        <span className="font-semibold text-[11.5px]">{seatCircle(seat)}</span>
                        <ToolBadge tool={p.tool} size="xs" />
                        {isHost && (
                          <span className="text-[10px] font-semibold" style={{ color: '#8b5cf6' }}>
                            主持
                          </span>
                        )}
                        <span
                          className="inline-flex items-center gap-0.5 text-[10px] px-1.5 py-0.2 rounded-full font-medium"
                          style={{
                            background: isOffline ? 'rgba(248,81,73,0.15)' : 'rgba(45,164,78,0.15)',
                            color: isOffline ? 'var(--fail)' : '#2da44e',
                          }}
                          title={presence.tip}
                        >
                          {isOffline ? <WifiOff className="w-2.5 h-2.5" /> : <Wifi className="w-2.5 h-2.5" />}
                          {presence.label}
                        </span>
                        {deliveryTag && (
                          <span
                            className="text-[10px] px-1.5 py-0.2 rounded-full"
                            style={{ background: deliveryTag.bg, color: deliveryTag.color }}
                            title={deliveryTag.tip}
                          >
                            {deliveryTag.text}
                          </span>
                        )}
                        {isSpeaking && !isOffline && <Loader2 className="w-3 h-3 animate-spin" style={{ color }} />}
                      </button>

                      {cardOpen && (
                        <>
                          <div
                            className="fixed inset-0 z-20"
                            onClick={() => setOpenMemberCardKey(null)}
                          />
                          <div
                            className="absolute left-0 top-full mt-1.5 z-30 w-[292px] rounded-xl border p-3 shadow-xl space-y-2.5 text-[11.5px]"
                            style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                          >
                            <div className="space-y-1">
                              <div className="font-semibold flex items-center justify-between gap-1">
                                <span className="inline-flex items-center gap-1.5 flex-wrap">
                                  <span>{seatCircle(seat)}</span>
                                  <ToolBadge tool={p.tool} size="sm" />
                                  {isHost && (
                                    <span className="text-[10.5px] font-semibold" style={{ color: '#8b5cf6' }}>
                                      主持
                                    </span>
                                  )}
                                  <span
                                    className="inline-flex items-center gap-0.5 text-[10px] px-1.5 py-0.5 rounded-full font-medium"
                                    style={{
                                      background: isOffline ? 'rgba(248,81,73,0.15)' : 'rgba(45,164,78,0.15)',
                                      color: isOffline ? 'var(--fail)' : '#2da44e',
                                    }}
                                  >
                                    {isOffline ? <WifiOff className="w-2.5 h-2.5" /> : <Wifi className="w-2.5 h-2.5" />}
                                    {presence.label}
                                  </span>
                                  {p.model && (
                                    <span className="text-[10px] px-1.5 py-0.5 rounded font-normal" style={{ background: 'var(--panel-2)', color: 'var(--muted)' }}>
                                      {p.model}
                                    </span>
                                  )}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => setOpenMemberCardKey(null)}
                                  className="p-0.5 rounded hover:opacity-80 cursor-pointer shrink-0"
                                  style={{ color: 'var(--muted)' }}
                                  title="关闭"
                                >
                                  <X className="w-3.5 h-3.5" />
                                </button>
                              </div>
                              <div className="text-[11px] break-words" style={{ color: 'var(--muted)' }}>
                                原对话名：{fullOriginName}
                              </div>
                              <div className="text-[10.5px]" style={{ color: 'var(--muted)' }}>
                                节点：{p.nodeId} · {presence.tip}
                              </div>
                              {p.memberDefaults && (
                                <div className="text-[10.5px]" style={{ color: 'var(--muted)' }}>
                                  角色约束：
                                  {p.memberDefaults.roleKind === 'light_reviewer'
                                    ? '低额度·仅轻评审（无写权）'
                                    : p.memberDefaults.roleKind === 'dsh_adapter'
                                      ? 'DSH 宿主适配与核验'
                                      : '常规执行成员'}
                                  {p.providerGroup ? ` · 服务商 ${p.providerGroup}` : ''}
                                </div>
                              )}
                              {p.returnedCatchup && (
                                <div className="text-[10.5px] leading-4" style={{ color: 'var(--accent)' }}>
                                  返场补读：{p.returnedCatchup.conclusionSummary}
                                </div>
                              )}
                            {targetSessionId && (
                              <div className="text-[10.5px] font-mono break-all opacity-75" style={{ color: 'var(--muted)' }}>
                                会话 ID：{targetSessionId}
                              </div>
                            )}
                            {p.fallbackReason && (
                              <div className="text-[10.5px] leading-4" style={{ color: 'var(--appr)' }}>
                                {p.fallbackReason}
                              </div>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5 flex-wrap pt-1.5 border-t" style={{ borderColor: 'var(--border)' }}>
                            <button
                              type="button"
                              onClick={() => {
                                updateRoomDraft(activeRoom.roomId, (d) => ({
                                  ...d,
                                  text: `${d.text ? `${d.text.trimEnd()} ` : ''}@${p.roleLabel} `,
                                }));
                                setOpenMemberCardKey(null);
                              }}
                              className="px-2 py-0.5 rounded border text-[11px] cursor-pointer hover:opacity-85"
                              style={{ background: 'var(--panel-2)', borderColor: 'var(--border)' }}
                            >
                              @点名
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleToggleParticipantOnline(p.runId, p.online === false, badge)}
                              className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded border text-[11px] cursor-pointer hover:opacity-85"
                              style={{
                                background: 'var(--panel-2)',
                                borderColor: 'var(--border)',
                                color: p.online === false ? '#2da44e' : 'var(--fail)',
                              }}
                              title={p.online === false ? '将该成员恢复为在线并继续群讨论' : '将该成员标记为离线（保留共识分母，等待其恢复上线）'}
                            >
                              {p.online === false ? <Wifi className="w-3 h-3" /> : <WifiOff className="w-3 h-3" />}
                              {p.online === false ? '恢复在线' : '标记离线'}
                            </button>
                            {!isHost && (
                              <button
                                type="button"
                                onClick={() => void handleChangeHost(p.runId, badge)}
                                className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded border text-[11px] cursor-pointer hover:opacity-85"
                                style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: '#8b5cf6' }}
                              >
                                <Crown className="w-3 h-3" />
                                设为主持
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => void handleWithdrawVote(p.runId, badge)}
                              className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded border text-[11px] cursor-pointer hover:opacity-85"
                              style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--appr)' }}
                            >
                              <Undo2 className="w-3 h-3" />
                              撤回同意
                            </button>
                            {p.tool && targetSessionId && (
                              <button
                                type="button"
                                onClick={() => {
                                  setArtifactOpen(false);
                                  setFollowRoomSpeaker(false);
                                  setSplitTarget({ nodeId: p.nodeId, tool: p.tool!, sessionId: targetSessionId });
                                  setOpenMemberCardKey(null);
                                }}
                                className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded border text-[11px] cursor-pointer hover:opacity-85"
                                style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--accent)' }}
                              >
                                <Columns2 className="w-3 h-3" />
                                看原对话
                              </button>
                            )}
                            {p.tool === 'codex' && (
                              <button
                                type="button"
                                data-testid={`member-release-codex-locks-${p.runId}`}
                                disabled={relayActionBusy === `codex-unlock-member:${p.runId}`}
                                onClick={() =>
                                  void handleReleaseCodexLocks({
                                    roomId: activeRoom.roomId,
                                    nodeId: p.nodeId,
                                    targetSessionId,
                                    busyKey: `codex-unlock-member:${p.runId}`,
                                    confirmMessage:
                                      '将先检测确认本机全部 Codex 对话均未在运行，再优雅关闭并重开 Codex 桌面端释放静态缓存写锁（若有在跑对话会自动中止）。确认继续？',
                                  })
                                }
                                className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded border text-[11px] cursor-pointer hover:opacity-85 disabled:opacity-45"
                                style={{ background: 'var(--panel-2)', borderColor: 'rgba(240,160,32,0.55)', color: 'var(--appr)' }}
                                title="安全重启本地 Codex 桌面端，释放切换窗口后残留的静态缓存写锁"
                              >
                                <RotateCcw className="w-3 h-3" />
                                {relayActionBusy === `codex-unlock-member:${p.runId}` ? '释放锁中…' : '重启 Codex 释放锁'}
                              </button>
                            )}
                          </div>
                        </div>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
              );
            })()}

            {/* 讨论组消息流（早期轮次折叠 + M号引用跳回高亮；总结与分工卡统一置于底部紧贴最新消息，打开默认滚到底部） */}
            <div
              ref={roomScrollContainerRef}
              onScroll={(e) => {
                const el = e.currentTarget;
                const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
                roomStickToBottomRef.current = gap <= 120;
              }}
              className="flex-1 overflow-y-auto px-4 sm:px-6 py-5"
              style={{ background: 'var(--bg)' }}
            >
              <div className="max-w-[820px] w-full mx-auto space-y-5">
                {activeRoomTurns.length === 0 && (
                  <div className="py-16 text-center text-xs" style={{ color: 'var(--muted)' }}>
                    {activeRoom?.status === 'active'
                      ? `讨论组已建好，正在等待「${activeSpeaker?.roleLabel ?? '首位成员'}」开始发言…`
                      : '讨论组暂无发言记录'}
                  </div>
                )}

                {(() => {
                  const turnById = new Map(activeRoomTurns.map((x) => [x.turnId, x]));
                  const minRecentRound = activeRoom ? Math.max(1, activeRoom.currentRound - 2) : 1;
                  const olderCount = activeRoomTurns.filter((t) => t.round < minRecentRound).length;
                  const olderExpanded = activeRoom ? expandedOlderRooms.has(activeRoom.roomId) : true;
                  const visibleTurns =
                    olderCount > 0 && !olderExpanded
                      ? activeRoomTurns.filter((t) => t.round >= minRecentRound)
                      : activeRoomTurns;

                  return (
                    <>
                      {olderCount > 0 && activeRoom && (
                        <div className="flex justify-center">
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedOlderRooms((prev) => {
                                const next = new Set(prev);
                                if (next.has(activeRoom.roomId)) next.delete(activeRoom.roomId);
                                else next.add(activeRoom.roomId);
                                return next;
                              })
                            }
                            className="px-3 py-1 rounded-full border text-[11.5px] cursor-pointer hover:opacity-85"
                            style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--muted)' }}
                          >
                            {olderExpanded ? `收起较早消息（${olderCount} 条）` : `查看较早消息（${olderCount} 条）`}
                          </button>
                        </div>
                      )}

                      {visibleTurns.map((t, idx) => {
                        const pIdx = activeRoom?.participants.findIndex((p) => p.runId === t.speakerRunId) ?? -1;
                        const memberColor = pIdx >= 0 ? MEMBER_COLORS[pIdx % MEMBER_COLORS.length]! : '#8b5cf6';
                        const isHuman = t.nodeId === 'hub';
                        const shortId = t.shortId || `M${t.turnSeq ?? idx + 1}`;
                        const isHighlighted = highlightedTurnId === t.turnId;
                        const displaySpeaker =
                          pIdx >= 0 && activeRoom
                            ? formatMemberBadge(activeRoom.participants[pIdx]!, activeRoom.hostRunId, pIdx)
                            : t.speakerLabel;
                        const repliedTurn = t.replyToTurnId ? turnById.get(t.replyToTurnId) : undefined;
                        const replyToShortId = t.meta?.replyToShortId || repliedTurn?.shortId;
                        const replyToSpeakerLabel = t.meta?.replyToSpeakerLabel || repliedTurn?.speakerLabel;
                        const replyToExcerpt =
                          t.meta?.replyToExcerpt ||
                          (repliedTurn ? repliedTurn.content.replace(/\s+/g, ' ').slice(0, 72) : undefined);

                        const setReplyToThis = () => {
                          if (!activeRoom) return;
                          updateRoomDraft(activeRoom.roomId, (d) => ({
                            ...d,
                            replyTo: {
                              turnId: t.turnId,
                              shortId,
                              speakerLabel: displaySpeaker,
                              excerpt: t.content.replace(/\s+/g, ' ').slice(0, 68),
                            },
                          }));
                        };

                        if (t.meta?.cardType === 'stale_summary' && t.meta.staleSummary) {
                          const open = expandedStaleSummaryIds.has(t.turnId);
                          const stSum = t.meta.staleSummary;
                          return (
                            <div
                              key={t.turnId || idx}
                              data-turn-id={t.turnId}
                              className="rounded-xl border px-3.5 py-2.5 text-[12px] transition"
                              style={{
                                background: 'var(--panel)',
                                borderColor: isHighlighted ? 'var(--accent)' : 'var(--border)',
                                boxShadow: isHighlighted ? '0 0 0 2px rgba(88,166,255,0.35)' : undefined,
                              }}
                            >
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedStaleSummaryIds((prev) => {
                                    const next = new Set(prev);
                                    if (next.has(t.turnId)) next.delete(t.turnId);
                                    else next.add(t.turnId);
                                    return next;
                                  })
                                }
                                className="w-full flex items-center justify-between gap-2 text-left cursor-pointer"
                                style={{ color: 'var(--muted)' }}
                              >
                                <span className="inline-flex items-center gap-1.5 min-w-0">
                                  {open ? <ChevronDown className="w-3.5 h-3.5 shrink-0" /> : <ChevronRight className="w-3.5 h-3.5 shrink-0" />}
                                  <span className="font-mono text-[11px]">{shortId}</span>
                                  <span className="font-medium">过期旧总结（未覆顶，已折叠）</span>
                                  <span className="truncate opacity-80">· {t.meta.staleReason}</span>
                                </span>
                                <span className="text-[11px] shrink-0">依据 {stSum.watermarkShortId}</span>
                              </button>
                              {open && (
                                <div className="mt-2 pt-2 border-t space-y-1 text-[12.5px] leading-6" style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}>
                                  <div>{stSum.status === 'host_timeout_fallback' ? '已录要点' : '已决定'} · {stSum.decided}</div>
                                  <div>分歧：{stSum.dissent}</div>
                                  <div>下一步：{stSum.nextStep}</div>
                                </div>
                              )}
                            </div>
                          );
                        }

                        if (t.meta?.cardType === 'host_timeout_fallback') {
                          return (
                            <div
                              key={t.turnId || idx}
                              data-turn-id={t.turnId}
                              className="rounded-2xl border p-3.5 space-y-1.5 text-[12.5px]"
                              style={{
                                background: 'rgba(240,160,32,0.08)',
                                borderColor: isHighlighted ? 'var(--accent)' : 'rgba(240,160,32,0.45)',
                              }}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-semibold" style={{ color: 'var(--appr)' }}>
                                  {shortId} · 主持总结待补（先展示已录要点）
                                </span>
                                <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
                                  依据截至 {t.meta.summaryWatermark?.watermarkShortId ?? ''}
                                </span>
                              </div>
                              <div className="whitespace-pre-wrap leading-6 break-words" style={{ color: 'var(--text)' }}>
                                {t.content}
                              </div>
                            </div>
                          );
                        }

                        if (t.meta?.cardType === 'studio_report' && t.meta.studioReport) {
                          const rep = t.meta.studioReport;
                          return (
                            <div
                              key={t.turnId || idx}
                              data-turn-id={t.turnId}
                              data-testid="room-studio-report-card"
                              className="rounded-2xl border p-4 space-y-2.5"
                              style={{
                                background: 'rgba(45,164,78,0.08)',
                                borderColor: isHighlighted ? 'var(--accent)' : 'rgba(45,164,78,0.48)',
                                boxShadow: isHighlighted ? '0 0 0 2px rgba(88,166,255,0.35)' : undefined,
                              }}
                            >
                              <div className="flex items-center justify-between gap-2 flex-wrap">
                                <div className="flex items-center gap-2 text-[13px] font-semibold" style={{ color: '#2da44e' }}>
                                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                                  <span>
                                    {shortId} · 工作室唯一实测终报 ·{' '}
                                    {rep.stageLabel === 'verified_live' ? '实际跑通' : '设计已定'}
                                  </span>
                                  <span
                                    className="px-2 py-0.5 rounded-full text-[10.5px]"
                                    style={{ background: 'rgba(45,164,78,0.18)', color: '#2da44e' }}
                                  >
                                    INTEGRATED {rep.integratedCount}/{rep.totalGroups}
                                  </span>
                                </div>
                                <span className="text-[11px] font-mono" style={{ color: 'var(--muted)' }}>
                                  联测 {rep.integrationRunCount} 次 · 指纹 {rep.comboDigest.slice(0, 8)}
                                </span>
                              </div>
                              <div className="text-[13px] leading-6 break-words" style={{ color: 'var(--text)' }}>
                                {rep.summary}
                              </div>
                              {rep.taskLinks.length > 0 && (
                                <div className="pt-2 border-t space-y-1.5" style={{ borderColor: 'var(--border)' }}>
                                  <div className="text-[11px]" style={{ color: 'var(--muted)' }}>
                                    关联任务卡链接（点击直接定位展开对应任务卡详情）：
                                  </div>
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    {rep.taskLinks.map((lnk) => (
                                      <button
                                        key={lnk.taskId}
                                        type="button"
                                        onClick={() => {
                                          setStudioOpen(true);
                                          setFocusedStudioTaskId(lnk.taskId);
                                          if (activeRoom) void loadRoomStudio(activeRoom.roomId, true);
                                        }}
                                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11.5px] cursor-pointer hover:opacity-90"
                                        style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                                        title={`${lnk.title}${lnk.relPath ? ` · ${lnk.relPath}` : ''}${lnk.worktreeBranch ? ` · 分支 ${lnk.worktreeBranch}` : ''}`}
                                      >
                                        <ToolBadge tool={lnk.ownerTool} size="xs" />
                                        <span className="font-medium max-w-[160px] truncate">{lnk.title}</span>
                                        <span className="font-mono text-[10px] opacity-75">V{lnk.handoffRev}</span>
                                        {lnk.worktreeBranch && (
                                          <span className="text-[10px] opacity-65">{lnk.worktreeBranch}</span>
                                        )}
                                      </button>
                                    ))}
                                  </div>
                                </div>
                              )}
                            </div>
                          );
                        }

                        if (t.meta?.cardType === 'conclusion_card' && t.meta.conclusionCard) {
                          const card = t.meta.conclusionCard;
                          const ruleExtract = t.speakerRunId === 'system:conclusion' && !t.meta.summaryWatermark;
                          const reasonText =
                            card.triggerReason === 'consensus'
                              ? '全员同意'
                              : card.triggerReason === 'capped'
                                ? '轮满，仍有分歧'
                                : '用户手动结束';
                          const execMembers = (activeRoom?.participants ?? []).filter((p) => p.tool && p.tool !== 'dsh');
                          return (
                            <div
                              key={t.turnId || idx}
                              data-turn-id={t.turnId}
                              className="rounded-2xl border p-4 space-y-2.5"
                              style={{
                                background: ruleExtract ? 'rgba(240,160,32,0.08)' : 'rgba(63,185,80,0.06)',
                                borderColor: isHighlighted ? 'var(--accent)' : ruleExtract ? 'rgba(240,160,32,0.45)' : 'rgba(63,185,80,0.35)',
                                boxShadow: isHighlighted ? '0 0 0 2px rgba(88,166,255,0.35)' : undefined,
                              }}
                            >
                              <div className="flex items-center justify-between gap-2 flex-wrap">
                                <div className="flex items-center gap-2 text-[12.5px] font-semibold" style={{ color: ruleExtract ? 'var(--appr)' : 'var(--run)' }}>
                                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                                  <span>{shortId} · {ruleExtract ? '规则摘录 · 暂定' : '主持总结'} · {reasonText}</span>
                                </div>
                                <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
                                  第 {card.round}/{card.maxRounds} 轮 · {card.artifactRevision}
                                  {t.meta.summaryWatermark?.watermarkShortId ? ` · 依据截至 ${t.meta.summaryWatermark.watermarkShortId}` : ''}
                                </span>
                              </div>
                              <div className="space-y-1.5 text-[13px] leading-6 break-words" style={{ color: 'var(--text)' }}>
                                <div>
                                  <span className="font-semibold mr-1.5" style={{ color: ruleExtract ? 'var(--appr)' : 'var(--run)' }}>{ruleExtract ? '已录要点' : '已决定'} ·</span>
                                  <span>{card.decided}</span>
                                </div>
                                <div>
                                  <span className="font-semibold mr-1.5" style={{ color: 'var(--appr)' }}>分歧：</span>
                                  <span>{card.unresolved}</span>
                                </div>
                                <div>
                                  <span className="font-semibold mr-1.5" style={{ color: 'var(--accent)' }}>下一步：</span>
                                  <span>{card.nextStep}</span>
                                </div>
                              </div>
                              {execMembers.length > 0 && (
                                <div className="pt-1.5 border-t flex items-center gap-2 flex-wrap" style={{ borderColor: 'var(--border)' }}>
                                  <span className="text-[11px]" style={{ color: 'var(--muted)' }}>一键转交可执行原通道：</span>
                                  {execMembers.map((p) => {
                                    const pIdxAll = (activeRoom?.participants ?? []).findIndex((x) => x.runId === p.runId);
                                    const seatNum = p.seatNumber ?? (pIdxAll >= 0 ? pIdxAll + 1 : 1);
                                    const busyTarget = inFlightDispatchRunIds.has(p.runId);
                                    const fullName = p.sessionTitle || p.roleLabel;
                                    const shortTitle = formatDispatchShortTitle(p);
                                    return (
                                      <button
                                        key={p.runId}
                                        type="button"
                                        disabled={busyTarget}
                                        onClick={() => openDispatchComposer(p, card.nextStep)}
                                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11.5px] font-medium cursor-pointer hover:opacity-90 disabled:opacity-45"
                                        style={{
                                          background: 'var(--panel)',
                                          borderColor: 'var(--accent)',
                                          color: 'var(--text)',
                                        }}
                                        title={
                                          busyTarget
                                            ? '该成员已有在途派单，防重复派发'
                                            : `把结论卡交给 ${seatCircle(seatNum)} [${p.tool ? TOOL_BADGE_META[p.tool].label : 'AI'}]「${fullName}」并可微调执行指令`
                                        }
                                      >
                                        <span style={{ color: 'var(--accent)' }}>{busyTarget ? '执行中' : '交给'}</span>
                                        <span>{seatCircle(seatNum)}</span>
                                        <ToolBadge tool={p.tool} size="xs" />
                                        <span className="max-w-[140px] truncate">{shortTitle}</span>
                                        {p.online === false && (
                                          <span className="text-[10px]" style={{ color: 'var(--fail)' }}>
                                            (离线)
                                          </span>
                                        )}
                                      </button>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          );
                        }

                        if (t.meta?.cardType === 'dispatch_receipt' && t.meta.dispatchReceipt) {
                          const r = t.meta.dispatchReceipt;
                          const relayRestore = sandboxRestoreReview(r);
                          const blockerRestore = sandboxRestoreReview(r.seatBlocker);
                          const statusStyle: Record<
                            typeof r.status,
                            { label: string; color: string; bg: string; spin?: boolean }
                          > = {
                            queued: { label: '排队中', color: 'var(--appr)', bg: 'rgba(240,160,32,0.16)' },
                            dispatched: { label: '已派', color: '#8b5cf6', bg: 'rgba(139,92,246,0.14)', spin: true },
                            accepted: { label: '已接', color: 'var(--accent)', bg: 'rgba(88,166,255,0.15)', spin: true },
                            completed: { label: '完成', color: 'var(--run)', bg: 'rgba(63,185,80,0.16)' },
                            failed: { label: '失败', color: 'var(--fail)', bg: 'rgba(248,81,73,0.15)' },
                            timeout_needs_review: { label: '超时待核对', color: 'var(--appr)', bg: 'rgba(240,160,32,0.18)' },
                            cancelled: { label: '已撤销', color: 'var(--muted)', bg: 'var(--panel-2)' },
                          };
                          const st = statusStyle[r.status] ?? {
                            label: r.status,
                            color: 'var(--muted)',
                            bg: 'var(--panel-2)',
                          };
                          return (
                            <div
                              key={t.turnId || idx}
                              data-turn-id={t.turnId}
                              className="rounded-2xl border p-3.5 space-y-2 text-[12.5px]"
                              style={{ background: 'var(--panel)', borderColor: isHighlighted ? 'var(--accent)' : 'var(--border)' }}
                            >
                              <div className="flex items-center justify-between gap-2 flex-wrap">
                                <div className="flex items-center gap-2 flex-wrap min-w-0">
                                  <span
                                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold"
                                    style={{ background: st.bg, color: st.color }}
                                  >
                                    {st.spin && <Loader2 className="w-3 h-3 animate-spin" />}
                                    {st.label}
                                  </span>
                                  <span className="inline-flex items-center gap-1.5 font-semibold" style={{ color: 'var(--text)' }}>
                                    <span>派单执行 ·</span>
                                    {r.targetTool && <ToolBadge tool={r.targetTool} size="xs" />}
                                    <span>{r.targetRoleLabel}</span>
                                  </span>
                                  <span className="text-[11px] px-1.5 py-0.5 rounded" style={{ background: 'var(--panel-2)', color: 'var(--muted)' }}>
                                    {r.channelLabel}
                                  </span>
                                  {typeof r.durationMs === 'number' && r.durationMs > 0 && (
                                    <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
                                      {(r.durationMs / 1000).toFixed(1)}s
                                    </span>
                                  )}
                                </div>
                                {r.targetTool && r.targetSessionId && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setArtifactOpen(false);
                                      setFollowRoomSpeaker(false);
                                      setSplitTarget({ nodeId: r.targetNodeId, tool: r.targetTool!, sessionId: r.targetSessionId! });
                                    }}
                                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg border text-[11px] cursor-pointer hover:opacity-90 shrink-0"
                                    style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--accent)' }}
                                    title={`打开原对话 (${r.targetSessionId})`}
                                  >
                                    <ExternalLink className="w-3 h-3" />
                                    打开原对话
                                  </button>
                                )}
                              </div>
                              <div className="text-[12px] break-words" style={{ color: 'var(--muted)' }}>
                                <span className="font-medium" style={{ color: 'var(--text)' }}>指令：</span>
                                {r.instruction}
                              </div>
                              {r.resultSummary && (
                                <div
                                  className="rounded-xl px-3 py-2 text-[12.5px] leading-6 break-words"
                                  style={{ background: 'var(--panel-2)', color: 'var(--text)' }}
                                >
                                  <MarkdownBody
                                    text={r.resultSummary}
                                    mediaContext={{
                                      nodeId: r.targetNodeId ?? 'local-win11',
                                      cwd: activeRoom?.participants.find((p) => p.runId === r.targetRunId)?.cwd,
                                    }}
                                  />
                                </div>
                              )}
                              {r.status === 'queued' && r.relayId && activeRoom && (
                                <div
                                  className="rounded-xl border px-2.5 py-2 space-y-1.5 text-[11px]"
                                  style={{
                                    background:
                                      r.seatBlocker?.status === 'timeout_needs_review'
                                        ? 'rgba(248,81,73,0.08)'
                                        : 'rgba(240,160,32,0.08)',
                                    borderColor:
                                      r.seatBlocker?.status === 'timeout_needs_review'
                                        ? 'rgba(248,81,73,0.45)'
                                        : 'rgba(240,160,32,0.45)',
                                    color: r.seatBlocker?.status === 'timeout_needs_review' ? 'var(--fail)' : 'var(--appr)',
                                  }}
                                >
                                  <div className="font-medium">
                                    {r.seatBlocker
                                      ? r.seatBlocker.status === 'timeout_needs_review'
                                        ? `已被${r.seatBlocker.roomId !== activeRoom.roomId ? `旧群「${r.seatBlocker.roomTopic || r.seatBlocker.roomId}」` : '同席位'}的待核对旧单 ${r.seatBlocker.relayId} 锁席阻塞，核清旧锁后自动续发`
                                        : `同原会话前序单 ${r.seatBlocker.relayId} 执行中（${r.seatBlocker.roomId !== activeRoom.roomId ? `来自群「${r.seatBlocker.roomTopic || r.seatBlocker.roomId}」` : '本群'}），空闲后自动投递`
                                      : '排队等待目标原会话空闲后单次投递'}
                                  </div>
                                  {r.seatBlocker && (r.seatBlocker.reconciliation?.reason || r.seatBlocker.errorReason) && (
                                    <div style={{ color: 'var(--text)' }}>
                                      阻塞说明：{r.seatBlocker.reconciliation?.reason || r.seatBlocker.errorReason}
                                    </div>
                                  )}
                                  {blockerRestore.checkbox}
                                  {relayRestore.checkbox}
                                  <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
                                    {r.seatBlocker && r.seatBlocker.roomId !== activeRoom.roomId && (
                                      <button
                                        type="button"
                                        onClick={() => setActive({ kind: 'room', roomId: r.seatBlocker!.roomId })}
                                        className="px-2 py-0.5 rounded-lg border text-[11px] font-medium cursor-pointer hover:opacity-85"
                                        style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--accent)' }}
                                      >
                                        去阻塞群查看
                                      </button>
                                    )}
                                    {r.seatBlocker?.status === 'timeout_needs_review' && (
                                      <button
                                        type="button"
                                        disabled={blockerRestore.blocked || relayActionBusy === `unblock:${r.seatBlocker.relayId}`}
                                        onClick={() => {
                                          const blk = r.seatBlocker!;
                                          setRelayActionBusy(`unblock:${blk.relayId}`);
                                          void blockerRestore.resolve(blk.roomId, blk.relayId, {
                                            action: 'mark_failed',
                                            reason: blk.reconciliation?.reason || '跨群核清历史待核对锁席并放行当前队列（不重发旧单）',
                                          })
                                            .then(async () => {
                                              pushToast('ok', `已核清锁席旧单 ${blk.relayId}，正在自动放行后续排队`);
                                              await Promise.all([refreshSnapshot(), loadRoomStudio(activeRoom.roomId, true)]);
                                            })
                                            .catch((e) => pushToast('err', e instanceof Error ? e.message : '核清旧锁失败'))
                                            .finally(() => setRelayActionBusy(null));
                                        }}
                                        className="px-2 py-0.5 rounded-lg text-[11px] font-semibold cursor-pointer hover:opacity-90 disabled:opacity-45"
                                        style={{ background: 'var(--appr)', color: '#fff' }}
                                      >
                                        {relayActionBusy === `unblock:${r.seatBlocker.relayId}` ? '核清中…' : '核清旧锁并放行'}
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      disabled={relayRestore.blocked || relayActionBusy === `cancel:${r.relayId}`}
                                      onClick={() => {
                                        setRelayActionBusy(`cancel:${r.relayId}`);
                                        void relayRestore.resolve(activeRoom.roomId, r.relayId!, {
                                          action: 'mark_cancelled',
                                          reason: '操作者手动撤销排队中的派单',
                                        })
                                          .then(async () => {
                                            pushToast('ok', `已撤销排队单 ${r.relayId}`);
                                            await Promise.all([refreshSnapshot(), loadRoomStudio(activeRoom.roomId, true)]);
                                          })
                                          .catch((e) => pushToast('err', e instanceof Error ? e.message : '撤销失败'))
                                          .finally(() => setRelayActionBusy(null));
                                      }}
                                      className="px-2 py-0.5 rounded-lg border text-[11px] cursor-pointer hover:opacity-85 disabled:opacity-45"
                                      style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--muted)' }}
                                    >
                                      {relayActionBusy === `cancel:${r.relayId}` ? '撤销中…' : '撤销排队'}
                                    </button>
                                  </div>
                                </div>
                              )}
                              {r.status === 'timeout_needs_review' && r.relayId && activeRoom && (
                                <div
                                  className="rounded-xl border px-2.5 py-2 space-y-1.5 text-[11px]"
                                  style={{ background: 'rgba(240,160,32,0.08)', borderColor: 'rgba(240,160,32,0.45)', color: 'var(--appr)' }}
                                >
                                  <div className="font-medium">
                                    保留原请求号 {r.relayId}，已锁席暂停该原会话后续队列（结果不明严禁自动重发）
                                  </div>
                                  {r.reconciliation && (
                                    <div style={{ color: 'var(--text)' }}>
                                      原会话只读对账 ({r.reconciliation.probeStatus})：{r.reconciliation.reason}
                                    </div>
                                  )}
                                  {relayRestore.checkbox}
                                  <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
                                    <button
                                      type="button"
                                      disabled={relayActionBusy === `reconcile:${r.relayId}`}
                                      onClick={() => {
                                        setRelayActionBusy(`reconcile:${r.relayId}`);
                                        void reconcileRoomRelay(activeRoom.roomId, r.relayId!)
                                          .then(async (res) => {
                                            if (res.autoCompleted) {
                                              pushToast('ok', '已核实原会话完成并补录回群，后续排队已自动放行');
                                            } else {
                                              pushToast('info', `只读对账结论 (${res.probe?.probeStatus ?? 'unknown'})：${res.probe?.reason ?? '无变化'}`);
                                            }
                                            await Promise.all([refreshSnapshot(), loadRoomStudio(activeRoom.roomId, true)]);
                                          })
                                          .catch((e) => pushToast('err', e instanceof Error ? e.message : '只读对账失败'))
                                          .finally(() => setRelayActionBusy(null));
                                      }}
                                      className="px-2 py-0.5 rounded-lg border text-[11px] font-medium cursor-pointer hover:opacity-85 disabled:opacity-45"
                                      style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--accent)' }}
                                    >
                                      {relayActionBusy === `reconcile:${r.relayId}` ? '对账中…' : '只读对账原会话'}
                                    </button>
                                    <button
                                      type="button"
                                      disabled={relayRestore.blocked || relayActionBusy === `fail:${r.relayId}`}
                                      onClick={() => {
                                        setRelayActionBusy(`fail:${r.relayId}`);
                                        void relayRestore.resolve(activeRoom.roomId, r.relayId!, {
                                          action: 'mark_failed',
                                          reason: r.reconciliation?.reason || '人工核对确认中断/未完成，保留原失败记录并放行后续队列',
                                        })
                                          .then(async () => {
                                            pushToast('ok', `已核清 ${r.relayId} 并放行该席位后续队列`);
                                            await Promise.all([refreshSnapshot(), loadRoomStudio(activeRoom.roomId, true)]);
                                          })
                                          .catch((e) => pushToast('err', e instanceof Error ? e.message : '核清失败'))
                                          .finally(() => setRelayActionBusy(null));
                                      }}
                                      className="px-2 py-0.5 rounded-lg text-[11px] font-semibold cursor-pointer hover:opacity-90 disabled:opacity-45"
                                      style={{ background: 'var(--appr)', color: '#fff' }}
                                    >
                                      {relayActionBusy === `fail:${r.relayId}` ? '核清中…' : '按中断核清并续队'}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setRelayReplyDraft((prev) =>
                                          prev?.relayId === r.relayId
                                            ? null
                                            : { relayId: r.relayId!, text: r.reconciliation?.reply ?? '' }
                                        )
                                      }
                                      className="px-2 py-0.5 rounded-lg border text-[11px] cursor-pointer hover:opacity-85"
                                      style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: '#2da44e' }}
                                    >
                                      补录终态回复并续队
                                    </button>
                                    {r.targetTool === 'codex' && (
                                      <button
                                        type="button"
                                        data-testid={`dispatch-release-codex-locks-${r.relayId}`}
                                        disabled={relayActionBusy === `codex-unlock:${r.relayId}`}
                                        onClick={() =>
                                          void handleReleaseCodexLocks({
                                            roomId: activeRoom.roomId,
                                            nodeId: r.targetNodeId,
                                            targetSessionId: r.targetSessionId,
                                            relayId: r.relayId,
                                            busyKey: `codex-unlock:${r.relayId}`,
                                            confirmMessage:
                                              '将先确认全部 Codex 对话均为闲置，再安全重启 Codex 桌面端释放静态写锁，并在重开前的空锁窗口自动核清重试本单。确认继续？',
                                          })
                                        }
                                        className="px-2 py-0.5 rounded-lg border text-[11px] font-semibold cursor-pointer hover:opacity-85 disabled:opacity-45"
                                        style={{ background: 'var(--panel)', borderColor: 'rgba(240,160,32,0.7)', color: 'var(--appr)' }}
                                      >
                                        {relayActionBusy === `codex-unlock:${r.relayId}` ? '释放锁并重试中…' : '重启 Codex 释放锁并重试'}
                                      </button>
                                    )}
                                  </div>
                                  {relayReplyDraft?.relayId === r.relayId && (
                                    <div className="pt-1 space-y-1">
                                      <textarea
                                        rows={2}
                                        value={relayReplyDraft.text}
                                        onChange={(e) => setRelayReplyDraft({ relayId: r.relayId!, text: e.target.value })}
                                        placeholder="粘贴已核实的原会话回复正文，确认后补录回群并放行后续队列"
                                        className="w-full rounded-lg border px-2 py-1 text-[11.5px] outline-none"
                                        style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                                      />
                                      <div className="flex justify-end gap-1.5">
                                        <button
                                          type="button"
                                          onClick={() => setRelayReplyDraft(null)}
                                          className="px-2 py-0.5 rounded border text-[11px] cursor-pointer"
                                          style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--muted)' }}
                                        >
                                          取消
                                        </button>
                                        <button
                                          type="button"
                                          disabled={relayRestore.blocked || !relayReplyDraft.text.trim() || relayActionBusy === `complete:${r.relayId}`}
                                          onClick={() => {
                                            setRelayActionBusy(`complete:${r.relayId}`);
                                            void relayRestore.resolve(activeRoom.roomId, r.relayId!, {
                                              action: 'mark_completed',
                                              reason: '人工核对原会话终态后补录回复并放行后续队列',
                                              replyText: relayReplyDraft.text.trim(),
                                            })
                                              .then(async () => {
                                                setRelayReplyDraft(null);
                                                pushToast('ok', `已补录 ${r.relayId} 回复并放行后续队列`);
                                                await Promise.all([refreshSnapshot(), loadRoomStudio(activeRoom.roomId, true)]);
                                              })
                                              .catch((e) => pushToast('err', e instanceof Error ? e.message : '补录失败'))
                                              .finally(() => setRelayActionBusy(null));
                                          }}
                                          className="px-2.5 py-0.5 rounded text-[11px] font-semibold cursor-pointer disabled:opacity-45"
                                          style={{ background: '#2da44e', color: '#fff' }}
                                        >
                                          确认补录并续队
                                        </button>
                                      </div>
                                    </div>
                                  )}
                                </div>
                              )}
                              {r.resolutionAudit && (
                                <div className="text-[10.5px]" style={{ color: 'var(--muted)' }}>
                                  核清审计：{r.resolutionAudit.resolvedLabel} ({r.resolutionAudit.action}) · {r.resolutionAudit.reason}
                                </div>
                              )}
                              {r.errorReason && (
                                <div
                                  className="rounded-xl px-3 py-2 text-[12px] leading-5 break-words"
                                  style={{
                                    background: r.status === 'timeout_needs_review' ? 'rgba(240,160,32,0.12)' : 'rgba(248,81,73,0.12)',
                                    color: r.status === 'timeout_needs_review' ? 'var(--appr)' : 'var(--fail)',
                                  }}
                                >
                                  {r.status === 'timeout_needs_review' ? '待核对原因：' : '失败原因：'}
                                  {r.errorReason}
                                </div>
                              )}
                              {r.status === 'failed' &&
                                r.targetTool === 'codex' &&
                                r.relayId &&
                                activeRoom &&
                                /SESSION_LOCKED|占用|写锁|缓存锁/i.test(r.errorReason ?? '') && (
                                  <div className="pt-0.5">
                                    <button
                                      type="button"
                                      data-testid={`dispatch-failed-release-codex-locks-${r.relayId}`}
                                      disabled={relayActionBusy === `codex-unlock:${r.relayId}`}
                                      onClick={() =>
                                        void handleReleaseCodexLocks({
                                          roomId: activeRoom.roomId,
                                          nodeId: r.targetNodeId,
                                          targetSessionId: r.targetSessionId,
                                          relayId: r.relayId,
                                          busyKey: `codex-unlock:${r.relayId}`,
                                          confirmMessage:
                                            '将先确认全部 Codex 对话均为闲置，再安全重启 Codex 桌面端释放静态写锁，并在空锁窗口自动重派本单。确认继续？',
                                        })
                                      }
                                      className="px-2.5 py-0.5 rounded-lg border text-[11px] font-semibold cursor-pointer hover:opacity-85 disabled:opacity-45"
                                      style={{ background: 'var(--panel-2)', borderColor: 'rgba(240,160,32,0.7)', color: 'var(--appr)' }}
                                    >
                                      {relayActionBusy === `codex-unlock:${r.relayId}` ? '释放锁并重试中…' : '重启 Codex 释放锁并重试'}
                                    </button>
                                  </div>
                                )}
                            </div>
                          );
                        }

                        if (t.meta?.cardType === 'transfer_card' && t.meta.transferCard) {
                          const tc = t.meta.transferCard;
                          const badgeMap: Record<
                            typeof tc.status,
                            { label: string; color: string; bg: string }
                          > = {
                            routed: { label: '已自动路由 · 已批准分工内', color: '#2da44e', bg: 'rgba(45,164,78,0.16)' },
                            pending_approval: { label: '待人类批准 · 新建/超范围任务', color: 'var(--appr)', bg: 'rgba(240,160,32,0.18)' },
                            approved_and_routed: { label: '人类已批准并路由', color: '#2da44e', bg: 'rgba(45,164,78,0.16)' },
                            rejected: { label: '已拒绝转交', color: 'var(--fail)', bg: 'rgba(248,81,73,0.15)' },
                          };
                          const st = badgeMap[tc.status];
                          return (
                            <div
                              key={t.turnId || idx}
                              data-turn-id={t.turnId}
                              data-testid={`transfer-card-${tc.transferId}`}
                              className="rounded-2xl border p-3.5 space-y-2 text-[12.5px]"
                              style={{
                                background: tc.status === 'pending_approval' ? 'rgba(240,160,32,0.06)' : 'var(--panel)',
                                borderColor: isHighlighted
                                  ? 'var(--accent)'
                                  : tc.status === 'pending_approval'
                                    ? 'rgba(240,160,32,0.48)'
                                    : 'var(--border)',
                              }}
                            >
                              <div className="flex items-center justify-between gap-2 flex-wrap">
                                <div className="flex items-center gap-2 flex-wrap min-w-0">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      activeRoom && copyRefText(`${activeRoom.roomId}#${t.turnId}`, `消息引用 ${shortId}`)
                                    }
                                    className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded font-mono text-[10.5px] font-semibold cursor-pointer hover:opacity-85"
                                    style={{ background: 'var(--panel-2)', color: 'var(--text)' }}
                                    title={activeRoom ? `复制 ${activeRoom.roomId}#${t.turnId}` : shortId}
                                  >
                                    <span>{shortId}</span>
                                    <Copy className="w-2.5 h-2.5 opacity-60" />
                                  </button>
                                  <span
                                    className="px-2 py-0.5 rounded-full text-[11px] font-semibold"
                                    style={{ background: st.bg, color: st.color }}
                                  >
                                    {st.label}
                                  </span>
                                  <span className="inline-flex items-center gap-1.5 font-medium" style={{ color: 'var(--text)' }}>
                                    <span>{tc.fromLabel}</span>
                                    <span style={{ color: 'var(--muted)' }}>→</span>
                                    {tc.toTool && <ToolBadge tool={tc.toTool} size="xs" />}
                                    <span>{tc.toLabel}</span>
                                  </span>
                                </div>
                                {tc.refLink && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      if (tc.refTurnId) jumpToTurn(tc.refTurnId);
                                      else copyRefText(tc.refLink!, '消息引用');
                                    }}
                                    className="font-mono text-[10.5px] px-1.5 py-0.5 rounded border cursor-pointer hover:opacity-85 shrink-0"
                                    style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--accent)' }}
                                    title="定位或复制引用消息"
                                  >
                                    引用 {tc.refShortId ?? tc.refLink}
                                  </button>
                                )}
                              </div>
                              <div className="text-[13px] font-medium break-words" style={{ color: 'var(--text)' }}>
                                {tc.summary}
                              </div>
                              <div
                                className="rounded-xl px-3 py-2 text-[12px] leading-6 whitespace-pre-wrap break-words"
                                style={{ background: 'var(--panel-2)', color: 'var(--text)' }}
                              >
                                {tc.instruction}
                              </div>
                              {tc.status === 'pending_approval' && activeRoom && (
                                <div className="pt-1 flex items-center justify-end gap-2">
                                  <button
                                    type="button"
                                    disabled={decidingTransferId === tc.transferId}
                                    onClick={() => {
                                      setDecidingTransferId(tc.transferId);
                                      void decideRoomTransfer(activeRoom.roomId, tc.transferId, { decision: 'reject' })
                                        .then(async () => {
                                          pushToast('info', '已拒绝该跨会话转交卡');
                                          await Promise.all([refreshSnapshot(), loadRoomStudio(activeRoom.roomId, true)]);
                                        })
                                        .catch((e) => pushToast('err', e instanceof Error ? e.message : '操作失败'))
                                        .finally(() => setDecidingTransferId(null));
                                    }}
                                    className="px-2.5 py-1 rounded-lg border text-[11.5px] cursor-pointer disabled:opacity-45"
                                    style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--fail)' }}
                                  >
                                    拒绝
                                  </button>
                                  <button
                                    type="button"
                                    disabled={decidingTransferId === tc.transferId}
                                    onClick={() => {
                                      setDecidingTransferId(tc.transferId);
                                      void decideRoomTransfer(activeRoom.roomId, tc.transferId, { decision: 'approve' })
                                        .then(async (res) => {
                                          pushToast(
                                            'ok',
                                            res.duplicate ? '该转交卡已批准，未重复路由' : `已批准并路由给 ${tc.toLabel}`
                                          );
                                          await Promise.all([refreshSnapshot(), loadRoomStudio(activeRoom.roomId, true)]);
                                        })
                                        .catch((e) => pushToast('err', e instanceof Error ? e.message : '操作失败'))
                                        .finally(() => setDecidingTransferId(null));
                                    }}
                                    className="px-3 py-1 rounded-lg text-[11.5px] font-semibold cursor-pointer disabled:opacity-45"
                                    style={{ background: '#2da44e', color: '#fff' }}
                                  >
                                    {decidingTransferId === tc.transferId ? '处理中…' : '批准转交'}
                                  </button>
                                </div>
                              )}
                            </div>
                          );
                        }

                        if (t.meta?.cardType === 'brain_reply' && t.meta.brainMeta) {
                          const bm = t.meta.brainMeta;
                          const triggerLabel =
                            bm.triggerKind === 'decision_execute' ? '执行已选方案' :
                            bm.triggerKind === 'decision_summary' ? '提炼取舍' :
                            bm.triggerKind === 'human_chat'
                              ? '回复你'
                              : bm.triggerKind === 'stop_loss_mediate'
                                ? '止损调解'
                                : '90s 停滞巡检';
                          const statusBadge =
                            bm.status === 'completed'
                              ? { label: '已处理', color: '#2da44e', bg: 'rgba(45,164,78,0.14)' }
                              : bm.status === 'failed'
                                ? { label: '异常', color: 'var(--fail)', bg: 'rgba(248,81,73,0.16)' }
                                : { label: '思考中…', color: 'var(--accent)', bg: 'rgba(88,166,255,0.16)' };
                          return (
                            <div
                              key={t.turnId || idx}
                              data-turn-id={t.turnId}
                              data-testid={`brain-reply-${bm.requestId}`}
                              className="rounded-2xl border p-3.5 space-y-2 text-[13px] transition"
                              style={{
                                background: 'linear-gradient(135deg, rgba(139,92,246,0.08), rgba(59,130,246,0.05))',
                                borderColor:
                                  bm.status === 'failed' ? 'rgba(248,81,73,0.5)' : 'rgba(139,92,246,0.42)',
                                boxShadow: isHighlighted ? '0 0 0 2px var(--accent)' : undefined,
                              }}
                            >
                              <div className="flex items-center justify-between gap-2 flex-wrap text-[11px]">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      activeRoom && copyRefText(`${activeRoom.roomId}#${t.turnId}`, `主脑消息引用 ${shortId}`)
                                    }
                                    className="font-mono px-1.5 py-0.5 rounded cursor-pointer hover:opacity-85"
                                    style={{ background: 'var(--panel-2)', color: 'var(--text)' }}
                                    title="点击复制精准消息引用"
                                  >
                                    {shortId}
                                  </button>
                                  <span className="font-semibold" style={{ color: '#8b5cf6' }}>
                                    🧠 主脑 · DSH Flash
                                  </span>
                                  <span
                                    className="px-1.5 py-0.5 rounded-full font-medium"
                                    style={{ background: 'rgba(139,92,246,0.14)', color: '#8b5cf6' }}
                                  >
                                    {triggerLabel}
                                  </span>
                                  <span
                                    className="px-1.5 py-0.5 rounded-full font-semibold inline-flex items-center gap-1"
                                    style={{ background: statusBadge.bg, color: statusBadge.color }}
                                  >
                                    {(bm.status === 'pending' || bm.status === 'claimed') && (
                                      <Loader2 className="w-3 h-3 animate-spin" />
                                    )}
                                    {statusBadge.label}
                                  </span>
                                  {bm.model && bm.model !== '0-token-watchdog' && (
                                    <span className="font-mono opacity-75" style={{ color: 'var(--muted)' }}>
                                      {bm.model}
                                    </span>
                                  )}
                                </div>
                                <span className="text-[10.5px]" style={{ color: 'var(--muted)' }}>
                                  {new Date(bm.updatedAt || t.ts).toLocaleTimeString('zh-CN', {
                                    hour: '2-digit',
                                    minute: '2-digit',
                                    second: '2-digit',
                                  })}
                                </span>
                              </div>
                              <div className="leading-6">
                                <MarkdownBody
                                  text={t.content}
                                  mediaContext={{
                                    nodeId: activeRoom?.participants.find((p) => Boolean(p.cwd))?.nodeId ?? 'local-win11',
                                    cwd: activeRoom?.participants.find((p) => Boolean(p.cwd))?.cwd,
                                  }}
                                />
                              </div>
                              {Array.isArray(bm.actions) && bm.actions.length > 0 && (
                                <div className="pt-1.5 border-t flex flex-wrap gap-1.5" style={{ borderColor: 'var(--border)' }}>
                                  {bm.actions.map((act, aIdx) => (
                                    <span
                                      key={`${act.type}-${aIdx}`}
                                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg text-[11px] font-medium"
                                      style={{
                                        background: act.ok ? 'rgba(45,164,78,0.14)' : 'rgba(248,81,73,0.14)',
                                        color: act.ok ? '#2da44e' : 'var(--fail)',
                                      }}
                                    >
                                      {act.ok ? '✓' : '✗'} {act.summary}
                                    </span>
                                  ))}
                                </div>
                              )}
                            </div>
                          );
                        }

                        if (t.meta?.cardType === 'exec_relay' && t.meta.execRelay) {
                          const er = t.meta.execRelay;
                          const retryTask = er.kind === 'plan_task' && !er.isReply && (er.status === 'failed' || er.status === 'cancelled')
                            ? roomStudio?.tasks.find(({ taskId }) => taskId === er.taskId)
                            : undefined;
                          const retryOwner = activeRoom?.participants.find(({ runId }) => runId === retryTask?.ownerRunId);
                          const retryPolicy = studioRelayRetryPolicy(er, retryTask, retryOwner);
                          const commandApproval = retryPolicy.commandApproval;
                          const relayRestore = sandboxRestoreReview(er);
                          const blockerRestore = sandboxRestoreReview(er.seatBlocker);
                          const relayStatusMeta: Record<
                            typeof er.status,
                            { label: string; color: string; bg: string }
                          > = {
                            queued: { label: '排队中', color: 'var(--appr)', bg: 'rgba(240,160,32,0.16)' },
                            dispatched: { label: '连接中', color: 'var(--accent)', bg: 'rgba(88,166,255,0.16)' },
                            accepted: { label: '真实已接单', color: '#2da44e', bg: 'rgba(45,164,78,0.16)' },
                            completed: { label: '已回群', color: '#2da44e', bg: 'rgba(45,164,78,0.16)' },
                            timeout_needs_review: { label: '投递待核对', color: 'var(--appr)', bg: 'rgba(240,160,32,0.18)' },
                            blocked_approval: { label: '待人拍板', color: 'var(--fail)', bg: 'rgba(248,81,73,0.16)' },
                            failed: { label: '投递失败', color: 'var(--fail)', bg: 'rgba(248,81,73,0.16)' },
                            cancelled: { label: '已撤销', color: 'var(--muted)', bg: 'var(--panel-2)' },
                          };
                          const st = relayStatusMeta[er.status] ?? {
                            label: er.status,
                            color: 'var(--muted)',
                            bg: 'var(--panel-2)',
                          };
                          const kindLabel =
                            er.kind === 'plan_task'
                              ? '计划派单'
                              : er.kind === 'mention_handoff'
                                ? '交件'
                                : er.kind === 'mention_review'
                                  ? '复核'
                                  : '群内 @协作';
                          return (
                            <div
                              key={t.turnId || idx}
                              data-turn-id={t.turnId}
                              data-testid={`exec-relay-${er.relayId}`}
                              className="rounded-2xl border p-3 space-y-1.5 text-[12.5px] transition"
                              style={{
                                background: 'var(--panel)',
                                borderColor:
                                  er.status === 'blocked_approval' || er.status === 'failed'
                                    ? 'rgba(248,81,73,0.55)'
                                    : er.status === 'queued' || er.status === 'timeout_needs_review'
                                      ? 'rgba(240,160,32,0.5)'
                                      : 'rgba(88,166,255,0.45)',
                                boxShadow: isHighlighted ? '0 0 0 2px var(--accent)' : undefined,
                              }}
                            >
                              <div className="flex items-center justify-between gap-2 flex-wrap text-[11px]">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      activeRoom && copyRefText(`${activeRoom.roomId}#${t.turnId}`, `协作消息引用 ${shortId}`)
                                    }
                                    className="font-mono px-1.5 py-0.5 rounded cursor-pointer hover:opacity-85"
                                    style={{ background: 'var(--panel-2)', color: 'var(--text)' }}
                                    title="点击复制精准消息引用"
                                  >
                                    {shortId}
                                  </button>
                                  <span
                                    className="px-1.5 py-0.5 rounded-full font-semibold"
                                    style={{ background: st.bg, color: st.color }}
                                  >
                                    {st.label}
                                  </span>
                                  <span className="font-medium" style={{ color: 'var(--text)' }}>
                                    {er.fromLabel} → @{er.toLabel}
                                  </span>
                                  <span
                                    className="px-1.5 py-0.5 rounded text-[10px]"
                                    style={{ background: 'var(--panel-2)', color: 'var(--muted)' }}
                                  >
                                    {kindLabel} · 接力 {er.roundDepth}/{er.maxDepth}
                                  </span>
                                  <span
                                    className="px-1.5 py-0.5 rounded text-[10px]"
                                    style={{ background: 'var(--panel-2)', color: 'var(--muted)' }}
                                    title="执行期协作投影到主群聊，但不污染讨论期共识投票"
                                  >
                                    不计讨论投票
                                  </span>
                                </div>
                                {er.taskId && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setStudioOpen(true);
                                      setFocusedStudioTaskId(er.taskId!);
                                    }}
                                    className="px-1.5 py-0.5 rounded border text-[10.5px] cursor-pointer hover:opacity-85"
                                    style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--accent)' }}
                                  >
                                    查看任务卡
                                  </button>
                                )}
                              </div>
                              {t.replyToTurnId && replyToShortId && (
                                <button
                                  type="button"
                                  onClick={() => jumpToTurn(t.replyToTurnId!)}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg border text-[11px] cursor-pointer hover:opacity-85"
                                  style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--accent)' }}
                                >
                                  <CornerUpLeft className="w-3 h-3 shrink-0" />
                                  <span>
                                    回挂 {replyToSpeakerLabel ?? '原消息'} 的 {replyToShortId}
                                  </span>
                                  {replyToExcerpt && <span className="opacity-75 truncate max-w-[260px]">「{replyToExcerpt}」</span>}
                                </button>
                              )}
                              <div className="text-[13px] leading-6 whitespace-pre-wrap break-words" style={{ color: 'var(--text)' }}>
                                {t.content}
                              </div>
                              {er.status === 'queued' && activeRoom && (
                                <div
                                  data-testid={`exec-relay-blocker-${er.relayId}`}
                                  className="rounded-xl border px-2.5 py-2 space-y-1.5 text-[11px]"
                                  style={{
                                    background:
                                      er.seatBlocker?.status === 'timeout_needs_review'
                                        ? 'rgba(248,81,73,0.08)'
                                        : 'rgba(240,160,32,0.07)',
                                    borderColor:
                                      er.seatBlocker?.status === 'timeout_needs_review'
                                        ? 'rgba(248,81,73,0.45)'
                                        : 'rgba(240,160,32,0.4)',
                                    color: er.seatBlocker?.status === 'timeout_needs_review' ? 'var(--fail)' : 'var(--appr)',
                                  }}
                                >
                                  <div className="font-medium">
                                    {er.seatBlocker
                                      ? er.seatBlocker.status === 'timeout_needs_review'
                                        ? `被${er.seatBlocker.roomId !== activeRoom.roomId ? `旧群「${er.seatBlocker.roomTopic || er.seatBlocker.roomId}」` : '同席位'}的待核对旧单 ${er.seatBlocker.relayId} 锁席阻塞，核清旧锁后自动放行`
                                        : `同原会话前序单 ${er.seatBlocker.relayId} 处理中（${er.seatBlocker.roomId !== activeRoom.roomId ? `来自群「${er.seatBlocker.roomTopic || er.seatBlocker.roomId}」` : '本群'}），空闲后自动投递`
                                      : '排队等待目标原会话空闲后单次投递'}
                                  </div>
                                  {er.seatBlocker && (er.seatBlocker.reconciliation?.reason || er.seatBlocker.errorReason) && (
                                    <div style={{ color: 'var(--text)' }}>
                                      阻塞说明：{er.seatBlocker.reconciliation?.reason || er.seatBlocker.errorReason}
                                    </div>
                                  )}
                                  {blockerRestore.checkbox}
                                  {relayRestore.checkbox}
                                  <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
                                    {er.seatBlocker && er.seatBlocker.roomId !== activeRoom.roomId && (
                                      <button
                                        type="button"
                                        data-testid={`relay-jump-blocker-btn-${er.relayId}`}
                                        onClick={() => setActive({ kind: 'room', roomId: er.seatBlocker!.roomId })}
                                        className="px-2 py-0.5 rounded-lg border text-[11px] font-medium cursor-pointer hover:opacity-85"
                                        style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--accent)' }}
                                      >
                                        去阻塞群查看
                                      </button>
                                    )}
                                    {er.seatBlocker?.status === 'timeout_needs_review' && (
                                      <button
                                        type="button"
                                        data-testid={`relay-unblock-seat-btn-${er.relayId}`}
                                        disabled={blockerRestore.blocked || relayActionBusy === `unblock:${er.seatBlocker.relayId}`}
                                        onClick={() => {
                                          const blk = er.seatBlocker!;
                                          setRelayActionBusy(`unblock:${blk.relayId}`);
                                          void blockerRestore.resolve(blk.roomId, blk.relayId, {
                                            action: 'mark_failed',
                                            reason: blk.reconciliation?.reason || '跨群核清历史待核对锁席并放行当前队列（不重发旧单）',
                                          })
                                            .then(async () => {
                                              pushToast('ok', `已核清锁席旧单 ${blk.relayId}，正在自动放行后续排队`);
                                              await Promise.all([refreshSnapshot(), loadRoomStudio(activeRoom.roomId, true)]);
                                            })
                                            .catch((e) => pushToast('err', e instanceof Error ? e.message : '核清旧锁失败'))
                                            .finally(() => setRelayActionBusy(null));
                                        }}
                                        className="px-2 py-0.5 rounded-lg text-[11px] font-semibold cursor-pointer hover:opacity-90 disabled:opacity-45"
                                        style={{ background: 'var(--appr)', color: '#fff' }}
                                      >
                                        {relayActionBusy === `unblock:${er.seatBlocker.relayId}` ? '核清中…' : '核清旧锁并立即放行'}
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      data-testid={`relay-cancel-queued-btn-${er.relayId}`}
                                      disabled={relayRestore.blocked || relayActionBusy === `cancel:${er.relayId}`}
                                      onClick={() => {
                                        setRelayActionBusy(`cancel:${er.relayId}`);
                                        void relayRestore.resolve(activeRoom.roomId, er.relayId, {
                                          action: 'mark_cancelled',
                                          reason: '操作者手动撤销排队中的派单',
                                        })
                                          .then(async () => {
                                            pushToast('ok', `已撤销排队单 ${er.relayId}`);
                                            await Promise.all([refreshSnapshot(), loadRoomStudio(activeRoom.roomId, true)]);
                                          })
                                          .catch((e) => pushToast('err', e instanceof Error ? e.message : '撤销失败'))
                                          .finally(() => setRelayActionBusy(null));
                                      }}
                                      className="px-2 py-0.5 rounded-lg border text-[11px] cursor-pointer hover:opacity-85 disabled:opacity-45"
                                      style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--muted)' }}
                                    >
                                      {relayActionBusy === `cancel:${er.relayId}` ? '撤销中…' : '撤销排队'}
                                    </button>
                                  </div>
                                </div>
                              )}
                              {er.status === 'timeout_needs_review' && activeRoom && (
                                <div
                                  data-testid={`exec-relay-needs-review-${er.relayId}`}
                                  className="rounded-xl border px-2.5 py-2 space-y-1.5 text-[11px]"
                                  style={{ background: 'rgba(240,160,32,0.08)', borderColor: 'rgba(240,160,32,0.45)', color: 'var(--appr)' }}
                                >
                                  <div className="font-medium">
                                    保留原请求号 {er.relayId}，已锁席暂停该会话后续队列（结果不明严禁自动重发，其他席位照常推进）
                                  </div>
                                  {er.reconciliation && (
                                    <div className="text-[11px]" style={{ color: 'var(--text)' }}>
                                      原会话只读对账 ({er.reconciliation.probeStatus})：{er.reconciliation.reason}
                                    </div>
                                  )}
                                  {relayRestore.checkbox}
                                  <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
                                    <button
                                      type="button"
                                      data-testid={`relay-reconcile-btn-${er.relayId}`}
                                      disabled={relayActionBusy === `reconcile:${er.relayId}`}
                                      onClick={() => {
                                        setRelayActionBusy(`reconcile:${er.relayId}`);
                                        void reconcileRoomRelay(activeRoom.roomId, er.relayId)
                                          .then(async (res) => {
                                            if (res.autoCompleted) {
                                              pushToast('ok', `已核实原会话完成并补录回群，后续排队已自动放行`);
                                            } else {
                                              pushToast('info', `只读对账结论 (${res.probe?.probeStatus ?? 'unknown'})：${res.probe?.reason ?? '无变化'}`);
                                            }
                                            await Promise.all([refreshSnapshot(), loadRoomStudio(activeRoom.roomId, true)]);
                                          })
                                          .catch((e) => pushToast('err', e instanceof Error ? e.message : '只读对账失败'))
                                          .finally(() => setRelayActionBusy(null));
                                      }}
                                      className="px-2 py-0.5 rounded-lg border text-[11px] font-medium cursor-pointer hover:opacity-85 disabled:opacity-45"
                                      style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--accent)' }}
                                    >
                                      {relayActionBusy === `reconcile:${er.relayId}` ? '对账中…' : '只读对账原会话'}
                                    </button>
                                    <button
                                      type="button"
                                      data-testid={`relay-resolve-fail-btn-${er.relayId}`}
                                      disabled={relayRestore.blocked || relayActionBusy === `fail:${er.relayId}`}
                                      onClick={() => {
                                        setRelayActionBusy(`fail:${er.relayId}`);
                                        const reason =
                                          er.reconciliation?.reason ||
                                          '人工核对原会话确认中断/未完成，保留原失败记录不重发旧单并放行后续队列';
                                        void relayRestore.resolve(activeRoom.roomId, er.relayId, {
                                          action: 'mark_failed',
                                          reason,
                                        })
                                          .then(async () => {
                                            pushToast('ok', `已按失败/中断核清 ${er.relayId}（保留审计、不重发旧单），已放行该席位后续队列`);
                                            await Promise.all([refreshSnapshot(), loadRoomStudio(activeRoom.roomId, true)]);
                                          })
                                          .catch((e) => pushToast('err', e instanceof Error ? e.message : '核清失败'))
                                          .finally(() => setRelayActionBusy(null));
                                      }}
                                      className="px-2 py-0.5 rounded-lg text-[11px] font-semibold cursor-pointer hover:opacity-90 disabled:opacity-45"
                                      style={{ background: 'var(--appr)', color: '#fff' }}
                                    >
                                      {relayActionBusy === `fail:${er.relayId}` ? '核清中…' : '按中断核清并续队'}
                                    </button>
                                    <button
                                      type="button"
                                      data-testid={`relay-resolve-complete-toggle-${er.relayId}`}
                                      onClick={() =>
                                        setRelayReplyDraft((prev) =>
                                          prev?.relayId === er.relayId
                                            ? null
                                            : { relayId: er.relayId, text: er.reconciliation?.reply ?? '' }
                                        )
                                      }
                                      className="px-2 py-0.5 rounded-lg border text-[11px] cursor-pointer hover:opacity-85"
                                      style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: '#2da44e' }}
                                    >
                                      补录终态回复并续队
                                    </button>
                                    {er.toTool === 'codex' && (
                                      <button
                                        type="button"
                                        data-testid={`exec-release-codex-locks-${er.relayId}`}
                                        disabled={relayActionBusy === `codex-unlock:${er.relayId}`}
                                        onClick={() =>
                                          void handleReleaseCodexLocks({
                                            roomId: activeRoom.roomId,
                                            relayId: er.relayId,
                                            busyKey: `codex-unlock:${er.relayId}`,
                                            confirmMessage:
                                              '将先确认全部 Codex 对话均为闲置，再安全重启 Codex 桌面端释放静态写锁，并在重开前的空锁窗口自动核清重试本单。确认继续？',
                                          })
                                        }
                                        className="px-2 py-0.5 rounded-lg border text-[11px] font-semibold cursor-pointer hover:opacity-85 disabled:opacity-45"
                                        style={{ background: 'var(--panel)', borderColor: 'rgba(240,160,32,0.7)', color: 'var(--appr)' }}
                                      >
                                        {relayActionBusy === `codex-unlock:${er.relayId}` ? '释放锁并重试中…' : '重启 Codex 释放锁并重试'}
                                      </button>
                                    )}
                                  </div>
                                  {relayReplyDraft?.relayId === er.relayId && (
                                    <div className="pt-1 space-y-1">
                                      <textarea
                                        rows={2}
                                        value={relayReplyDraft.text}
                                        onChange={(e) => setRelayReplyDraft({ relayId: er.relayId, text: e.target.value })}
                                        placeholder="粘贴已核实的原会话回复正文，确认后补录回群并放行后续队列"
                                        className="w-full rounded-lg border px-2 py-1 text-[11.5px] outline-none"
                                        style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                                      />
                                      <div className="flex justify-end gap-1.5">
                                        <button
                                          type="button"
                                          onClick={() => setRelayReplyDraft(null)}
                                          className="px-2 py-0.5 rounded border text-[11px] cursor-pointer"
                                          style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--muted)' }}
                                        >
                                          取消
                                        </button>
                                        <button
                                          type="button"
                                          data-testid={`relay-resolve-complete-submit-${er.relayId}`}
                                          disabled={relayRestore.blocked || !relayReplyDraft.text.trim() || relayActionBusy === `complete:${er.relayId}`}
                                          onClick={() => {
                                            setRelayActionBusy(`complete:${er.relayId}`);
                                            void relayRestore.resolve(activeRoom.roomId, er.relayId, {
                                              action: 'mark_completed',
                                              reason: '人工核对原会话终态后补录回复并放行后续队列',
                                              replyText: relayReplyDraft.text.trim(),
                                            })
                                              .then(async () => {
                                                setRelayReplyDraft(null);
                                                pushToast('ok', `已补录 ${er.relayId} 回复并放行后续队列`);
                                                await Promise.all([refreshSnapshot(), loadRoomStudio(activeRoom.roomId, true)]);
                                              })
                                              .catch((e) => pushToast('err', e instanceof Error ? e.message : '补录失败'))
                                              .finally(() => setRelayActionBusy(null));
                                          }}
                                          className="px-2.5 py-0.5 rounded text-[11px] font-semibold cursor-pointer disabled:opacity-45"
                                          style={{ background: '#2da44e', color: '#fff' }}
                                        >
                                          确认补录并续队
                                        </button>
                                      </div>
                                    </div>
                                  )}
                                </div>
                              )}
                              {er.resolutionAudit && (
                                <div className="text-[10.5px]" style={{ color: 'var(--muted)' }}>
                                  核清审计：{er.resolutionAudit.resolvedLabel} ({er.resolutionAudit.action}) · {er.resolutionAudit.reason}
                                </div>
                              )}
                              {er.errorReason && (
                                <div
                                  className="text-[11px]"
                                  style={{ color: er.status === 'timeout_needs_review' ? 'var(--appr)' : 'var(--fail)' }}
                                >
                                  状态说明：{er.errorReason}
                                </div>
                              )}
                              {(er.status === 'failed' || er.status === 'cancelled') && !er.isReply && activeRoom && !topicExtras?.topicWithdrawn && (
                                <div className="pt-1 space-y-2">
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <button
                                      type="button"
                                      data-testid={`relay-retry-btn-${er.relayId}`}
                                      disabled={Boolean(retryPolicy.blockReason || relayActionBusy)}
                                      onClick={() => {
                                        setRelayActionBusy(`retry:${er.relayId}`);
                                        void retryRoomRelay(activeRoom.roomId, er.relayId)
                                          .then(async (res) => {
                                            pushToast('ok', `已保留旧记录并以新批次重新派发 (${res.relay?.relayId ?? '已入队'})`);
                                            await Promise.all([refreshSnapshot(), loadRoomStudio(activeRoom.roomId, true)]);
                                          })
                                          .catch((e) => pushToast('err', e instanceof Error ? e.message : '新批次重派失败'))
                                          .finally(() => setRelayActionBusy(null));
                                      }}
                                      className="px-2.5 py-0.5 rounded-lg border text-[11px] font-medium cursor-pointer hover:opacity-85 disabled:opacity-45"
                                      style={{ background: 'var(--panel-2)', borderColor: 'var(--accent)', color: 'var(--accent)' }}
                                    >
                                      {relayActionBusy === `retry:${er.relayId}` ? '正在重派…' : '以新批次重新派发（保留失败记录）'}
                                    </button>
                                    {er.status === 'failed' &&
                                      er.toTool === 'codex' &&
                                      /SESSION_LOCKED|占用|写锁|缓存锁/i.test(er.errorReason ?? '') && (
                                        <button
                                          type="button"
                                          data-testid={`exec-failed-release-codex-locks-${er.relayId}`}
                                          disabled={Boolean(relayActionBusy)}
                                          onClick={() =>
                                            void handleReleaseCodexLocks({
                                              roomId: activeRoom.roomId,
                                              relayId: er.relayId,
                                              busyKey: `codex-unlock:${er.relayId}`,
                                              confirmMessage:
                                                '将先确认全部 Codex 对话均为闲置，再安全重启 Codex 桌面端释放静态写锁，并在空锁窗口自动重派本单。确认继续？',
                                            })
                                          }
                                          className="px-2.5 py-0.5 rounded-lg border text-[11px] font-semibold cursor-pointer hover:opacity-85 disabled:opacity-45"
                                          style={{ background: 'var(--panel-2)', borderColor: 'rgba(240,160,32,0.7)', color: 'var(--appr)' }}
                                        >
                                          {relayActionBusy === `codex-unlock:${er.relayId}` ? '释放锁并重试中…' : '重启 Codex 释放锁并重试'}
                                        </button>
                                      )}
                                  </div>
                                  {retryPolicy.blockReason && (
                                    <p data-testid={`relay-retry-block-${er.relayId}`} style={{ color: 'var(--appr)' }}>
                                      {retryPolicy.blockReason}
                                    </p>
                                  )}
                                  {commandApproval && (
                                    <StudioCommandApprovalDetails
                                      approval={commandApproval}
                                      testId={{
                                        review: `relay-command-scope-review-${er.relayId}`,
                                        confirm: `relay-command-scope-confirm-${er.relayId}`,
                                      }}
                                      buttonLabel="确认允许沙箱内命令并新批次重派"
                                      busy={relayActionBusy === `retry-scope:${er.relayId}`}
                                      disabled={Boolean(relayActionBusy)}
                                      onConfirm={() => {
                                        setRelayActionBusy(`retry-scope:${er.relayId}`);
                                        void retryRoomRelay(activeRoom.roomId, er.relayId, { commandScopeApproval: commandApproval.confirmation })
                                          .then(async (res) => {
                                            pushToast('ok', `已批准当前任务权限并以新批次入队（${res.relay?.relayId ?? '待投递'}），原失败记录已保留`);
                                            await Promise.all([refreshSnapshot(), loadRoomStudio(activeRoom.roomId, true)]);
                                          })
                                          .catch((e) => pushToast('err', e instanceof Error ? e.message : '确认授权并重派失败'))
                                          .finally(() => setRelayActionBusy(null));
                                      }}
                                    />
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        }

                        if (isHuman) {
                          return (
                            <div
                              key={t.turnId || idx}
                              data-turn-id={t.turnId}
                              className="flex flex-col items-end rounded-xl p-1 transition"
                              style={{
                                boxShadow: isHighlighted ? '0 0 0 2px var(--accent)' : undefined,
                              }}
                            >
                              <div className="flex items-center gap-2 text-[11px] mb-1 px-1" style={{ color: 'var(--muted)' }}>
                                <button
                                  type="button"
                                  data-testid={`copy-turn-ref-${shortId}`}
                                  onClick={() =>
                                    activeRoom && copyRefText(`${activeRoom.roomId}#${t.turnId}`, `消息引用 ${shortId}`)
                                  }
                                  className="inline-flex items-center gap-0.5 font-mono hover:underline cursor-pointer"
                                  style={{ color: 'var(--text)' }}
                                  title={activeRoom ? `点击一键复制精准引用 ${activeRoom.roomId}#${t.turnId}` : shortId}
                                >
                                  <span>{shortId}</span>
                                  <Copy className="w-2.5 h-2.5 opacity-60" />
                                </button>
                                <span>第 {t.round} 轮 · {t.speakerLabel}</span>
                                <button
                                  type="button"
                                  onClick={setReplyToThis}
                                  className="inline-flex items-center gap-0.5 hover:underline cursor-pointer"
                                  style={{ color: 'var(--accent)' }}
                                >
                                  <CornerUpLeft className="w-3 h-3" />
                                  回复
                                </button>
                              </div>
                              {t.replyToTurnId && replyToShortId && (
                                <button
                                  type="button"
                                  onClick={() => jumpToTurn(t.replyToTurnId!)}
                                  className="mb-1 max-w-[78%] text-left px-2.5 py-1 rounded-lg border text-[11px] cursor-pointer hover:opacity-85 break-words"
                                  style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--muted)' }}
                                >
                                  <span className="font-medium" style={{ color: 'var(--accent)' }}>
                                    {t.speakerLabel} 回复 {replyToSpeakerLabel ?? '成员'} 的 {replyToShortId}
                                  </span>
                                  {replyToExcerpt && <span className="ml-1.5 opacity-85">「{replyToExcerpt}」</span>}
                                </button>
                              )}
                              <div
                                className="max-w-[78%] rounded-2xl px-4 py-3 text-[14px] leading-[1.7] whitespace-pre-wrap break-words"
                                style={{ background: 'var(--user-bubble)', color: 'var(--user-bubble-text)' }}
                              >
                                {t.content}
                              </div>
                            </div>
                          );
                        }

                        const turnMeta = t.meta;
                        const participant = pIdx >= 0 ? activeRoom?.participants[pIdx] : undefined;
                        const targetTool = turnMeta?.tool ?? participant?.tool;
                        const targetSessionId = turnMeta?.sessionId ?? participant?.actualSessionId ?? participant?.sessionId;
                        const hasTrace = Boolean(turnMeta?.thoughts || (turnMeta?.tools && turnMeta.tools.length > 0));
                        const traceKey = t.turnId || `${idx}`;
                        const traceOpen = expandedTurnMeta.has(traceKey);
                        const toggleTrace = () => {
                          setExpandedTurnMeta((prev) => {
                            const next = new Set(prev);
                            if (next.has(traceKey)) next.delete(traceKey);
                            else next.add(traceKey);
                            return next;
                          });
                        };

                        return (
                          <div
                            key={traceKey}
                            data-turn-id={t.turnId}
                            className="space-y-1.5 rounded-xl p-2 -mx-2 transition"
                            style={{
                              background: isHighlighted ? 'rgba(88,166,255,0.09)' : 'transparent',
                              boxShadow: isHighlighted ? '0 0 0 2px rgba(88,166,255,0.55)' : undefined,
                            }}
                          >
                            <div className="flex items-center gap-2 flex-wrap text-[12px]" style={{ color: 'var(--muted)' }}>
                              <button
                                type="button"
                                data-testid={`copy-turn-ref-${shortId}`}
                                onClick={() =>
                                  activeRoom && copyRefText(`${activeRoom.roomId}#${t.turnId}`, `消息引用 ${shortId}`)
                                }
                                className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded font-mono text-[10.5px] font-semibold cursor-pointer hover:opacity-85"
                                style={{ background: 'var(--panel-2)', color: 'var(--text)' }}
                                title={
                                  activeRoom
                                    ? `点击一键复制精准引用：${activeRoom.roomId}#${t.turnId}`
                                    : shortId
                                }
                              >
                                <span>{shortId}</span>
                                <Copy className="w-2.5 h-2.5 opacity-60" />
                              </button>
                              {roomDiagnosticsOpen && <span className="text-[11px]">第 {t.round} 轮 ·</span>}
                              {targetTool && <ToolBadge tool={targetTool} size="xs" />}
                              <span className="font-semibold" style={{ color: memberColor }}>
                                {displaySpeaker}
                              </span>
                              {(() => {
                                const rm = getTacticalRoleMeta(participant?.tacticalRole);
                                if (!rm || rm.id === 'general') return null;
                                return (
                                  <span
                                    className="px-1.5 py-0.2 rounded-full text-[10.5px] font-medium"
                                    style={{ background: rm.bgColor, color: rm.color }}
                                    title={rm.summary}
                                  >
                                    {rm.emoji} {rm.shortLabel}
                                  </span>
                                );
                              })()}
                              {turnMeta?.staleVote && (
                                <span
                                  className="px-1.5 py-0.5 rounded-full text-[10.5px]"
                                  style={{ background: 'rgba(139,148,158,0.18)', color: 'var(--muted)' }}
                                >
                                  旧版 V{turnMeta.proposalVersion ?? 1} 迟到票（已作废）
                                </span>
                              )}
                              {turnMeta?.voteAction === 'withdraw' ? (
                                <span
                                  className="px-1.5 py-0.5 rounded-full text-[10.5px]"
                                  style={{ background: 'rgba(240,160,32,0.18)', color: 'var(--appr)' }}
                                >
                                  ↩ 已撤回同意
                                </span>
                              ) : (
                                <span
                                  className="px-1.5 py-0.5 rounded-full text-[10.5px]"
                                  style={{
                                    background: 'var(--panel-2)',
                                    color: t.signal === 'AGREE' ? 'var(--run)' : t.signal === 'ESCALATE' ? 'var(--appr)' : 'var(--muted)',
                                  }}
                                >
                                  {t.signal === 'AGREE' ? '✓ 同意' : t.signal === 'ESCALATE' ? '⚡ 待拍板' : '💬 讨论中'}
                                </span>
                              )}
                              {(() => {
                                const actualList =
                                  Array.isArray(turnMeta?.models) && turnMeta.models.length > 0
                                    ? turnMeta.models
                                    : turnMeta?.model
                                      ? [turnMeta.model]
                                      : [];
                                const actualLabel = actualList.length > 0
                                  ? actualList.map((model) => model === 'unknown' ? '未回报' : model).join(' → ')
                                  : '未回报';
                                const selectedModel = turnMeta?.selectedModel;
                                const selectedEffort = turnMeta?.selectedReasoningEffort;
                                const actualEffort = turnMeta?.reasoningEffort;
                                if (!targetTool && !participant && !selectedModel && !selectedEffort && !actualEffort && actualList.length === 0) return null;
                                return (
                                  <span className="inline-flex items-center gap-1 flex-wrap">
                                    {selectedModel || selectedEffort ? (
                                      <span
                                        className="px-1.5 py-0.5 rounded text-[10.5px]"
                                        style={{ background: 'var(--panel-2)', color: 'var(--muted)' }}
                                        title="本轮请求的模型和推理强度"
                                      >
                                        {selectedModel ? `所选 ${selectedModel}` : null}
                                        {selectedModel && selectedEffort ? ' · ' : null}
                                        {selectedEffort ? `请求推理强度 ${selectedEffort}` : null}
                                      </span>
                                    ) : null}
                                    <span
                                      className="px-1.5 py-0.5 rounded text-[10.5px]"
                                      style={{
                                        background:
                                          actualLabel === '未回报'
                                            ? 'rgba(139,148,158,0.18)'
                                            : turnMeta?.mixed
                                              ? 'rgba(139,92,246,0.16)'
                                              : 'var(--panel-2)',
                                        color:
                                          actualLabel === '未回报'
                                            ? 'var(--muted)'
                                            : turnMeta?.mixed
                                              ? '#8b5cf6'
                                              : 'var(--text)',
                                      }}
                                      title={`本轮实际执行模型（来源 ${turnMeta?.modelSource ?? 'unknown'}）`}
                                    >
                                      实际 {actualLabel}
                                      {turnMeta?.mixed ? ' · 混用回合' : ''}
                                      {actualEffort ? ` · 推理强度 ${actualEffort}` : ''}
                                    </span>
                                  </span>
                                );
                              })()}
                              {turnMeta?.nativeDesktopDirect === true ? (
                                <span
                                  className="px-1.5 py-0.5 rounded-full text-[10.5px]"
                                  style={{ background: 'rgba(63,185,80,0.18)', color: 'var(--run)' }}
                                  title="由官方桌面端正式原对话通过共享对讲室 MCP 直接发出"
                                >
                                  桌面原对话直连
                                </span>
                              ) : turnMeta?.resumedOriginal === true ? (
                                <span
                                  className="px-1.5 py-0.5 rounded-full text-[10.5px]"
                                  style={{ background: 'rgba(63,185,80,0.15)', color: 'var(--run)' }}
                                  title="已核对会话 ID 与本轮新回复，确认写回原对话"
                                >
                                  已写回原对话
                                </span>
                              ) : null}
                              {turnMeta?.resumedOriginal === false && (
                                <span
                                  className="px-1.5 py-0.5 rounded-full text-[10.5px]"
                                  style={{ background: 'rgba(240,160,32,0.16)', color: 'var(--appr)' }}
                                  title={turnMeta.fallbackReason || '已用相同模型启动工作台分支会话'}
                                >
                                  分支续聊
                                </span>
                              )}
                              {typeof turnMeta?.durationMs === 'number' && turnMeta.durationMs > 0 && (
                                <span className="text-[10.5px] opacity-70">
                                  {(turnMeta.durationMs / 1000).toFixed(1)}s
                                </span>
                              )}
                              <button
                                type="button"
                                data-testid={`reply-turn-${shortId}`}
                                onClick={setReplyToThis}
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10.5px] cursor-pointer hover:opacity-90"
                                style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                                title={`引用回复 ${displaySpeaker} 的 ${shortId}`}
                              >
                                <CornerUpLeft className="w-3 h-3" />
                                <span>回复</span>
                              </button>
                              {targetTool && targetSessionId && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setArtifactOpen(false);
                                    setFollowRoomSpeaker(false);
                                    setSplitTarget({ nodeId: t.nodeId, tool: targetTool, sessionId: targetSessionId });
                                  }}
                                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10.5px] cursor-pointer hover:opacity-90"
                                  style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--accent)' }}
                                  title={`在右屏直接查看该轮所在的真实对话 (${targetSessionId.slice(0, 8)})`}
                                >
                                  <Columns2 className="w-3 h-3" />
                                  <span>看实际对话</span>
                                </button>
                              )}
                            </div>

                            {/* 回复引用条：点击平滑跳回原话并高亮（若折叠先展开） */}
                            {t.replyToTurnId && replyToShortId && (
                              <button
                                type="button"
                                data-testid={`jump-reply-${t.turnId}`}
                                onClick={() => jumpToTurn(t.replyToTurnId!)}
                                className="ml-4 inline-flex items-center gap-1.5 max-w-[92%] text-left px-2.5 py-1 rounded-lg border text-[11.5px] cursor-pointer hover:opacity-90 break-words"
                                style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--muted)' }}
                              >
                                <CornerUpLeft className="w-3 h-3 shrink-0" style={{ color: 'var(--accent)' }} />
                                <span className="font-medium shrink-0" style={{ color: 'var(--accent)' }}>
                                  {displaySpeaker} 回复 {replyToSpeakerLabel ?? '成员'} 的 {replyToShortId}
                                </span>
                                {replyToExcerpt && <span className="truncate opacity-85">「{replyToExcerpt}」</span>}
                              </button>
                            )}

                      {/* 热交接诚实原因提示（仅在非原对话直连时低调展示） */}
                      {turnMeta?.resumedOriginal === false && turnMeta.fallbackReason && (
                        <div
                          className="ml-4 px-2.5 py-1 rounded-lg text-[11px] leading-4"
                          style={{ background: 'rgba(240,160,32,0.1)', color: 'var(--appr)' }}
                        >
                          {turnMeta.fallbackReason}
                        </div>
                      )}

                      {/* 实际交互流程与思考过程（默认紧凑单行，点击展开看思考正文与每步工具/命令调用） */}
                      {hasTrace && (
                        <div className="ml-4">
                          <button
                            type="button"
                            onClick={toggleTrace}
                            className="inline-flex items-center gap-1.5 text-[11.5px] px-2 py-0.5 rounded-lg cursor-pointer hover:opacity-85 transition"
                            style={{ background: 'var(--panel-2)', color: 'var(--muted)' }}
                          >
                            {traceOpen ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                            <Terminal className="w-3 h-3 opacity-80" />
                            <span>
                              {[
                                turnMeta?.thoughts ? '已思考' : '',
                                turnMeta?.tools && turnMeta.tools.length > 0 ? `执行了 ${turnMeta.tools.length} 步工具调用` : '',
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                            </span>
                          </button>
                          {traceOpen && (
                            <div
                              className="mt-1.5 rounded-xl border p-3 space-y-2.5 text-[12px]"
                              style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
                            >
                              {turnMeta?.tools && turnMeta.tools.length > 0 && (
                                <div className="space-y-1.5">
                                  <div className="text-[11px] font-medium" style={{ color: 'var(--muted)' }}>
                                    工具与交互步骤
                                  </div>
                                  <div className="space-y-1">
                                    {turnMeta.tools.map((tool, ti) => (
                                      <div
                                        key={ti}
                                        className="rounded-lg px-2.5 py-1.5 text-[11.5px] space-y-1"
                                        style={{ background: 'var(--panel-2)' }}
                                      >
                                        <div className="flex items-center gap-1.5 flex-wrap">
                                          <span
                                            className="w-1.5 h-1.5 rounded-full shrink-0"
                                            style={{ background: tool.ok === false ? 'var(--fail)' : 'var(--run)' }}
                                          />
                                          <span className="font-medium" style={{ color: 'var(--text)' }}>
                                            {tool.name}
                                          </span>
                                          <span className="break-all" style={{ color: 'var(--muted)' }}>
                                            {tool.summary}
                                          </span>
                                        </div>
                                        {tool.detail && (
                                          <pre
                                            className="text-[11px] whitespace-pre-wrap break-all opacity-80 pl-3 max-h-32 overflow-y-auto"
                                            style={{ color: 'var(--muted)' }}
                                          >
                                            {tool.detail}
                                          </pre>
                                        )}
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              )}
                              {turnMeta?.thoughts && (
                                <div className="space-y-1">
                                  <div className="text-[11px] font-medium" style={{ color: 'var(--muted)' }}>
                                    思考过程
                                  </div>
                                  <div
                                    className="text-[12px] leading-5 whitespace-pre-wrap break-words max-h-56 overflow-y-auto"
                                    style={{ color: 'var(--muted)' }}
                                  >
                                    {turnMeta.thoughts}
                                  </div>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      )}

                      <div className="pl-4 text-[14px] leading-[1.75] break-words" style={{ color: 'var(--text)' }}>
                        <MarkdownBody
                          text={t.content}
                          mediaContext={{
                            nodeId:
                              activeRoom?.participants.find((p) => p.runId === t.speakerRunId)?.nodeId ??
                              (t.nodeId && t.nodeId !== 'hub' && t.nodeId !== 'system' ? t.nodeId : 'local-win11'),
                            cwd:
                              activeRoom?.participants.find((p) => p.runId === t.speakerRunId)?.cwd ??
                              activeRoom?.participants.find((p) => Boolean(p.cwd))?.cwd,
                          }}
                        />
                      </div>
                    </div>
                  );
                })}
                    </>
                  );
                })()}

                {activeRoom?.status === 'active' && activeSpeaker && (() => {
                  const live = liveRoomTrace[activeRoom.roomId];
                  if (activeSpeaker.tool === 'workbuddy') {
                    const stRoom = wbTurnState && wbTurnState.roomId === activeRoom.roomId ? wbTurnState : null;
                    const req = stRoom?.activeRequest ?? null;
                    const ui = describeWbTurnUiState(
                      req,
                      stRoom?.legacyState?.status === 'needs_review',
                      stRoom?.legacyState?.reason
                    );
                    const wakeSnippet = req ? buildWbWakePrompt(activeRoom.roomId, req) : '';
                    return (
                      <div
                        data-testid="room-wb-waiting-banner"
                        className="flex items-center justify-between gap-2 flex-wrap px-3 py-2 rounded-xl border text-[12px]"
                        style={{
                          background:
                            ui.tone === 'ok'
                              ? 'rgba(45,164,78,0.08)'
                              : ui.tone === 'warn'
                                ? 'rgba(240,160,32,0.1)'
                                : 'rgba(139,92,246,0.08)',
                          borderColor:
                            ui.tone === 'ok'
                              ? 'rgba(45,164,78,0.45)'
                              : ui.tone === 'warn'
                                ? 'rgba(240,160,32,0.5)'
                                : 'rgba(139,92,246,0.4)',
                          color: 'var(--text)',
                        }}
                      >
                        <div className="flex items-center gap-2 min-w-0 flex-1 flex-wrap">
                          {ui.spinning && (
                            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" style={{ color: '#8b5cf6' }} />
                          )}
                          <ToolBadge tool="workbuddy" size="xs" />
                          <span className="font-medium">{activeSpeaker.roleLabel}</span>
                          <span
                            className="px-1.5 py-0.5 rounded-full text-[10.5px] font-semibold shrink-0"
                            style={{
                              background:
                                ui.tone === 'ok'
                                  ? 'rgba(45,164,78,0.16)'
                                  : ui.tone === 'accent'
                                    ? 'rgba(139,92,246,0.16)'
                                    : 'rgba(240,160,32,0.16)',
                              color:
                                ui.tone === 'ok' ? '#2da44e' : ui.tone === 'accent' ? '#8b5cf6' : 'var(--appr)',
                            }}
                          >
                            {ui.badge}
                          </span>
                          <span className="text-[11.5px]" style={{ color: 'var(--muted)' }}>
                            {ui.bannerDesc}
                          </span>
                        </div>
                        {req && ui.canCopyWake && req.status !== 'pending_verify' && req.deliveryStatus !== 'delivered' && (
                          <button
                            type="button"
                            onClick={() => copyRefText(wakeSnippet, 'WB 手动唤醒指令')}
                            className="px-2.5 py-1 rounded-lg border text-[11px] font-medium cursor-pointer hover:opacity-85 shrink-0"
                            style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--accent)' }}
                          >
                            复制手动唤醒词
                          </button>
                        )}
                      </div>
                    );
                  }
                  if (activeSpeaker.tool === 'chatgpt') {
                    const targetModel = activeSpeaker.model || 'GPT-6.2';
                    const targetEffort = activeSpeaker.reasoningEffort || 'Extra High';
                    const pasteOpen = chatGptPasteOpenRoomId === activeRoom.roomId;
                    const handleCopyPrompt = async () => {
                      setChatGptBusy(true);
                      try {
                        const rawPrompt = await fetchRoomDialoguePrompt(
                          activeRoom.roomId,
                          activeRoom.revision,
                          activeSpeaker.runId
                        );
                        const fullPrompt = `【请在 ChatGPT 聊天模式确认选用 ${targetModel} · ${targetEffort}（不计 Codex 额度）】\n\n${rawPrompt}`;
                        await navigator.clipboard?.writeText(fullPrompt);
                        pushToast('ok', `已复制本轮完整提示词（目标档位：${targetModel} · ${targetEffort}）`);
                      } catch (err) {
                        pushToast('err', err instanceof Error ? err.message : '拉取本轮讨论提示词失败');
                      } finally {
                        setChatGptBusy(false);
                      }
                    };
                    const handleSubmitChatGptReply = async () => {
                      const raw = chatGptPasteText.trim();
                      if (!raw) return;
                      setChatGptBusy(true);
                      try {
                        const parsed = parseStrictTrailingSignal(raw);
                        const finalSignal = chatGptPasteSignal === 'auto' ? parsed.signal : chatGptPasteSignal;
                        await postRoomTurn(activeRoom.roomId, {
                          speakerRunId: activeSpeaker.runId,
                          speakerLabel: activeSpeaker.roleLabel,
                          nodeId: activeSpeaker.nodeId || 'hub',
                          artifactRevision: activeRoom.artifactRevision,
                          proposalVersion: activeRoom.proposalVersion,
                          content: parsed.cleanText || raw,
                          signal: finalSignal,
                          meta: {
                            tool: 'chatgpt',
                            selectedModel: targetModel,
                            selectedReasoningEffort: targetEffort,
                            model: targetModel,
                            modelSource: 'unknown',
                          },
                        });
                        setChatGptPasteText('');
                        setChatGptPasteSignal('auto');
                        setChatGptPasteOpenRoomId(null);
                        await refreshSnapshot();
                        pushToast('ok', `已回填 ${activeSpeaker.roleLabel}（${targetModel} · ${targetEffort}）发言并自动唤醒下一位`);
                      } catch (err) {
                        pushToast('err', err instanceof Error ? err.message : '提交 ChatGPT 回复失败');
                      } finally {
                        setChatGptBusy(false);
                      }
                    };
                    return (
                      <div
                        data-testid="room-chatgpt-waiting-banner"
                        className="rounded-xl border px-3 py-2.5 space-y-2 text-[12px]"
                        style={{
                          background: 'rgba(16,163,127,0.08)',
                          borderColor: 'rgba(16,163,127,0.45)',
                          color: 'var(--text)',
                        }}
                      >
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <div className="flex items-center gap-2 min-w-0 flex-1 flex-wrap">
                            <ToolBadge tool="chatgpt" size="xs" />
                            <span className="font-medium">{activeSpeaker.roleLabel}</span>
                            <span
                              className="px-1.5 py-0.5 rounded-full text-[10.5px] font-semibold shrink-0"
                              style={{ background: 'rgba(16,163,127,0.16)', color: '#10a37f' }}
                            >
                              {targetModel} · {targetEffort} · 待发言
                            </span>
                            <span className="text-[11.5px]" style={{ color: 'var(--muted)' }}>
                              复制提示词贴给 ChatGPT 聊天模式（确认选用 {targetModel} · {targetEffort}，不计 Codex 额度），拿到回复后点击右侧回填续跑。
                            </span>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
                            <button
                              type="button"
                              disabled={chatGptBusy}
                              onClick={() => void handleCopyPrompt()}
                              className="px-2.5 py-1 rounded-lg border text-[11px] font-medium cursor-pointer hover:opacity-85 disabled:opacity-50"
                              style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: '#10a37f' }}
                            >
                              复制本轮提示词
                            </button>
                            <button
                              type="button"
                              onClick={() => setChatGptPasteOpenRoomId(pasteOpen ? null : activeRoom.roomId)}
                              className="px-2.5 py-1 rounded-lg text-[11px] font-medium cursor-pointer hover:opacity-90"
                              style={{ background: '#10a37f', color: '#fff' }}
                            >
                              {pasteOpen ? '收起回填' : '回填回复并继续'}
                            </button>
                          </div>
                        </div>
                        {pasteOpen && (
                          <div className="pt-1 space-y-2 border-t" style={{ borderColor: 'rgba(16,163,127,0.25)' }}>
                            <textarea
                              rows={4}
                              value={chatGptPasteText}
                              onChange={(e) => setChatGptPasteText(e.target.value)}
                              placeholder={`粘贴 ChatGPT（${targetModel} · ${targetEffort}）的本轮回复正文；末尾若带 [SIGNAL: AGREE / ASK_PEER / ESCALATE] 会自动识别…`}
                              className="w-full rounded-lg border px-2.5 py-2 text-xs outline-none resize-y leading-5"
                              style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
                            />
                            <div className="flex items-center justify-between gap-2 flex-wrap">
                              <select
                                value={chatGptPasteSignal}
                                onChange={(e) => setChatGptPasteSignal(e.target.value as 'auto' | 'ASK_PEER' | 'AGREE' | 'ESCALATE')}
                                className="rounded-lg border px-2 py-1 text-[11px]"
                                style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                              >
                                <option value="auto">信号：自动识别正文末尾（默认继续讨论）</option>
                                <option value="ASK_PEER">ASK_PEER（继续由下一位讨论）</option>
                                <option value="AGREE">AGREE（同意当前方案）</option>
                                <option value="ESCALATE">ESCALATE（重大分歧请操作者拍板）</option>
                              </select>
                              <button
                                type="button"
                                disabled={chatGptBusy || !chatGptPasteText.trim()}
                                onClick={() => void handleSubmitChatGptReply()}
                                className="px-3 py-1 rounded-lg text-[11.5px] font-medium cursor-pointer disabled:opacity-40"
                                style={{ background: '#10a37f', color: '#fff' }}
                              >
                                {chatGptBusy ? '提交中…' : '提交并唤醒下一位'}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  }
                  return (
                    <div
                      className="flex items-center gap-2 px-3 py-2 rounded-xl border text-[12px]"
                      style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--muted)' }}
                    >
                      <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" style={{ color: '#8b5cf6' }} />
                      <div className="min-w-0 flex-1 truncate">
                        <span className="font-medium" style={{ color: 'var(--text)' }}>
                          {activeSpeaker.roleLabel}
                        </span>
                        {activeSpeaker.model && (
                          <span className="ml-1.5 text-[11px] opacity-75">
                            ({activeSpeaker.model}
                            {activeSpeaker.reasoningEffort ? ` · ${activeSpeaker.reasoningEffort}` : ''})
                          </span>
                        )}
                        <span className="ml-2">
                          {live?.detail
                            ? live.detail
                            : activeSpeaker.tool === 'dsh' && !IS_DSH_EMBEDDED
                              ? '正在等待 DeepSeek Harness 内置工作台自动接力…'
                              : '正在连接并处理本轮发言…'}
                        </span>
                      </div>
                    </div>
                  );
                })()}

                {/* 底部呈现：可折叠话题摘要、分工待确认（一键开工）、泳道进展与待授权卡，紧贴最新消息方便操作 */}
                {activeRoom?.pinnedSummary && (() => {
                  const summaryExpanded = expandedSummaryRooms.has(activeRoom.roomId);
                  const toggleSummary = () => {
                    setExpandedSummaryRooms((prev) => {
                      const next = new Set(prev);
                      if (next.has(activeRoom.roomId)) next.delete(activeRoom.roomId);
                      else next.add(activeRoom.roomId);
                      return next;
                    });
                  };
                  return (
                  <div
                    data-testid="room-pinned-summary"
                    className="rounded-2xl border px-3.5 py-2.5 space-y-2"
                    style={{
                      background:
                        activeRoom.pinnedSummary.status === 'host_timeout_fallback'
                          ? 'rgba(240,160,32,0.08)'
                          : 'rgba(63,185,80,0.07)',
                      borderColor:
                        activeRoom.pinnedSummary.status === 'host_timeout_fallback'
                          ? 'rgba(240,160,32,0.45)'
                          : 'rgba(63,185,80,0.4)',
                    }}
                  >
                    <button
                      type="button"
                      data-testid="room-pinned-summary-toggle"
                      aria-expanded={summaryExpanded}
                      onClick={toggleSummary}
                      className="w-full flex items-center justify-between gap-2 text-left cursor-pointer hover:opacity-90"
                    >
                      <div className="flex items-center gap-2 min-w-0 flex-1">
                        <CheckCircle2
                          className="w-4 h-4 shrink-0"
                          style={{
                            color:
                              activeRoom.pinnedSummary.status === 'host_timeout_fallback' ? 'var(--appr)' : 'var(--run)',
                          }}
                        />
                        <span
                          className="text-[13px] font-semibold shrink-0"
                          style={{
                            color:
                              activeRoom.pinnedSummary.status === 'host_timeout_fallback' ? 'var(--appr)' : 'var(--run)',
                          }}
                        >
                          {roomSummaryFallback ? activeRoom.pinnedSummary.stopReasonLabel : '话题摘要'}
                        </span>
                        {!summaryExpanded && (
                          <span className="text-[12px] truncate" style={{ color: 'var(--muted)' }}>
                            {activeRoom.pinnedSummary.decided}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        {roomDiagnosticsOpen && (
                          <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
                            依据截至 {activeRoom.pinnedSummary.watermarkShortId} · V{activeRoom.pinnedSummary.proposalVersion}
                          </span>
                        )}
                        <span
                          className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded-lg border text-[11px] font-medium"
                          style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                        >
                          {summaryExpanded ? (
                            <>
                              <ChevronDown className="w-3 h-3" />
                              收起
                            </>
                          ) : (
                            <>
                              <ChevronRight className="w-3 h-3" />
                              展开摘要
                            </>
                          )}
                        </span>
                      </div>
                    </button>
                    {summaryExpanded && (
                    <>
                    <div className="space-y-1 text-[13px] leading-6 break-words pt-1 border-t" style={{ color: 'var(--text)', borderColor: 'var(--border)' }}>
                      <div>
                        <span className="font-semibold mr-1.5" style={{ color: roomSummaryFallback ? 'var(--appr)' : 'var(--run)' }}>{roomSummaryFallback ? '已录要点' : '已决定'} ·</span>
                        <span>{activeRoom.pinnedSummary.decided}</span>
                      </div>
                      <div>
                        <span className="font-semibold mr-1.5" style={{ color: 'var(--appr)' }}>分歧：</span>
                        <span>{activeRoom.pinnedSummary.dissent}</span>
                      </div>
                      <div>
                        <span className="font-semibold mr-1.5" style={{ color: 'var(--accent)' }}>下一步：</span>
                        <span>{activeRoom.pinnedSummary.nextStep}</span>
                      </div>
                    </div>
                    {(() => {
                      if (!roomDiagnosticsOpen) return null;
                      const pinnedExecMembers = activeRoom.participants.filter((p) => p.tool && p.tool !== 'dsh');
                      if (pinnedExecMembers.length === 0) return null;
                      return (
                        <div className="pt-2 border-t flex items-center gap-1.5 flex-wrap" style={{ borderColor: 'var(--border)' }}>
                          <span className="text-[11px]" style={{ color: 'var(--muted)' }}>一键转交执行：</span>
                          {pinnedExecMembers.map((p) => {
                            const pIdxAll = activeRoom.participants.findIndex((x) => x.runId === p.runId);
                            const seatNum = p.seatNumber ?? (pIdxAll >= 0 ? pIdxAll + 1 : 1);
                            const busyTarget = inFlightDispatchRunIds.has(p.runId);
                            const fullName = p.sessionTitle || p.roleLabel;
                            const shortTitle = formatDispatchShortTitle(p);
                            return (
                              <button
                                key={p.runId}
                                type="button"
                                disabled={busyTarget}
                                onClick={() => openDispatchComposer(p, activeRoom.pinnedSummary?.nextStep)}
                                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11.5px] font-medium cursor-pointer hover:opacity-90 disabled:opacity-45"
                                style={{
                                  background: 'var(--panel)',
                                  borderColor: 'var(--accent)',
                                  color: 'var(--text)',
                                }}
                                title={
                                  busyTarget
                                    ? '该成员已有在途派单，防重复派发'
                                    : `一键转交给 ${seatCircle(seatNum)} [${p.tool ? TOOL_BADGE_META[p.tool].label : 'AI'}]「${fullName}」执行`
                                }
                              >
                                <span style={{ color: 'var(--accent)' }}>{busyTarget ? '执行中' : '交给'}</span>
                                <span>{seatCircle(seatNum)}</span>
                                <ToolBadge tool={p.tool} size="xs" />
                                <span className="max-w-[140px] truncate">{shortTitle}</span>
                                {p.online === false && (
                                  <span className="text-[10px]" style={{ color: 'var(--fail)' }}>
                                    (离线)
                                  </span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      );
                    })()}
                    </>
                    )}
                  </div>
                  );
                })()}

                {/* 独立「待你取舍 / 拍板」专属板块：DSH 主脑总结分歧选项，人类一点即拍板并回流主脑执行 */}
                {activeRoom && (
                  <DecisionPanel
                    room={activeRoom}
                    forceShowEmpty={decisionPanelOpenRooms.has(activeRoom.roomId)}
                    onRefresh={async () => {
                      await Promise.all([refreshSnapshot(), loadRoomStudio(activeRoom.roomId, true)]);
                    }}
                    onToast={pushToast}
                  />
                )}

                {/* 共识自动展开分工草案与单点一键下发卡（讨论达成共识后自动浮现于底部，点一次即同事务批准+切执行态+入队） */}
                {activeRoom && roomStudio && roomStudio.groups.length === 0 && (() => {
                  const drafts = (roomStudio.drafts ?? []).filter((draft) => draft.status === 'pending_review');
                  const pendingDraft = drafts.find((draft) => isCurrentStudioDraft(draft, activeRoom)) ?? drafts[0];
                  if (!pendingDraft) return null;
                  const blockReason = studioDraftBlockReason(pendingDraft, activeRoom);
                  const eligibleOwners = studioDraftOwnerOptions(activeRoom.participants);
                  const taskOverrides = buildStudioDraftOwnerOverrides(pendingDraft, studioDraftOwnerChoices[pendingDraft.draftId], eligibleOwners);
                  const allowLocalCommands = !studioDraftCommandOptOuts.has(pendingDraft.draftId);
                  const dispatchDisabled = oneClickDispatching || Boolean(blockReason || topicExtras?.topicWithdrawn || topicWorkflow?.paused);
                  const draftScopeRows = studioDraftScopeRows(pendingDraft.tasks, eligibleOwners, taskOverrides, allowLocalCommands);
                  const allScopesBlocked = draftScopeRows.length > 0 && draftScopeRows.every(({ blockReason }) => Boolean(blockReason));
                  return (
                    <div
                      data-testid="room-consensus-draft-card"
                      className="rounded-2xl border p-3.5 space-y-2.5 text-[12px]"
                      style={{ background: 'rgba(45,164,78,0.06)', borderColor: blockReason ? 'var(--appr)' : 'rgba(45,164,78,0.45)' }}
                    >
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <div className="flex items-center gap-2 min-w-0 flex-wrap">
                          <FolderGit2 className="w-4 h-4 shrink-0" style={{ color: blockReason ? 'var(--appr)' : '#2da44e' }} />
                          <span className="font-semibold truncate" style={{ color: 'var(--text)' }}>
                            {blockReason ? '分工待补' : '分工待确认'} · {pendingDraft.title}
                          </span>
                          <span className="text-[11px] px-1.5 py-0.5 rounded-full" style={{ background: 'var(--panel)', color: 'var(--muted)' }}>
                            {pendingDraft.tasks.length} 项任务 · 独立互审（禁自审）
                          </span>
                        </div>
                      </div>
                      {blockReason ? <p className="leading-relaxed" style={{ color: 'var(--appr)' }}>{blockReason}</p> : null}
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <label className="flex items-start gap-2 leading-relaxed has-[:disabled]:opacity-60" style={{ color: 'var(--text)' }}>
                          <input
                            type="checkbox"
                            data-testid="room-draft-allow-local-commands"
                            className="mt-0.5 shrink-0 accent-[#2da44e]"
                            checked={allowLocalCommands}
                            disabled={dispatchDisabled}
                            onChange={(event) => setStudioDraftCommandChoice(pendingDraft.draftId, event.currentTarget.checked)}
                          />
                          <span>{draftCommandConsentLabel}</span>
                        </label>
                        <button
                          type="button"
                          data-testid="room-one-click-dispatch-btn"
                          disabled={dispatchDisabled || allScopesBlocked}
                          onClick={() => {
                            setOneClickDispatching(true);
                            void dispatchStudioPlan(activeRoom.roomId, {
                              draftId: pendingDraft.draftId,
                              expectedHostTerm: pendingDraft.hostTerm,
                              allowLocalCommands,
                              taskOverrides,
                            })
                              .then(async (res) => {
                                setStudioDraftCommandOptOuts((prev) => {
                                  if (!prev.has(pendingDraft.draftId)) return prev;
                                  const next = new Set(prev);
                                  next.delete(pendingDraft.draftId);
                                  return next;
                                });
                                setStudioDraftOwnerChoices((prev) => {
                                  const next = { ...prev };
                                  delete next[pendingDraft.draftId];
                                  return next;
                                });
                                pushToast(
                                  res.blocked.length > 0 ? 'warn' : 'ok',
                                  `已一键批准并切入执行态：${res.dispatched.length} 项已入队调度，${res.queuedByDep.length} 项等依赖，${res.blocked.length} 项标红`
                                );
                                await Promise.all([loadRoomStudio(activeRoom.roomId, true), refreshSnapshot()]);
                              })
                              .catch((e) => pushToast('err', e instanceof Error ? e.message : '一键下发失败'))
                              .finally(() => setOneClickDispatching(false));
                          }}
                          className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg text-[12px] font-semibold cursor-pointer hover:opacity-90 disabled:opacity-45 shrink-0"
                          style={{ background: '#2da44e', color: '#fff' }}
                        >
                          <Play className="w-3.5 h-3.5" />
                          {oneClickDispatching ? '正在开工…' : '确认分工并开工'}
                        </button>
                      </div>
                      <div className="space-y-1.5">
                        {draftScopeRows.map(({ task, override, ownerRunId, owner, blockReason: scopeBlockReason }) => {
                          const provenance = task.provenance;
                          return (
                            <div
                              key={task.draftTaskKey}
                              className="px-2.5 py-2 rounded-xl border space-y-1.5 text-[11.5px]"
                              style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}
                            >
                              <div className="flex items-center justify-between gap-2 flex-wrap">
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <ToolBadge tool={owner?.tool ?? task.ownerTool} size="xs" />
                                  <span className="font-medium break-words" style={{ color: 'var(--text)' }}>{task.title}</span>
                                </div>
                                <div className="flex items-center gap-2 flex-wrap" style={{ color: 'var(--muted)' }}>
                                  <label className="inline-flex items-center gap-1.5">
                                    负责人
                                    <select
                                      aria-label={`${task.title}负责人`}
                                      className="rounded-md border px-1.5 py-0.5 max-w-[180px] disabled:opacity-60"
                                      style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--text)' }}
                                      value={ownerRunId}
                                      disabled={dispatchDisabled || eligibleOwners.length === 0}
                                      onChange={(event) => {
                                        const selected = event.currentTarget.value;
                                        setStudioDraftOwnerChoices((prev) => {
                                          const choices = { ...prev[pendingDraft.draftId] };
                                          if (selected === task.ownerRunId) delete choices[task.draftTaskKey];
                                          else choices[task.draftTaskKey] = selected;
                                          return { ...prev, [pendingDraft.draftId]: choices };
                                        });
                                      }}
                                    >
                                      {!owner ? <option value={ownerRunId} disabled>{task.ownerLabel}</option> : null}
                                      {eligibleOwners.map((member) => (
                                        <option key={member.runId} value={member.runId}>
                                          {formatMemberBadge(member, activeRoom.hostRunId, activeRoom.participants.indexOf(member))}
                                          {member.online === false ? '（离线）' : ''}
                                        </option>
                                      ))}
                                    </select>
                                  </label>
                                  {override ? <span>人工改派</span> : null}
                                  <span>{override || !task.reviewerLabel ? '独立评审由下发时确定' : `拟评审 ${task.reviewerLabel}`}</span>
                                </div>
                              </div>
                              <p className="whitespace-pre-wrap break-words" style={{ color: 'var(--muted)' }}>交付物 · {task.deliverable}</p>
                              <p className="whitespace-pre-wrap break-words" style={{ color: 'var(--muted)' }}>验收条件 · {task.acceptanceCriteria || '未填写'}</p>
                              {scopeBlockReason && (
                                <p data-testid={`room-draft-scope-block-${task.draftTaskKey}`} style={{ color: 'var(--appr)' }}>
                                  {scopeBlockReason}
                                </p>
                              )}
                              {provenance ? (
                                <details style={{ color: 'var(--muted)' }}>
                                  <summary className="cursor-pointer">采纳依据 · {provenance.proposerLabel} 提议</summary>
                                  <div className="pl-3 pt-1 space-y-1">
                                    <p className="whitespace-pre-wrap break-words">提议 {provenance.source.shortId ?? provenance.source.turnId} · {provenance.source.quote}</p>
                                    <p className="whitespace-pre-wrap break-words">采纳 {provenance.adoption.shortId ?? provenance.adoption.turnId} · {provenance.adoption.quote}</p>
                                  </div>
                                </details>
                              ) : pendingDraft.planOrigin === 'human' ? (
                                <span style={{ color: 'var(--muted)' }}>人工指定</span>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })()}

                {activeRoom && roomStudio && <WorkflowSwimlanes key={activeRoom.roomId} room={activeRoom} studio={roomStudio}
                  onOpenTask={(taskId) => { setFocusedStudioTaskId(taskId); setStudioOpen(true); }}
                  onOpenStudioBoard={() => { setStudioOpen(true); void loadRoomStudio(activeRoom.roomId, true); }}
                  onRefresh={() => { void loadRoomStudio(activeRoom.roomId, true); }}
                  onOpenReport={jumpToTurn} />}

                {activeRoom && roomStudio && !topicExtras?.topicWithdrawn && roomStudio.tasks.map((task) => {
                  const owner = activeRoom.participants.find(({ runId }) => runId === task.ownerRunId);
                  const approval = studioUnsentCommandApproval(task, owner);
                  if (!approval) return null;
                  const busyKey = `approve-task-commands:${task.taskId}`;
                  return (
                    <section
                      key={task.taskId}
                      data-testid={`task-command-scope-card-${task.taskId}`}
                      className="rounded-2xl border p-3 space-y-2 text-[12px]"
                      style={{ background: 'var(--panel)', borderColor: 'var(--appr)', color: 'var(--text)' }}
                    >
                      <h3 className="font-semibold">{task.title} · 尚未投递</h3>
                      <p>Codex 无法执行当前任务的命令禁用或白名单。可以核对后仅为本任务调整授权。</p>
                      <StudioCommandApprovalDetails
                        approval={approval}
                        testId={{
                          review: `task-command-scope-review-${task.taskId}`,
                          confirm: `task-command-scope-confirm-${task.taskId}`,
                        }}
                        buttonLabel="确认允许沙箱内命令并创建新批次"
                        busy={relayActionBusy === busyKey}
                        disabled={Boolean(relayActionBusy || topicWorkflow?.paused)}
                        onConfirm={() => {
                          setRelayActionBusy(busyKey);
                          void approveStudioTaskCommands(activeRoom.roomId, task.taskId, approval.confirmation)
                            .then(async (res) => {
                              pushToast('ok', res.waitingDependency
                                ? '已批准当前任务命令权限，新批次等待上游验收'
                                : '已批准当前任务命令权限，新批次已入队');
                              await Promise.all([refreshSnapshot(), loadRoomStudio(activeRoom.roomId, true)]);
                            })
                            .catch((e) => pushToast('err', e instanceof Error ? e.message : '确认当前任务命令权限失败'))
                            .finally(() => setRelayActionBusy(null));
                        }}
                      />
                    </section>
                  );
                })}

                {/* 底部计划逐项进度与阻塞原因条（免开抽屉、免逐人追问，直读 task.planDispatches + activePlanDispatchKey） */}
                {roomDiagnosticsOpen && activeRoom && roomStudio && roomStudio.tasks.length > 0 && (() => {
                  const activeGrp = roomStudio.groups[0];
                  const planTasks = roomStudio.tasks.filter((t) => !activeGrp || t.groupId === activeGrp.groupId);
                  if (planTasks.length === 0) return null;
                  const doneCount = planTasks.filter((t) => t.displayStatus === 'done').length;
                  return (
                    <div
                      data-testid="room-pinned-plan-strip"
                      className="rounded-2xl border p-3 space-y-2 text-[12px]"
                      style={{ background: 'var(--panel)', borderColor: activeRoom.status === 'executing' ? 'rgba(88,166,255,0.45)' : 'var(--border)' }}
                    >
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <div className="flex items-center gap-2 min-w-0 flex-wrap">
                          <FolderGit2 className="w-3.5 h-3.5 shrink-0" style={{ color: '#8b5cf6' }} />
                          <span className="font-semibold truncate" style={{ color: 'var(--text)' }}>
                            分工与进展{activeGrp?.title ? ` · ${activeGrp.title}` : ''}
                          </span>
                          {activeRoom.status === 'executing' && (
                            <span
                              data-testid="room-executing-badge"
                              className="px-1.5 py-0.5 rounded-full text-[10.5px] font-semibold"
                              style={{ background: 'rgba(88,166,255,0.16)', color: 'var(--accent)' }}
                            >
                              执行协作
                            </span>
                          )}
                          {activeGrp && (
                            <span
                              data-testid="room-pinned-integrated-badge"
                              className="px-1.5 py-0.5 rounded-full text-[10.5px] font-semibold"
                              style={{
                                background: activeGrp.status === 'integrated' ? 'rgba(45,164,78,0.16)' : 'rgba(139,92,246,0.14)',
                                color: activeGrp.status === 'integrated' ? '#2da44e' : '#8b5cf6',
                              }}
                            >
                              {verifiedWorkflow?.delivered ? '交付已确认' : '交付核验中'}
                            </span>
                          )}
                          <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
                            已完成 {doneCount}/{planTasks.length}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          {roomDiagnosticsOpen && activeGrp && activeGrp.status === 'active' && (
                            <button
                              type="button"
                              data-testid="room-pinned-dispatch-btn"
                              disabled={oneClickDispatching}
                              onClick={() => {
                                setOneClickDispatching(true);
                                void dispatchStudioPlan(activeRoom.roomId, { groupId: activeGrp.groupId })
                                  .then(async (res) => {
                                    pushToast(
                                      res.blocked.length > 0 ? 'warn' : 'ok',
                                      `一键下发完成：${res.dispatched.length} 项已入队，${res.queuedByDep.length} 项等依赖，${res.blocked.length} 项标红`
                                    );
                                    await Promise.all([loadRoomStudio(activeRoom.roomId, true), refreshSnapshot()]);
                                  })
                                  .catch((e) => pushToast('err', e instanceof Error ? e.message : '一键下发失败'))
                                  .finally(() => setOneClickDispatching(false));
                              }}
                              className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-lg text-[11px] font-semibold cursor-pointer hover:opacity-90 disabled:opacity-45"
                              style={{ background: '#2da44e', color: '#fff' }}
                            >
                              <Play className="w-3 h-3" />
                              {oneClickDispatching ? '下发中…' : '一键下发'}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => {
                              setStudioOpen((v) => !v);
                              void loadRoomStudio(activeRoom.roomId, true);
                            }}
                            className="px-2 py-0.5 rounded-lg border text-[11px] cursor-pointer hover:opacity-85 shrink-0"
                            style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--accent)' }}
                          >
                            {studioOpen ? '收起交付详情' : '交付详情'}
                          </button>
                        </div>
                      </div>
                      <div className="space-y-1">
                        {planTasks.map((t) => {
                          const planInfo = describeTaskPlanDispatch(t);
                          const badgeLabel =
                            planInfo?.label ??
                            (t.displayStatus === 'done'
                              ? '已完成'
                              : t.blocked
                                ? '已阻塞'
                                : t.displayStatus === 'review'
                                  ? '待审'
                                  : t.displayStatus === 'in_progress'
                                    ? '进行中'
                                    : '待派发');
                          const badgeColor =
                            planInfo?.color ??
                            (t.displayStatus === 'done'
                              ? '#2da44e'
                              : t.blocked
                                ? 'var(--fail)'
                                : t.displayStatus === 'in_progress'
                                  ? 'var(--accent)'
                                  : 'var(--muted)');
                          const badgeBg =
                            planInfo?.bg ??
                            (t.displayStatus === 'done'
                              ? 'rgba(45,164,78,0.15)'
                              : t.blocked
                                ? 'rgba(248,81,73,0.15)'
                                : 'var(--panel-2)');
                          const detailReason =
                            planInfo?.reason ||
                            (t.blocked ? t.blockedReason : undefined) ||
                            t.needsReviewNotice ||
                            t.pendingMissingSummary ||
                            '';
                          return (
                            <button
                              key={t.taskId}
                              type="button"
                              data-testid={`room-plan-task-${t.taskId}`}
                              onClick={() => {
                                setStudioOpen(true);
                                setFocusedStudioTaskId(t.taskId);
                              }}
                              className="w-full px-2.5 py-1.5 rounded-xl border flex items-center justify-between gap-2 text-left cursor-pointer hover:opacity-90"
                              style={{
                                background: 'var(--bg)',
                                borderColor:
                                  t.blocked || planInfo?.dispatch.status === 'blocked'
                                    ? 'rgba(248,81,73,0.45)'
                                    : planInfo?.dispatch.status === 'waiting_dependency'
                                      ? 'rgba(240,160,32,0.4)'
                                      : 'var(--border)',
                              }}
                            >
                              <div className="flex items-center gap-1.5 min-w-0 flex-1 flex-wrap">
                                <span
                                  className="px-1.5 py-0.5 rounded text-[10.5px] font-semibold shrink-0"
                                  style={{ background: badgeBg, color: badgeColor }}
                                >
                                  {badgeLabel}
                                </span>
                                <ToolBadge tool={t.ownerTool} size="xs" />
                                <span className="font-medium truncate" style={{ color: 'var(--text)' }}>
                                  {t.title}
                                </span>
                                <span className="text-[10.5px] shrink-0" style={{ color: 'var(--muted)' }}>
                                  ({t.ownerLabel})
                                </span>
                              </div>
                              {detailReason && (
                                <span
                                  className="text-[11px] truncate max-w-[48%] shrink-0"
                                  style={{
                                    color:
                                      t.blocked || planInfo?.dispatch.status === 'blocked'
                                        ? 'var(--fail)'
                                        : planInfo?.dispatch.status === 'waiting_dependency' || t.needsReviewNotice
                                          ? 'var(--appr)'
                                          : planInfo?.reused
                                            ? '#2da44e'
                                            : 'var(--muted)',
                                  }}
                                  title={detailReason}
                                >
                                  {detailReason}
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })()}

                {roomDiagnosticsOpen && activeRoom && ['consensus', 'executing', 'capped', 'escalated', 'closed'].includes(activeRoom.status) && (
                  <div
                    className="rounded-xl border px-4 py-3 text-xs flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5"
                    style={{
                      background: activeRoom.status === 'executing' ? 'rgba(88,166,255,0.08)' : 'var(--panel-2)',
                      borderColor: activeRoom.status === 'executing' ? 'rgba(88,166,255,0.45)' : 'var(--border)',
                      color:
                        activeRoom.status === 'consensus'
                          ? 'var(--run)'
                          : activeRoom.status === 'executing'
                            ? 'var(--accent)'
                            : activeRoom.status === 'escalated'
                              ? 'var(--appr)'
                              : 'var(--text)',
                    }}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <CheckCircle2 className="w-4 h-4 shrink-0" />
                      <span>
                        {activeRoom.status === 'executing'
                          ? '执行态已开启：后台独立调度进行中，群内直接输入「@成员 内容」即直通协作队列（忙排队、闲直达、回帖全员可见）。'
                          : activeRoom.status === 'consensus'
                            ? `全员已达成共识（第 ${activeRoom.currentRound}/${activeRoom.maxRounds} 轮）并自动展开分工卡，点一次「一键下发」即进入执行态。`
                            : activeRoom.status === 'capped'
                              ? `已达当前轮次上限（${activeRoom.maxRounds}/${activeRoom.maxRounds} 轮）暂停，你可以追加轮次继续聊。`
                              : activeRoom.status === 'escalated'
                                ? '成员有分歧待你拍板，你可以在下方发言引导或追加轮次继续讨论。'
                                : '本讨论组已结案，随时可追加轮次重新唤醒，或用同批成员新开讨论。'}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
                      <button
                        type="button"
                        disabled={roomBusy}
                        onClick={() => runRoomControl('extend', { addRounds: 3 })}
                        className="px-2.5 py-1 rounded-lg text-[11.5px] font-medium cursor-pointer hover:opacity-90 disabled:opacity-45"
                        style={{ background: '#8b5cf6', color: '#fff' }}
                      >
                        继续讨论 (+3 轮)
                      </button>
                      <button
                        type="button"
                        disabled={roomBusy}
                        onClick={() => runRoomControl('extend', { addRounds: 6 })}
                        className="px-2.5 py-1 rounded-lg border text-[11.5px] font-medium cursor-pointer hover:opacity-90 disabled:opacity-45"
                        style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                      >
                        深度讨论 (+6 轮)
                      </button>
                      <button
                        type="button"
                        onClick={openNewRoomWithSameMembers}
                        className="px-2.5 py-1 rounded-lg border text-[11.5px] font-medium cursor-pointer hover:opacity-90"
                        style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--accent)' }}
                      >
                        同成员开新讨论
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* 极简一屏工作室任务板（贴底部输入框正上方展开，便于直接核审分工与跟进交付） */}
            {activeRoom && studioOpen && roomStudio && (roomStudio.groups.length > 0 || (roomStudio.drafts ?? []).length > 0) && (
              <StudioBoard
                roomId={activeRoom.roomId}
                hostTerm={activeRoom.hostTerm ?? 1}
                participants={activeRoom.participants}
                studio={roomStudio}
                draftOwnerChoices={studioDraftOwnerChoices}
                draftCommandOptOuts={studioDraftCommandOptOuts}
                onDraftCommandChoice={setStudioDraftCommandChoice}
                loading={studioLoading}
                focusedTaskId={focusedStudioTaskId}
                onClearFocus={() => setFocusedStudioTaskId(null)}
                onClose={() => setStudioOpen(false)}
                onRefresh={async () => {
                  await Promise.all([loadRoomStudio(activeRoom.roomId, true), refreshSnapshot()]);
                }}
                onToast={pushToast}
              />
            )}

            {/* 讨论组随时插话 / @点名执行 输入卡（含 WorkBuddy 手动取件核验条与「交给…」微调派单条） */}
            {activeRoom && (
              <div className="px-4 sm:px-6 pb-4 pt-1 shrink-0 space-y-2" style={{ background: 'var(--bg)' }}>
                {(() => {
                  const wbParticipants = activeRoom.participants.filter((p) => p.tool === 'workbuddy');
                  if (wbParticipants.length === 0) return null;
                  const stateForRoom = wbTurnState && wbTurnState.roomId === activeRoom.roomId ? wbTurnState : null;
                  const activeReq = stateForRoom?.activeRequest ?? null;
                  const needsLegacyReview = stateForRoom?.legacyState?.status === 'needs_review';
                  const wbSpeaker =
                    wbParticipants.find((p) => p.runId === activeRoom.activeSpeakerRunId) ?? wbParticipants[0]!;
                  if (!activeReq && !needsLegacyReview && activeSpeaker?.tool !== 'workbuddy') return null;

                  const wakePrompt = activeReq ? buildWbWakePrompt(activeRoom.roomId, activeReq) : '';
                  const ui = describeWbTurnUiState(
                    activeReq,
                    needsLegacyReview,
                    stateForRoom?.legacyState?.reason
                  );

                  return (
                    <div
                      data-testid="wb-manual-pickup-bar"
                      className="max-w-[820px] w-full mx-auto rounded-2xl border px-3 py-2 space-y-1.5 text-[11.5px]"
                      style={{
                        background: 'var(--panel)',
                        borderColor:
                          ui.tone === 'ok'
                            ? 'rgba(45,164,78,0.55)'
                            : ui.tone === 'warn'
                              ? 'rgba(240,160,32,0.55)'
                              : 'rgba(139,92,246,0.45)',
                      }}
                    >
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          {ui.spinning && (
                            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" style={{ color: '#8b5cf6' }} />
                          )}
                          <ToolBadge tool="workbuddy" size="xs" />
                          <span className="font-semibold" style={{ color: 'var(--text)' }}>
                            {ui.barTitle}
                          </span>
                          <span
                            data-testid="wb-delivery-status-badge"
                            className="px-1.5 py-0.5 rounded text-[10px]"
                            style={{
                              background:
                                ui.tone === 'ok'
                                  ? 'rgba(45,164,78,0.14)'
                                  : ui.tone === 'warn'
                                    ? 'rgba(240,160,32,0.16)'
                                    : 'var(--panel-2)',
                              color:
                                ui.tone === 'ok'
                                  ? '#2da44e'
                                  : ui.tone === 'warn'
                                    ? 'var(--appr)'
                                    : 'var(--muted)',
                            }}
                            title="投递状态与暂存/核验分离；官方独立 CLI 自动续聊待安装登录实测"
                          >
                            {ui.deliveryTag}
                          </span>
                          {activeReq && (
                            <span className="font-mono text-[10.5px]" style={{ color: 'var(--accent)' }}>
                              {activeReq.requestId} · 验证码 {activeReq.verifyCode}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 flex-wrap">
                          {activeReq && (
                            <>
                              {ui.canCopyWake && (
                                <button
                                  type="button"
                                  onClick={() => copyRefText(wakePrompt, 'WB 手动唤醒指令')}
                                  className="px-2 py-0.5 rounded-lg border text-[11px] cursor-pointer hover:opacity-85"
                                  style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--text)' }}
                                >
                                  复制手动唤醒词
                                </button>
                              )}
                              {ui.canDispatch && (
                                <button
                                  type="button"
                                  data-testid="wb-dispatch-btn"
                                  disabled={wbBusyAction === `dispatch:${activeReq.requestId}`}
                                  onClick={() => {
                                    setWbBusyAction(`dispatch:${activeReq.requestId}`);
                                    void dispatchRoomTurnRequest(activeRoom.roomId, activeReq.requestId)
                                      .then(async (res) => {
                                        if (res.idempotent) {
                                          pushToast(
                                            'info',
                                            `原请求 ${activeReq.requestId} 已处于 ${res.request?.deliveryStatus ?? res.request?.status ?? '处理中'} 状态，未重复新建`
                                          );
                                        } else {
                                          pushToast(
                                            'ok',
                                            `已按原请求号 ${activeReq.requestId} 入队派发（不新建重复请求）`
                                          );
                                        }
                                        await loadWbTurnRequests(activeRoom.roomId);
                                      })
                                      .catch((e) => pushToast('err', e instanceof Error ? e.message : '按原请求入队派发失败'))
                                      .finally(() => setWbBusyAction(null));
                                  }}
                                  className="px-2.5 py-0.5 rounded-lg border text-[11px] font-medium cursor-pointer hover:opacity-90 disabled:opacity-45"
                                  style={{ background: 'rgba(139,92,246,0.14)', borderColor: 'rgba(139,92,246,0.5)', color: '#8b5cf6' }}
                                  title="仅由人类操作者确认，复用同一 requestId 入队派发给目标原会话"
                                >
                                  {wbBusyAction === `dispatch:${activeReq.requestId}` ? '入队中…' : '派发原请求'}
                                </button>
                              )}
                              {activeReq.status === 'pending_verify' && (
                                <button
                                  type="button"
                                  disabled={wbBusyAction === `verify:${activeReq.requestId}`}
                                  onClick={() => {
                                    setWbBusyAction(`verify:${activeReq.requestId}`);
                                    void verifyRoomTurnRequest(activeRoom.roomId, activeReq.requestId)
                                      .then(async (res) => {
                                        if (res.verified) {
                                          pushToast('ok', '原日志核验通过，已单事务原子入账并推进下一席发言');
                                        } else {
                                          pushToast('warn', res.reason ?? '目标原日志尚未匹配到本轮完整助手回复，请稍后再核');
                                        }
                                        await Promise.all([refreshSnapshot(), loadWbTurnRequests(activeRoom.roomId)]);
                                      })
                                      .catch((e) => pushToast('err', e instanceof Error ? e.message : '核验失败'))
                                      .finally(() => setWbBusyAction(null));
                                  }}
                                  className="px-2.5 py-0.5 rounded-lg text-[11px] font-semibold cursor-pointer disabled:opacity-45"
                                  style={{ background: '#2da44e', color: '#fff' }}
                                >
                                  {wbBusyAction === `verify:${activeReq.requestId}` ? '核对中…' : '核对 WB 原日志并入账'}
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={wbBusyAction === `expire:${activeReq.requestId}`}
                                onClick={() => {
                                  setWbBusyAction(`expire:${activeReq.requestId}`);
                                  void expireRoomTurnRequest(activeRoom.roomId, activeReq.requestId, '人工手动超时跳过本轮')
                                    .then(async (res) => {
                                      pushToast('info', res.advanced ? '已安全跳席并推进下一发言人' : `当前请求状态：${res.status ?? '未变化'}`);
                                      await Promise.all([refreshSnapshot(), loadWbTurnRequests(activeRoom.roomId)]);
                                    })
                                    .catch((e) => pushToast('err', e instanceof Error ? e.message : '跳过失败'))
                                    .finally(() => setWbBusyAction(null));
                                }}
                                className="px-2 py-0.5 rounded-lg border text-[11px] cursor-pointer disabled:opacity-45"
                                style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--muted)' }}
                              >
                                超时跳过本轮
                              </button>
                            </>
                          )}
                          {!activeReq && needsLegacyReview && (
                            <button
                              type="button"
                              disabled={wbBusyAction === 'issue_legacy'}
                              onClick={() => {
                                setWbBusyAction('issue_legacy');
                                void issueRoomTurnRequest(activeRoom.roomId, wbSpeaker.runId)
                                  .then(async (res) => {
                                    pushToast('ok', `已显式签发新待办 ${res.request.requestId}（验证码 ${res.request.verifyCode}）`);
                                    await loadWbTurnRequests(activeRoom.roomId);
                                  })
                                  .catch((e) => pushToast('err', e instanceof Error ? e.message : '签发失败'))
                                  .finally(() => setWbBusyAction(null));
                              }}
                              className="px-2.5 py-0.5 rounded-lg text-[11px] font-semibold cursor-pointer disabled:opacity-45"
                              style={{ background: '#8b5cf6', color: '#fff' }}
                            >
                              {wbBusyAction === 'issue_legacy' ? '签发中…' : '确认签发新待办'}
                            </button>
                          )}
                        </div>
                      </div>
                      {ui.note ? (
                        <div className="text-[11px]" style={{ color: ui.tone === 'ok' ? '#2da44e' : 'var(--appr)' }}>
                          {ui.note}
                        </div>
                      ) : null}
                    </div>
                  );
                })()}
                {dispatchDraft && dispatchDraft.roomId === activeRoom.roomId && (
                  <div
                    className="max-w-[820px] w-full mx-auto rounded-2xl border p-3 space-y-2 text-xs"
                    style={{ background: 'var(--panel)', borderColor: 'var(--accent)' }}
                  >
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="font-semibold flex items-center gap-1.5 flex-wrap" style={{ color: 'var(--accent)' }}>
                        <span>交给</span>
                        {dispatchDraft.targetSeat && <span>{seatCircle(dispatchDraft.targetSeat)}</span>}
                        {dispatchDraft.targetTool && <ToolBadge tool={dispatchDraft.targetTool} size="xs" />}
                        <span style={{ color: 'var(--text)' }}>「{dispatchDraft.targetOriginName || dispatchDraft.targetRoleLabel}」</span>
                        <span>执行</span>
                        <span className="font-normal text-[11px]" style={{ color: 'var(--muted)' }}>
                          （{dispatchDraft.channelHint}，仅携带结论卡 + 下方指令）
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => setDispatchDraft(null)}
                        className="text-[11px] cursor-pointer hover:opacity-80"
                        style={{ color: 'var(--muted)' }}
                      >
                        取消
                      </button>
                    </div>
                    <textarea
                      rows={2}
                      value={dispatchDraft.instruction}
                      disabled={dispatchSending}
                      onChange={(e) =>
                        setDispatchDraft((prev) => (prev ? { ...prev, instruction: e.target.value } : prev))
                      }
                      placeholder="微调具体执行要求（如：请按结论卡落地并跑完单测汇报）"
                      className="w-full rounded-xl border px-3 py-2 text-[12.5px] outline-none resize-none"
                      style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
                    />
                    <div className="flex items-center justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setDispatchDraft(null)}
                        className="px-2.5 py-1 rounded-lg border text-[11.5px] cursor-pointer"
                        style={{ background: 'var(--panel-2)', borderColor: 'var(--border)' }}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        disabled={dispatchSending || !dispatchDraft.instruction.trim()}
                        onClick={() => void submitDispatchDraft()}
                        className="px-3 py-1 rounded-lg text-[11.5px] font-medium cursor-pointer disabled:opacity-45"
                        style={{ background: 'var(--accent)', color: '#fff' }}
                      >
                        {dispatchSending ? '正在派单…' : '确认派单（走可执行原通道）'}
                      </button>
                    </div>
                  </div>
                )}
                <div className="max-w-[820px] w-full mx-auto space-y-1.5">
                  {activeRoom.status === 'executing' && activeRoom.participants.length > 0 && (
                    <div
                      data-testid="room-exec-mention-bar"
                      className="flex items-center gap-1.5 flex-wrap px-1 text-[11px]"
                      style={{ color: 'var(--muted)' }}
                    >
                      <span>执行态快捷 @直通：</span>
                      {activeRoom.participants.map((p) => (
                        <button
                          key={p.runId}
                          type="button"
                          data-testid={`exec-mention-chip-${p.runId}`}
                          onClick={() =>
                            updateRoomDraft(activeRoom.roomId, (d) => ({
                              ...d,
                              text: d.text.trim() ? `@${p.roleLabel} ${d.text.replace(/^@\S+\s*/, '')}` : `@${p.roleLabel} `,
                            }))
                          }
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border cursor-pointer hover:opacity-85"
                          style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--accent)' }}
                        >
                          <ToolBadge tool={p.tool} size="xs" />
                          <span>@{p.roleLabel}</span>
                        </button>
                      ))}
                    </div>
                  )}
                  {currentDraft.replyTo && (
                    <div
                      data-testid="room-reply-chip"
                      className="flex items-center justify-between gap-2 px-3 py-1.5 rounded-xl border text-[11.5px]"
                      style={{ background: 'var(--panel)', borderColor: 'var(--accent)', color: 'var(--muted)' }}
                    >
                      <div className="flex items-center gap-1.5 min-w-0">
                        <CornerUpLeft className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
                        <span className="font-medium shrink-0" style={{ color: 'var(--accent)' }}>
                          回复 {currentDraft.replyTo.speakerLabel} 的 {currentDraft.replyTo.shortId}：
                        </span>
                        <span className="truncate">{currentDraft.replyTo.excerpt}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => updateRoomDraft(activeRoom.roomId, (d) => ({ ...d, replyTo: undefined }))}
                        className="p-0.5 rounded hover:opacity-80 cursor-pointer shrink-0"
                        style={{ color: 'var(--muted)' }}
                        title="取消引用"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}
                  <div
                    className="rounded-2xl border shadow-xs px-3.5 py-2 space-y-2"
                    style={{ background: 'var(--composer-bg)', borderColor: 'var(--border)' }}
                  >
                    {(roomAttachments.length > 0 || roomShowPathBar) && (
                      <div className="space-y-1.5 pb-1.5 border-b" style={{ borderColor: 'var(--border)' }}>
                        {roomAttachments.length > 0 && (
                          <div className="flex items-center gap-1.5 flex-wrap">
                            {roomAttachments.map((att) => (
                              <span
                                key={att.id}
                                className="inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-md border text-[11px]"
                                style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--text)' }}
                                title={att.path || att.note || att.name}
                              >
                                <span
                                  className="text-[9.5px] px-1 rounded font-medium"
                                  style={{
                                    background: att.content ? 'rgba(45,164,78,0.16)' : att.path ? 'rgba(88,166,255,0.16)' : 'rgba(240,160,32,0.16)',
                                    color: att.content ? '#2da44e' : att.path ? 'var(--accent)' : 'var(--appr)',
                                  }}
                                >
                                  {att.content ? '内联' : att.path ? '路径' : '提示'}
                                </span>
                                <span className="truncate max-w-[180px]">{att.name}</span>
                                {att.sizeBytes ? <span className="text-[10px] opacity-65">{formatBytes(att.sizeBytes)}</span> : null}
                                <button
                                  type="button"
                                  onClick={() => setRoomAttachments((prev) => prev.filter((x) => x.id !== att.id))}
                                  className="p-0.5 rounded hover:opacity-75 cursor-pointer"
                                  style={{ color: 'var(--muted)' }}
                                >
                                  <X className="w-3 h-3" />
                                </button>
                              </span>
                            ))}
                          </div>
                        )}
                        {roomShowPathBar && (
                          <div className="flex items-center gap-1.5">
                            <input
                              value={roomPathDraft}
                              onChange={(e) => setRoomPathDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  handleAddRoomPath();
                                } else if (e.key === 'Escape') {
                                  setRoomShowPathBar(false);
                                }
                              }}
                              placeholder="粘贴本机文件绝对路径，回车添加到讨论组消息"
                              className="flex-1 rounded-lg border px-2.5 py-1 text-[11.5px] outline-none"
                              style={{ background: 'var(--panel)', borderColor: 'var(--border)', color: 'var(--text)' }}
                              autoFocus
                            />
                            <button
                              type="button"
                              disabled={!roomPathDraft.trim()}
                              onClick={handleAddRoomPath}
                              className="px-2.5 py-1 rounded-lg text-[11px] font-medium cursor-pointer disabled:opacity-40"
                              style={{ background: 'var(--accent)', color: '#fff' }}
                            >
                              添加
                            </button>
                            <button
                              type="button"
                              onClick={() => setRoomShowPathBar(false)}
                              className="p-1 cursor-pointer"
                              style={{ color: 'var(--muted)' }}
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                    <div className="flex items-end gap-2">
                      <button
                        type="button"
                        disabled={roomBusy}
                        onClick={() => roomFileInputRef.current?.click()}
                        className="p-1.5 rounded-lg border cursor-pointer hover:opacity-85 disabled:opacity-40 shrink-0"
                        style={{ background: 'var(--panel-2)', borderColor: 'var(--border)', color: 'var(--muted)' }}
                        title="附带本地小文本/代码/MD/JSON 文件发进讨论组（≤32KB 跨机直读）"
                      >
                        <Paperclip className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={roomBusy}
                        onClick={() => setRoomShowPathBar((v) => !v)}
                        className="p-1.5 rounded-lg border cursor-pointer hover:opacity-85 disabled:opacity-40 shrink-0"
                        style={{
                          background: roomShowPathBar ? 'rgba(88,166,255,0.16)' : 'var(--panel-2)',
                          borderColor: roomShowPathBar ? 'var(--accent)' : 'var(--border)',
                          color: roomShowPathBar ? 'var(--accent)' : 'var(--muted)',
                        }}
                        title="粘贴本机文件绝对路径发进讨论组（同机直读，不限文件大小）"
                      >
                        <FolderPlus className="w-3.5 h-3.5" />
                      </button>
                      <input
                        ref={roomFileInputRef}
                        type="file"
                        multiple
                        className="hidden"
                        onChange={(e) => void handlePickRoomFiles(e.target.files)}
                      />
                      <textarea
                        data-testid="room-composer-input"
                        rows={1}
                        value={currentDraft.text}
                        disabled={roomBusy}
                        onChange={(e) => {
                          const val = e.target.value;
                          updateRoomDraft(activeRoom.roomId, (d) => ({ ...d, text: val }));
                        }}
                        onCompositionStart={() => (roomComposingRef.current = true)}
                        onCompositionEnd={() => (roomComposingRef.current = false)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.shiftKey && !roomComposingRef.current && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                            e.preventDefault();
                            sendRoomMessage();
                          }
                        }}
                        placeholder={
                          activeRoom.status === 'executing'
                            ? '直接输入默认与 🧠 主脑（DSH Flash）对话或下令；输入「@成员 内容」直通指定工兵，「@所有人」通知全员'
                            : activeRoom.status === 'active'
                              ? '直接输入默认找 🧠 主脑（DSH Flash）沟通或统筹；输入「@所有人」注入全员讨论，「@成员 内容」直通指定成员'
                              : '直接输入默认由 🧠 主脑（DSH Flash）答复或推进；输入「@所有人」唤醒全员讨论，「@成员 执行…」直接派单'
                        }
                        className="flex-1 bg-transparent text-[13.5px] resize-none outline-none leading-6 max-h-28"
                        style={{ color: 'var(--text)' }}
                      />
                      <button
                        data-testid="room-composer-send"
                        disabled={roomBusy || (!currentDraft.text.trim() && roomAttachments.length === 0)}
                        onClick={sendRoomMessage}
                        className="w-8 h-8 rounded-full inline-flex items-center justify-center cursor-pointer disabled:opacity-35 shrink-0"
                        style={{ background: 'var(--text)', color: 'var(--bg)' }}
                        title="发送到讨论组（Enter）"
                      >
                        {roomBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <ArrowUp className="w-4 h-4" />}
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </>
          );
        })()}
      </main>

      {/* ==================== 并排对照右屏（空间不足时自动切为覆盖抽屉，绝不挤压中央正文） ==================== */}
      {splitTarget && rightPaneAsDrawer && (
        <div
          data-testid="right-drawer-backdrop"
          className="fixed inset-0 z-30"
          style={{ background: 'rgba(0,0,0,0.32)' }}
          onClick={() => setSplitTarget(null)}
        />
      )}
      {splitTarget && (
        rightPaneAsDrawer ? (
          <div
            data-testid="right-drawer-container"
            className="fixed inset-y-0 right-0 z-40 w-[min(460px,88vw)] max-w-full flex"
          >
            <SplitSessionPane
              drawerMode
              target={splitTarget}
              sessions={sessions.filter((s) => s.sessionId !== brainSessionId && !hiddenKeys.has(s.key))}
              onChangeTarget={(next) => setSplitTarget(next)}
              onClose={() => setSplitTarget(null)}
              onForwardMessage={(sourceLabel, tgt, m) =>
                setForwardDraft({
                  sourceLabel,
                  fromNodeId: tgt.nodeId,
                  fromTool: tgt.tool,
                  fromSessionId: tgt.sessionId,
                  text: m.text,
                })
              }
              onRefreshSessions={() => void refreshSessions(true)}
              onToast={pushToast}
            />
          </div>
        ) : (
          <SplitSessionPane
            target={splitTarget}
            sessions={sessions.filter((s) => s.sessionId !== brainSessionId && !hiddenKeys.has(s.key))}
            onChangeTarget={(next) => setSplitTarget(next)}
            onClose={() => setSplitTarget(null)}
            onForwardMessage={(sourceLabel, tgt, m) =>
              setForwardDraft({
                sourceLabel,
                fromNodeId: tgt.nodeId,
                fromTool: tgt.tool,
                fromSessionId: tgt.sessionId,
                text: m.text,
              })
            }
            onRefreshSessions={() => void refreshSessions(true)}
            onToast={pushToast}
          />
        )
      )}

      {/* ==================== 最右栏：当前会话的产物与代码改动预览（窄屏自动切为覆盖抽屉） ==================== */}
      {!splitTarget && active.kind === 'session' && artifactOpen && rightPaneAsDrawer && (
        <div
          className="fixed inset-0 z-30"
          style={{ background: 'rgba(0,0,0,0.32)' }}
          onClick={() => setArtifactOpen(false)}
        />
      )}
      {!splitTarget && active.kind === 'session' && artifactOpen && (
        rightPaneAsDrawer ? (
          <div className="fixed inset-y-0 right-0 z-40 w-[min(420px,88vw)] max-w-full flex">
            <ArtifactDrawer
              drawerMode
              nodeId={active.nodeId}
              cwd={detail?.session.cwd}
              artifacts={detail?.artifacts ?? []}
              onClose={() => setArtifactOpen(false)}
              onToast={pushToast}
            />
          </div>
        ) : (
          <ArtifactDrawer
            nodeId={active.nodeId}
            cwd={detail?.session.cwd}
            artifacts={detail?.artifacts ?? []}
            onClose={() => setArtifactOpen(false)}
            onToast={pushToast}
          />
        )
      )}

      {/* ==================== 极简弹窗 ==================== */}
      {newChatOpen && (
        <NewChatModal nodes={nodes} onClose={() => setNewChatOpen(false)} onCreate={handleCreateNewChat} />
      )}
      {dualChatOpen && (
        <CreateGroupChatModal
          nodes={nodes}
          sessions={sessions.filter((s) => s.sessionId !== brainSessionId && !hiddenKeys.has(s.key))}
          initialDraft={groupDraft}
          onClose={() => {
            setDualChatOpen(false);
            setGroupDraft(null);
          }}
          onRefreshSessions={() => refreshSessions(true)}
          onCreate={async (opts) => {
            try {
              const res = await createGroupChat({
                topic: opts.topic,
                sourceRoomId: groupDraft?.sourceRoomId,
                squadPreset: opts.squadPreset,
                maxRounds: opts.maxRounds,
                allowFallback: opts.allowFallback,
                members: opts.members,
              });
              await refreshSnapshot();
              setActive({ kind: 'room', roomId: res.room.roomId });
              setSplitTarget(null);
              setFollowRoomSpeaker(false);
              pushToast('ok', groupDraft?.sourceRoomId ? '已在同一群创建新话题，沿用原成员。' : `已创建 ${opts.members.length} 人群，成员将在话题中讨论。`);
            } catch (err) {
              pushToast('err', err instanceof Error ? err.message : '拉起讨论组失败');
            }
          }}
        />
      )}
      {forwardDraft && (
        <ForwardModal
          sourceLabel={forwardDraft.sourceLabel}
          sourceTool={forwardDraft.fromTool}
          previewText={forwardDraft.text}
          availableArtifacts={forwardDraft.availableArtifacts}
          sessions={sessions}
          nodes={nodes}
          onClose={() => setForwardDraft(null)}
          onConfirm={handleConfirmForward}
        />
      )}
      <SettingsModal onRefreshSnapshot={refreshSnapshot} />

      {/* 右上角轻量提示 */}
      <div className="fixed top-14 right-4 z-50 space-y-2 pointer-events-none">
        {toasts.map((t) => (
          <div
            key={t.id}
            className="px-3 py-2 rounded-lg border text-xs shadow-lg max-w-sm"
            style={{
              background: 'var(--panel)',
              borderColor:
                t.kind === 'err' ? 'var(--fail)' : t.kind === 'ok' ? 'var(--run)' : t.kind === 'warn' ? 'var(--appr)' : 'var(--accent)',
            }}
          >
            {t.text}
          </div>
        ))}
      </div>
    </div>
  );
}
