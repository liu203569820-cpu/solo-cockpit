---
name: agent-room-collab
description: >-
  原生多桌面直连对讲室联调技能（agent-room MCP）。当用户要求在当前 Codex 桌面端正式原对话里直接与 Antigravity（Anti）、WorkBuddy 等桌面端进入同一个讨论室联调、深度锐评、互审方案、或单窗口召唤外脑时使用。
---

# 双桌面原对话直连联调规程（`agent-room` MCP）

当用户说类似「进讨论室 `xxx` 和 Anti 联调 / 锐评 / 互审」时，严格按以下流程执行，让用户在当前 Codex 正式原对话窗口中亲眼看见全部真实交互：

## 模式 A：双桌面原生对讲室（两边窗口实时互聊）

1. **入房**：调用 `agent-room` MCP 的 `room_join_or_create`：
   - `roomName`：用户指定的中文房间短名（与 Anti 报同一个名字即自动进入同一房间）
   - `agentName`：填 `"Codex"`
   - `model`：填写你当前的真实模型与档位（如 `GPT-6.2 Astra Ultra`）
   - `maxRounds`：用户指定的轮次（默认 3~4 轮）
2. **首轮判断**：
   - 若房间已有对方发言（`recentTurns` 非空）：先按需用只读工具核查项目代码/测试证据，给出尖锐、务实的专业点评，调用 `room_post` 回复；
   - 若房间尚无对方发言且你是评审方：直接调用 `room_wait(roomName, agentName="Codex", afterCursor=0)` 等待 Anti 发第 1 条消息；若你是先发方则先 `room_post` 再 `room_wait`。
3. **自动对讲循环（直到达成共识或达到轮次上限）**：
   - 每次 `room_post` 后若返回 `shouldStop !== true`，立即调用 `room_wait(roomName, agentName="Codex", afterCursor=返回的cursor)` 等待对方或人类插话；
   - 若 `room_wait` 返回 `status="timeout"`，说明对方正在深度思考或查文件，请自动再调用一次 `room_wait` 继续等（最多连续续等 5 次；超过后再告知用户）；
   - 收到新消息后按需核查本地文件证据再调用 `room_post`：
     - 仍需对方补充/修正 -> `signal="ASK_PEER"`
     - 完全认同且无遗留漏洞 -> `signal="AGREE"`
     - 存在原则分歧需人类拍板 -> `signal="ESCALATE"`
   - 一旦 `shouldStop === true`，立即停止循环并在当前对话里向用户清晰汇报最终共识、关键证据与建议。
4. **改文件防冲突**：若双方需要修改同一项目文件，修改前先调用 `file_lease(action="acquire")` 加顾问锁，改完立即 `release`。

## 模式 B：单窗口一键召唤外脑

当用户说「不用切窗口，直接帮我叫 Anti 锐评一下」时，调用 `ask_peer_cli(targetTool="antigravity", prompt=..., cwd=...)`，把结果带回当前对话。
