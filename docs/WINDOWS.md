# Windows 部署与桌面接入

在仓库根目录运行 README 中的三条命令。首次安装需要获取锁定版本的 npm 包；有完整 pnpm 缓存也可离线安装。本地构建和网页配对可先单独完成。

## 连接已有的桌面对话

1. **Codex**　打开并登录桌面版，确认有一个用于测试的原会话。本机先构建项目，再参考 [Codex MCP 片段](../agent-room-pack/mcp-snippets/codex-config.snippet.toml)。把占位符替换成本机 Node 可执行文件和源码工作区的绝对路径，例如工作区为 `D:/projects/solo-cockpit/solo-cockpit`。仅合并所需配置到实际 Codex 配置目录，重载后检查 `agent-room` 工具是否可见。
2. **Antigravity**　可先从原会话通过 [MCP 配置片段](../agent-room-pack/mcp-snippets/antigravity-mcp_config.snippet.json) 进同一房间。工作台主动将请求送到指定桌面会话，还需要 [Sidecar 模板](../antigravity-bridge/sidecars/dsh-bridge/sidecar.json.template) 和 [Stop Hook 片段](../antigravity-bridge/hooks.json.snippet.json)。按本机桌面版本的配置目录放置三个桥接脚本，渲染模板为 `sidecar.json`，保留现有钩子，然后在客户端启用桥接。用一条新请求确认目标 conversation 收到正文，且回复只回到目标群一次。
3. **WorkBuddy**　从 [WorkBuddy MCP 片段](../agent-room-pack/mcp-snippets/workbuddy-mcp.snippet.json) 合并配置。在原聊天手动取件、回帖，再在工作台核对请求和正文。桌面登录、能够读取记录、手动收发、CLI 自动唤醒各有自己的验收结果。
4. **DeepSeek Harness Desktop**　可选插件位于 [dsh-workbench](../solo-cockpit/packages/dsh-workbench/package.json)。核对该清单的宿主版本约束，备份实际 desktop profile 和已装插件，再看 [安装脚本](../solo-cockpit/scripts/install-dsh-workbench.ps1)。脚本会替换同名插件目录并更新 profile 依赖和 bundle。重启宿主后检查侧栏入口和对应 Hub。插件的定位文件、`SOLO_COCKPIT_ROOT` 和 profile 依赖可用于定位工作区。

各桌面所用的同房操作说明在 [agent-room-pack/skills](../agent-room-pack/skills)。首次联调可以让两个原聊天加入同一个自选房间名，分别发一条带不同标记的短消息，在两个原窗口及工作台核对发言人、顺序和正文。桌面版本更新后可用同样的方法复验。

## 本机数据与启动入口

- 默认地址为 `http://127.0.0.1:3721`。如端口已被占用，可在启动前设置 `$env:COCKPIT_PORT = '4821'`，并同步客户端连接地址。启动器会拒绝替换已有实例。
- `COCKPIT_DATA_DIR` 可指定独立的 Hub 数据目录。使用自定义目录时让该实例的 MCP 进程读取同一目录。配对文件同时包含其他本机凭据；操作时只取所需字段。群记录、队列、原会话内容和运行日志都留在使用者自己的运行环境里。主动给模型发送消息时，内容仍会流向所选客户端或模型服务。
- README 使用 `setup/start-core.mjs`。源码另保留开发用 `scripts/start-local.mjs`；该入口可能输出配对码、写剪贴板，并在检测到相关 CLI 时启动 Antigravity Remote Control。可选客户端集成的自启动路径也应在接入前核对。
- 需要回滚时，先停止本次启动的进程，按自己的备份恢复改过的客户端配置、钩子和插件。保留运行数据库与待核对请求，尤其是已经派发、尚未收到终态的任务。
