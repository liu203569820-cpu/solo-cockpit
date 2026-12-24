// 本机受信 Worker 专用。调用者先验单聊本人、卡片归属、时效和一次性确认。
// 不注册路由、不启动 Hub，不导出任意 URL、通用 HTTP 请求或凭据。
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const failure = (status, message) => Object.assign(new Error(message), { status });
function id(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw failure(400, '对象编号不合法');
  return value;
}

async function call(path, body) {
  let config;
  try {
    const directory = process.env.COCKPIT_DATA_DIR || resolve(import.meta.dirname, '../../../.cockpit-data/hub');
    config = JSON.parse((await readFile(resolve(directory, 'bootstrap/local-credentials.json'), 'utf8')).replace(/^\uFEFF/, ''));
  } catch {
    throw failure(503, '本机 Hub 桌面桥接尚未就绪');
  }
  if (typeof config?.hubUrl !== 'string' || !/^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/.test(config.hubUrl)
      || typeof config.desktopBridgeToken !== 'string' || !config.desktopBridgeToken.startsWith('cockpit_dsh_')) {
    throw failure(503, '本机 Hub 桌面桥接不可用');
  }
  let response;
  try {
    response = await fetch(config.hubUrl.replace(/\/$/, '') + '/api/rooms' + path, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(6000),
      headers: { 'x-cockpit-desktop-bridge': config.desktopBridgeToken, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw failure(0, '未收到 Hub 回执，请先核对原请求');
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw failure(response.status, response.status === 409 ? '状态或版本有变，请刷新核对' : '本机 Hub 未确认操作');
  }
  const result = await response.json().catch(() => null);
  if (!result || (body !== undefined && result.ok !== true)) throw failure(0, 'Hub 回执不完整，请先核对原请求');
  return result;
}

function view(room) {
  const { roomId, topic, question, status, topicStage, topicPaused, topicWithdrawn, revision, hostTerm, proposalVersion, decisions = [] } = room;
  return { roomId, topic, title: topic, question, status, topicStage, topicPaused, topicWithdrawn, revision, hostTerm, proposalVersion, decisions };
}

export function createMobileBridge() {
  return Object.freeze({
    async listRooms() {
      return (await call('')).rooms.map(view);
    },
    async getRoom(roomId) {
      return view((await call('/' + id(roomId))).room);
    },
    async listDrafts(roomId) {
      return call('/' + id(roomId) + '/studio/dispatch-candidates');
    },
    async decide(roomId, decisionId, input) {
      // 使用 V2 独立路径，旧版 /decide 会将意见误当成执行指令。
      const result = await call('/' + id(roomId) + '/decisions/' + id(decisionId) + '/respond-v2', { ...input });
      const { decision, brainRequest } = result;
      return { ok: true, decision, brainRequest: brainRequest && { requestId: brainRequest.requestId, status: brainRequest.status } };
    },
    async interject(roomId, input) {
      return call('/' + id(roomId) + '/interjections', { ...input });
    },
    async confirmDispatch(roomId, input) {
      const { groupId, dispatched, queuedByDep, manualPickup, blocked } = await call('/' + id(roomId) + '/studio/confirm-dispatch', { ...input });
      return { ok: true, groupId, dispatched, queuedByDep, manualPickup, blocked };
    },
  });
}
