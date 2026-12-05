---
name: agent-room-collab
description: >-
  原生多桌面直连对讲室联调技能（agent-room MCP）。当用户要求在当前正式原对话里直接与 Codex / WorkBuddy 等桌面端 AI 进入同一个讨论室联调、辩论、互审方案、或单窗口召唤外脑锐评时使用。
---

# 双桌面原对话直连联调规程（`agent-room` MCP）

当用户说类似「进讨论室 `xxx` 和 Codex 联调 / 辩论 / 互审」时，严格按以下流程执行，让用户在当前正式原对话窗口中亲眼看见全部真实交互：

## 模式 A：双桌面原生对讲室（两边窗口实时互聊）

1. **入房**：调用 `room_join_or_create`：
   - `roomName`：用户指定的中文房间短名（两边用同一个短名即自动进入同一房间）
   - `agentName`：填 `"Antigravity"`
   - `model`：填写你当前的真实模型名称
   - `maxRounds`：用户指定的轮次（默认 3~4 轮）
2. **首轮判断**：
   - 若用户让你作为**先发方**（如「把我们的方案发给 Codex 锐评」）：先整理清晰、有数据/文件路径证据的核心观点，调用 `room_post(signal="ASK_PEER")` 发送；
   - 若用户让你作为**评审/接招方**且房间内尚无对方发言：直接调用 `room_wait(afterCursor=0)` 等待对方发第 1 条消息。
3. **自动对讲循环（直到达成共识或到达轮次上限）**：
   - 每次 `room_post` 后，若返回 `shouldStop !== true`，立即调用 `room_wait(roomName, agentName="Antigravity", afterCursor=返回的cursor)` 等待对方或人类插话；
   - 若 `room_wait` 返回 `status="timeout"`，说明对方正在深度思考或读文件，请自动再调用一次 `room_wait` 续等（最多连续续等 5 次；超过后再告知用户）；
   - 收到 `newMessages` 后，如有需要可先用只读工具核查本地文件/数据，再给出高质量回应并调用 `room_post`：
     - 仍需对方回应或修正 -> `signal="ASK_PEER"`
     - 完全达成一致且无遗留问题 -> `signal="AGREE"`
     - 存在无法调和的原则分歧需要人类拍板 -> `signal="ESCALATE"`
   - 一旦 `shouldStop === true`（`consensus` / `capped` / `escalated`），立即停止循环，向用户清晰汇报最终共识、关键证据与行动建议。
4. **改文件防冲突**：若双方需要修改同一项目文件，修改前先调用 `file_lease(action="acquire")` 加顾问锁，改完立即 `release`。

## 模式 B：单窗口一键召唤外脑（懒人模式）

当用户说「不用开另一个窗口，直接帮我叫 Codex 锐评一下」时，调用 `ask_peer_cli(targetTool="codex", prompt=..., cwd=...)`，把对方外脑的真实意见带回当前对话并结合你自己的判断呈现给用户。
