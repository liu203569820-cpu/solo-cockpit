import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type WorkspaceRecord, randomId } from '@cockpit/contracts';

export interface CockpitSettings {
  apiBaseUrl: string;
  brainModel: string;
  workerApiModel: string;
  apiKey: string; // 仅保存在本地受限 settings.json，对外接口一律脱敏
  workspaces: WorkspaceRecord[];
}

export interface PublicCockpitSettings {
  apiBaseUrl: string;
  brainModel: string;
  workerApiModel: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
  workspaces: WorkspaceRecord[];
  dshConfigPath: string;
  dshConnected: boolean;
  hermesConfigPath: string;
  hermesConnected: boolean;
  antigravityConnected: boolean;
  antigravityCliInstalled: boolean;
}

const DEFAULT_SETTINGS: CockpitSettings = {
  apiBaseUrl: 'https://api.deepseek.com/v1',
  brainModel: 'deepseek-chat',
  workerApiModel: 'deepseek-chat',
  apiKey: '',
  workspaces: [],
};

export class SettingsStore {
  private readonly filePath: string;
  private cache: CockpitSettings;

  constructor(dataDir: string) {
    this.filePath = join(dataDir, 'settings.json');
    this.cache = this.load();
  }

  private load(): CockpitSettings {
    if (!existsSync(this.filePath)) {
      return {
        ...DEFAULT_SETTINGS,
        apiBaseUrl: process.env.COCKPIT_BRAIN_BASE_URL ?? process.env.COCKPIT_API_BASE_URL ?? DEFAULT_SETTINGS.apiBaseUrl,
        brainModel: process.env.COCKPIT_BRAIN_MODEL ?? DEFAULT_SETTINGS.brainModel,
        workerApiModel: process.env.COCKPIT_API_MODEL ?? DEFAULT_SETTINGS.workerApiModel,
        apiKey: process.env.COCKPIT_BRAIN_API_KEY ?? process.env.COCKPIT_API_KEY ?? '',
      };
    }
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<CockpitSettings>;
      return {
        apiBaseUrl: parsed.apiBaseUrl || DEFAULT_SETTINGS.apiBaseUrl,
        brainModel: parsed.brainModel || DEFAULT_SETTINGS.brainModel,
        workerApiModel: parsed.workerApiModel || DEFAULT_SETTINGS.workerApiModel,
        apiKey: parsed.apiKey ?? '',
        workspaces: Array.isArray(parsed.workspaces) ? parsed.workspaces : [],
      };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  public getInternal(): CockpitSettings {
    return this.cache;
  }

  public getPublic(): PublicCockpitSettings {
    const dshConfigPath = join(process.env.USERPROFILE ?? '', '.dsh', 'profiles', 'desktop', 'cordis.patch.yml');
    let dshConnected = false;
    if (dshConfigPath && existsSync(dshConfigPath)) {
      try {
        const raw = readFileSync(dshConfigPath, 'utf8');
        dshConnected = /"id":"mcp-solo_cockpit"[^}]*"disabled":false/.test(raw);
      } catch {
        // ignore
      }
    }
    const hermesConfigPath = join(process.env.LOCALAPPDATA ?? '', 'hermes', 'config.yaml');
    let hermesConnected = false;
    if (hermesConfigPath && existsSync(hermesConfigPath)) {
      try {
        const raw = readFileSync(hermesConfigPath, 'utf8');
        hermesConnected = /^\s{2}solo_cockpit:/m.test(raw);
      } catch {
        // ignore
      }
    }
    const agyDbPath = join(process.env.USERPROFILE ?? '', '.gemini', 'antigravity', 'conversation_summaries.db');
    const agyBrainDir = join(process.env.USERPROFILE ?? '', '.gemini', 'antigravity', 'brain');
    const antigravityConnected = Boolean(process.env.USERPROFILE) && (existsSync(agyDbPath) || existsSync(agyBrainDir));
    const agyExePath = join(process.env.LOCALAPPDATA ?? '', 'agy', 'bin', 'agy.exe');
    const antigravityCliInstalled = Boolean(process.env.LOCALAPPDATA) && existsSync(agyExePath);

    const key = this.cache.apiKey;
    const masked = key.length >= 8 ? `${key.slice(0, 4)}****${key.slice(-4)}` : key ? '****' : '';
    return {
      apiBaseUrl: this.cache.apiBaseUrl,
      brainModel: this.cache.brainModel,
      workerApiModel: this.cache.workerApiModel,
      hasApiKey: Boolean(key),
      apiKeyMasked: masked,
      workspaces: this.cache.workspaces,
      dshConfigPath,
      dshConnected,
      hermesConfigPath,
      hermesConnected,
      antigravityConnected,
      antigravityCliInstalled,
    };
  }

  public update(patch: {
    apiBaseUrl?: string;
    brainModel?: string;
    workerApiModel?: string;
    apiKey?: string;
    clearApiKey?: boolean;
    addWorkspace?: { name: string; repoPath: string; defaultBranch?: string; gateCommand?: string; nodeId?: string };
    removeWorkspaceId?: string;
  }): PublicCockpitSettings {
    const next: CockpitSettings = {
      ...this.cache,
      workspaces: [...this.cache.workspaces],
    };
    if (patch.apiBaseUrl !== undefined && patch.apiBaseUrl.trim()) next.apiBaseUrl = patch.apiBaseUrl.trim();
    if (patch.brainModel !== undefined && patch.brainModel.trim()) next.brainModel = patch.brainModel.trim();
    if (patch.workerApiModel !== undefined && patch.workerApiModel.trim()) next.workerApiModel = patch.workerApiModel.trim();
    if (patch.clearApiKey) next.apiKey = '';
    else if (patch.apiKey !== undefined && patch.apiKey.trim()) next.apiKey = patch.apiKey.trim();

    if (patch.addWorkspace && patch.addWorkspace.repoPath.trim()) {
      const wsId = randomId('ws', 5);
      const repoPath = patch.addWorkspace.repoPath.trim();
      const name = patch.addWorkspace.name.trim() || repoPath.split(/[\\/]/).filter(Boolean).pop() || wsId;
      const gateCmd = patch.addWorkspace.gateCommand?.trim() || 'pnpm test';
      next.workspaces.push({
        workspaceId: wsId,
        nodeId: patch.addWorkspace.nodeId?.trim() || 'local-win11',
        name,
        repoPath,
        defaultBranch: patch.addWorkspace.defaultBranch?.trim() || 'main',
        allowedGates: [{ gateId: 'default-gate', label: '默认测试门禁', command: gateCmd, protectedPaths: [] }],
        allowedDestinations: ['local-win11'],
      });
    }
    if (patch.removeWorkspaceId) {
      next.workspaces = next.workspaces.filter((w) => w.workspaceId !== patch.removeWorkspaceId);
    }

    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, this.filePath);
    this.cache = next;
    return this.getPublic();
  }
}
