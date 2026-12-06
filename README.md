# Solo Cockpit

**让已经打开的 AI 桌面会话，在同一个群里把工作做完。**

Codex 已经跟你改了半天代码，Antigravity 也在另一个窗口里看过设计。现在想让它们互相评审，通常得重新解释背景、复制回答，再自己判断双方说的是不是同一版。Solo Cockpit 把这两段已有会话接进一个 Windows 本地工作台。你可以在群里问一个问题，让一个成员实现、另一个成员验收，沿着同一条讨论记录回看依据。

## 从桌面原会话到独立验收

**选已有会话入群。** 在「拉群」窗口勾选已了解实现细节的 Codex 会话，再加上负责验收的 Antigravity 会话。两位成员和本轮目标可以在发起讨论前一起核对。

![拉群窗口已选中 Codex 的导出逻辑会话和 Antigravity 的兼容性验收会话](docs/session-picker.png)

**在群里对齐交付条件。** Codex 提出空表导出的改动，Antigravity 要求用「有数据」和「仅表头」两种样例复核。每条发言都带编号，方便回头引用。

![群聊中的三个编号发言，记录了导出功能的验收条件和两位成员的分工](docs/discussion-demo.png)

**查看哪项工作在等验收。** 点开「空表导出保留表头」，可以同时看到 Codex 交回的文件、独立验收人 Antigravity 和要核对的列数、列名与顺序。

![分工与执行泳道中三项任务处于不同阶段，展开的任务显示交件版本和独立验收人](docs/workflow-lanes.png)

*以上为实际工作台的浏览器截图。会话、发言、交付和验收状态均为演示数据。*

## 什么情况下值得用

| 你遇到的问题 | 在 Solo Cockpit 里怎么做 |
| --- | --- |
| “另一个 AI 已经看过这份代码，我不想重讲一遍。” | 把已接入的桌面原会话选为讨论成员。成员沿用自己的会话历史，互相看到发到群里的材料。 |
| “我想知道为什么采用这个方案，谁来验收。” | 讨论中的发言有编号。把采纳的意见、交付物和验收条件写进分工，确认后交给对应成员，安排另一名成员复核。 |
| “窗口断了，到底是没执行，还是执行完没回群？” | 按原请求和原会话查最后一条有证据的动作。如果终态仍不清楚，保留待核对记录，避免把同一份工作再派一次。 |
| “两个 AI 在改同一个仓库，我想先看差异。” | 代码任务可以绑定独立 Git 工作树，在工作室查看改动及归属，再决定是否接收。具体写入范围取决于执行端的能力与任务授权。 |

工作室支持分别改派负责人和独立验收人。若把任务交给原验收人，工作台会选择另一位成员复核，并刷新执行泳道。改派沿用任务已获准的写目录，新的工作目录需由操作者明确授权。

Codex 原会话被写锁占用时，默认由操作者决定是否重启桌面客户端。Windows 使用者可在启动 Runner 前设置 `COCKPIT_AUTO_RELEASE_CODEX_LOCK=1`，允许 Runner 在完成空闲状态检查后尝试一次重启并重连。

## 和 Orca 怎么选

这里比较的是 **stablyai/orca**。Orca 自身也是桌面开发环境，支持终端 Agent、Git 工作树、差异审阅和桌面应用操作。它的典型用法是给并行编码任务分配工作树，各自启动 Agent，再集中看改动。[Orca 项目](https://github.com/stablyai/orca) · [Orca 的首次工作会话](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/first-session.mdx)

**如果你手里有三个独立代码任务，想分头跑、一起审 Diff，Orca 的工作树流程很直接。如果你已经有几段各自掌握背景的桌面对话，希望它们互相追问、引用原话、确认分工并把结果送回原群，这正是 Solo Cockpit 的使用场景。** 两者的区别在于从哪里开始协作，以及最后到哪里核对结果。Solo Cockpit 的部分桌面连接在底层也使用命令行协议。比较依据是 Orca 的官方资料和本项目实现，未做双方性能跑分。

## Windows 快速开始

准备 Node.js 24、pnpm 和 Git for Windows，并确认它们在 PowerShell 的 PATH 中。本候选版在 Node.js 24.22.3、pnpm 12.23.0 上完成构建验证。从包含本 README 的仓库根目录执行：

```powershell
.\setup\deploy.ps1 -ValidateOnly
.\setup\deploy.ps1
node .\setup\start-core.mjs
```

第一条校验文件和本机环境。第二条按锁文件安装依赖、构建并运行回归测试。第三条在前台启动 Hub 与本机 Runner。浏览器打开 `http://127.0.0.1:3721`，从本机 `solo-cockpit\.cockpit-data\hub\bootstrap\local-credentials.json` 读取 **humanPairingCode** 完成配对。用 `Ctrl+C` 停止前台启动器；再次启动并沿用已有数据时，核对待办后执行 `node .\setup\start-core.mjs --reuse-data`。

新装后会话列表可能为空。先按接入指南连接你使用的客户端，再点击「拉群」，选一个已有会话作为成员，从一个只读评审问题开始。核心启动器只绑定本机回环，WorkBuddy 自动派发默认关闭。真实模型使用各客户端自己的登录、权限及额度。[Windows 桌面接入指南](docs/WINDOWS.md)

## 可接入哪些客户端

| 客户端 | 接入方式 | 使用边界 |
| --- | --- | --- |
| Codex Desktop | 通过 `codex app-server` 定位或续用指定 thread；可在原聊天挂载 `agent-room` MCP | 原会话占用、登录和本机版本会影响可用操作。 |
| Antigravity Desktop | Sidecar 把请求投递到指定 conversation，Stop Hook 将该轮回复送回；可挂载同房 MCP | 需要兼容的桌面版、已启用的 Sidecar 和可用的回执通道。 |
| WorkBuddy | 支持原会话手动取件、回帖与核对；另有 CLI 接力适配 | 手动收发有历史实机记录。自动唤醒、续聊和写入能力需要在目标电脑分别验收。 |
| DeepSeek Harness Desktop | 可在桌面侧栏嵌入同一套工作台 | 属于可选宿主集成，需要另装工作台插件并核对宿主版本。 |

## 代码与许可

`solo-cockpit/` 是 pnpm 工作区，含 Hub、Node Runner、Web 前端和 DSH 插件。`setup/` 提供 Windows 校验、部署和启动入口。`agent-room-pack/` 与 `antigravity-bridge/` 提供客户端配置模板和桥接源码。

Solo Cockpit 的原创代码与随附原创文档采用 Apache License 2.0。第三方组件和材料沿用各自的条款。[项目许可证](LICENSE) · [两处设计参考的来源核查](docs/PROVENANCE.md) · [依赖与第三方声明](docs/THIRD-PARTY.md) · [本次验证、隐私和许可审阅](docs/RELEASE-REVIEW.md)
