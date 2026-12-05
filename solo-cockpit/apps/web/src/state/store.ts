import { create } from 'zustand';
import type {
  ApprovalRecord,
  BrainState,
  BudgetSummary,
  CommandRecord,
  EventRecord,
  GateResultRecord,
  LeaseRecord,
  NodeRecord,
  PlanRecord,
  RoomRecord,
  RoomTurnRecord,
  RunRecord,
  SnapshotResponse,
  StudioGroupRecord,
  StudioTaskRecord,
  TaskRecord,
} from '@cockpit/contracts';
import { eventStore } from '../core/event-store.js';

export type LayoutMode = 'command' | 'watch' | 'focus' | 'review';
export type DrawerTab = 'closed' | 'diff' | 'timeline' | 'nodes' | 'budget' | 'raw';

export interface RelayDraft {
  sourceTaskId: string;
  sourceLabel: string;
  text: string;
  targetTaskId?: string;
}

export interface ToastItem {
  id: string;
  kind: 'info' | 'ok' | 'warn' | 'err';
  text: string;
}

interface CockpitStore {
  authenticated: boolean;
  connectionStatus: 'connected' | 'reconnecting' | 'disconnected';
  reconnectAttempt: number;
  lastSyncedAt: number;
  streamId: string;
  snapshotSeq: number;

  theme: 'dark' | 'light';
  layoutMode: LayoutMode;
  brainOpen: boolean;
  drawerTab: DrawerTab;
  paletteOpen: boolean;
  newTaskOpen: boolean;
  autoDialogueOpen: boolean;
  settingsOpen: boolean;
  focusedPaneId: string | null; // taskId 或 roomId
  selectedInboxId: string | null;
  relayDraft: RelayDraft | null;
  toasts: ToastItem[];

  brain: BrainState | null;
  nodes: NodeRecord[];
  plans: PlanRecord[];
  tasks: TaskRecord[];
  leases: LeaseRecord[];
  runs: RunRecord[];
  rooms: RoomRecord[];
  roomTurns: RoomTurnRecord[];
  studioGroups: StudioGroupRecord[];
  studioTasks: StudioTaskRecord[];
  approvals: ApprovalRecord[];
  commands: CommandRecord[];
  budgets: BudgetSummary[];
  gateResults: GateResultRecord[];

  setAuthenticated: (v: boolean) => void;
  setConnectionStatus: (st: 'connected' | 'reconnecting' | 'disconnected', attempt?: number) => void;
  applySnapshot: (snap: SnapshotResponse) => void;
  applyEventBatch: (events: EventRecord[]) => void;
  setTheme: (t: 'dark' | 'light') => void;
  setLayoutMode: (m: LayoutMode) => void;
  toggleBrain: (force?: boolean) => void;
  setDrawerTab: (tab: DrawerTab) => void;
  setPaletteOpen: (open: boolean) => void;
  setNewTaskOpen: (open: boolean) => void;
  setAutoDialogueOpen: (open: boolean) => void;
  setSettingsOpen: (open: boolean) => void;
  setFocusedPane: (id: string | null) => void;
  setSelectedInbox: (id: string | null) => void;
  setRelayDraft: (draft: RelayDraft | null) => void;
  pushToast: (kind: ToastItem['kind'], text: string) => void;
  dismissToast: (id: string) => void;
}

export const useCockpitStore = create<CockpitStore>((set, get) => ({
  authenticated: false,
  connectionStatus: 'disconnected',
  reconnectAttempt: 0,
  lastSyncedAt: 0,
  streamId: '',
  snapshotSeq: 0,

  theme: (localStorage.getItem('cockpit_theme') as 'dark' | 'light') || 'light',
  layoutMode: 'watch',
  brainOpen: typeof window !== 'undefined' ? window.innerWidth >= 1120 : true,
  drawerTab: 'closed',
  paletteOpen: false,
  newTaskOpen: false,
  autoDialogueOpen: false,
  settingsOpen: false,
  focusedPaneId: null,
  selectedInboxId: null,
  relayDraft: null,
  toasts: [],

  brain: null,
  nodes: [],
  plans: [],
  tasks: [],
  leases: [],
  runs: [],
  rooms: [],
  roomTurns: [],
  studioGroups: [],
  studioTasks: [],
  approvals: [],
  commands: [],
  budgets: [],
  gateResults: [],

  setAuthenticated: (authenticated) => set({ authenticated }),
  setConnectionStatus: (connectionStatus, reconnectAttempt = 0) => set({ connectionStatus, reconnectAttempt }),

  applySnapshot: (snap) => {
    const current = get();
    if (current.streamId === snap.streamId && snap.snapshotSeq < current.snapshotSeq) return;
    eventStore.resetWithEvents(snap.recentEvents);
    set({
      streamId: snap.streamId,
      snapshotSeq: snap.snapshotSeq,
      lastSyncedAt: Date.now(),
      brain: snap.brain,
      nodes: snap.nodes,
      plans: snap.plans,
      tasks: snap.tasks,
      leases: snap.leases,
      runs: snap.runs,
      rooms: snap.rooms,
      roomTurns: snap.roomTurns,
      studioGroups: snap.studioGroups ?? [],
      studioTasks: snap.studioTasks ?? [],
      approvals: snap.approvals,
      commands: snap.commands,
      budgets: snap.budgets,
      gateResults: snap.gateResults,
    });
  },

  applyEventBatch: (events) => {
    eventStore.ingestBatch(events);
    set({ lastSyncedAt: Date.now() });
  },

  setTheme: (theme) => {
    localStorage.setItem('cockpit_theme', theme);
    document.documentElement.setAttribute('data-theme', theme);
    set({ theme });
  },
  setLayoutMode: (layoutMode) =>
    set((s) => ({
      layoutMode,
      brainOpen: layoutMode === 'command' ? true : layoutMode === 'review' ? false : s.brainOpen,
      drawerTab: layoutMode === 'review' ? 'diff' : s.drawerTab === 'diff' ? 'closed' : s.drawerTab,
    })),
  toggleBrain: (force) => set((s) => ({ brainOpen: force !== undefined ? force : !s.brainOpen })),
  setDrawerTab: (drawerTab) => set({ drawerTab }),
  setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
  setNewTaskOpen: (newTaskOpen) => set({ newTaskOpen }),
  setAutoDialogueOpen: (autoDialogueOpen) => set({ autoDialogueOpen }),
  setSettingsOpen: (settingsOpen) => set({ settingsOpen }),
  setFocusedPane: (focusedPaneId) => set({ focusedPaneId }),
  setSelectedInbox: (selectedInboxId) => set({ selectedInboxId }),
  setRelayDraft: (relayDraft) => set({ relayDraft }),
  pushToast: (kind, text) => {
    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    set((s) => ({ toasts: [...s.toasts.slice(-4), { id, kind, text }] }));
    setTimeout(() => {
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
    }, 4000);
  },
  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}));
