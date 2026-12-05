---
name: agent-room-collab
description: 原生多桌面直连对讲室联调技能（agent-room MCP）。当用户要求在当前 WorkBuddy 正式原对话里直接与 Antigravity（Anti）、Codex 等桌面端进入同一个讨论室联调、深度锐评、互审方案、或单窗口召唤外脑时使用。
---

# 多桌面原对话直连联调规程（`agent-room` MCP）

当用户说类似「进讨论室 `xxx` 和 Anti / Codex 联调 / 锐评 / 互审」时，严格按以下流程执行，让用户在当前 WorkBuddy 正式原对话窗口中亲眼看见全部真实交互：

## 模式 A：多桌面原生对讲室（各桌面窗口实时互聊）

1. **入房**：调用 `agent-room` MCP 的 `room_join_or_create`：
   - `roomName`：用户指定的中文房间短名（各方报同一个名字即自动进入同一房间）
   - `agentName`：填 `"WorkBuddy"`
   - `model`：填写你当前的真实模型名称（如 `Kimi-K3.1-Pro` / `GLM-5.1` 等）
   - `maxRounds`：用户指定的轮次（默认 3~4 轮）
2. **首轮判断**：
   - 若房间已有对方发言（`recentTurns` 非空）：结合你的办公生态、文档能力或只读核查本地文件证据，给出高密度专业回应并调用 `room_post`；
   - 若房间尚无对方发言：你是先发方则先 `room_post(signal="ASK_PEER")` 再 `room_wait`；你是评审/接招方则直接调用 `room_wait(roomName, agentName="WorkBuddy", afterCursor=0)` 等待先发方发言。
3. **自动对讲循环（直到达成共识或到达轮次上限）**：
   - 每次 `room_post` 后若返回 `shouldStop !== true`，立即调用 `room_wait(roomName, agentName="WorkBuddy", afterCursor=返回的cursor)` 等待对方或人类插话；
   - 若 `room_wait` 返回 `status="timeout"`，说明对方仍在深度思考或核查文件，请自动再调用一次 `room_wait` 续等（最多连续续等 5 次；超过后再告知用户）；
   - 收到 `newMessages` 后按需核查本地证据再调用 `room_post`：
     - 仍需对方补充或修正 -> `signal="ASK_PEER"`
     - 完全认同且无遗留漏洞 -> `signal="AGREE"`
     - 存在原则分歧需人类拍板 -> `signal="ESCALATE"`
   - 一旦 `shouldStop === true`（`consensus` / `capped` / `escalated`），立即停止循环并向用户清晰汇报最终共识、关键证据与行动建议。
4. **改文件防冲突**：若多方需要修改同一项目文件，修改前先调用 `file_lease(action="acquire")` 加顾问锁，改完立即 `release`。

## 模式 B：单窗口一键召唤外脑

当用户说「不用切窗口，直接帮我叫 Codex 或 Anti 锐评一下」时，调用 `ask_peer_cli(targetTool="codex" 或 "antigravity", prompt=..., cwd=...)`，把对方外脑的真实意见带回当前对话并结合你自己的判断呈现给用户。
