# 设计参考与来源核查

## 决策卡 V2

[讨论提示与输出格式](../solo-cockpit/apps/hub/src/room-brain.ts)明确写明参考了单向门与双向门的决策分类，以及 [gstack](https://github.com/garrytan/gstack) 的 ELI10 简报方式。前者用来提示决定是否容易撤回，后者要求用易懂的话讲清取舍。本项目把这些要求写入房间讨论提示，并由 Hub、共享契约和 Web 组件处理选项、版本与人工确认。锁文件未增加 gstack 依赖。未获得全部起草记录，不能据此断言所有提示词均独立起草。上游的 [MIT 许可与署名](https://github.com/garrytan/gstack/blob/main/LICENSE) 见下方。

<details>
<summary>gstack · MIT License</summary>

```text
MIT License

Copyright (c) 2026 Garry Tan

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

</details>

## 文件顾问锁与外部 CLI 调用的来源核查

核查日期为 2026-12-05。核查对象是候选版的两个 MCP 工具、相关调用链及三份桌面协作技能。结论针对可复核的版本和记录。

| 工具 | 实现来源判断 | 提示词来源判断 |
| --- | --- | --- |
| `file_lease` | 源码注明参考 MCP Agent Mail 的文件预约概念。已核对版本显示两套不同的实现，未发现这项功能复制上游代码的证据。开发同期的上游版本留有核查缺口。 | 本地工具说明使用 Solo Cockpit 的房间名、成员名及本机具体路径。与已核对的标准 MIT 快照未见有辨识度的同文；无法追溯首稿中每句话的来源。 |
| `ask_peer_cli` | 源码注明参考 PAL clink 的使用方式。本地工具把调用者的问题交给自己的 Hub 和 Runner，未发现引入 PAL 的实现或对其 CLI 注册机制的移植。 | 与 PAL 的四份 clink 角色提示词均做过对照，未发现原文移入。WorkBuddy 技能还留有完整的本地写入记录。 |

## 开发记录能证明什么

- 2026-11-26 18:09（北京时间）的一次 Antigravity 源文件回读中，两个工具均已存在。记录可见文件锁实现，也可见跨工具调用向本项目的 `/api/sessions/send` 提交调用者传入的 `prompt`。这是目前找到的早期成品记录；最初创建文件时的输入与编辑过程尚未找到。
- 当天随后有明确的工具调用，将 WorkBuddy 加入既有适配器。写入项目版 WorkBuddy 协作技能的完整正文与当前文件一致（统一换行并忽略首尾空白）。同批记录还保留了 Codex 和 Antigravity 两份既有技能的局部修改，可对应现版开头的描述。这两份技能的完整首稿尚未找到。[三端协作技能](../agent-room-pack/skills)
- 2026-11-27 的本地 Git 快照 `c60750c` 已含两个工具。该快照与候选版中的文件锁方法及两份工具定义分别比对一致。跨工具调用从当时直接发送本地 HTTP 请求整理为调用公共辅助函数，端点及用户消息字段相同。12 月讨论中“借鉴设计”的发言只能说明当时的决定，不能替代首次编写记录。

## 实现与提示词如何对照

**MCP Agent Mail。** 标准 MIT 历史快照中的 Python 工具按项目和一组路径模式预约文件，可指定预约是否独占。本项目则在自己的 SQLite 事务中按规范化的单个路径检查持有者、写入到期时间、处理释放，并按房间列出锁。两者都用持有者和超时控制协作，这一共同点说明了被借鉴的设计。[本地实现](../solo-cockpit/apps/hub/src/agent-room-mcp.ts) · [上游历史实现](https://github.com/Dicklesworthstone/mcp_agent_mail/blob/18036e94ce1a1eef5dc8797cd7463668776746f0/src/mcp_agent_mail/app.py#L8253)

**MCP Agent Mail 的版本缺口。** 逐文本比对使用许可变更前的提交 `18036e94`。截至上述本地回读时间，上游能定位到提交 `0c5ee1f9`。Git 文件对象显示，届时的实现、模型、README 及 AGENTS 指南均与早期快照有变化。该版 LICENSE 已含针对 OpenAI、Anthropic 等主体的附加限制；本次对该版核查了许可及版本元数据，未将其源码与提示词纳入逐文本比对。无法据此证明所有同期文件都无重合，也未找到证据说明原作者究竟查看了哪个提交。[历史 MIT 文本](https://github.com/Dicklesworthstone/mcp_agent_mail/blob/18036e94ce1a1eef5dc8797cd7463668776746f0/LICENSE) · [开发同期版本的许可](https://github.com/Dicklesworthstone/mcp_agent_mail/blob/0c5ee1f9832d765cdd3bb38357490d58e8310297/LICENSE)

**PAL clink。** 固定版本 `7afc7c1c` 的实现从注册表匹配 CLI 与角色，读取磁盘上的角色提示词，再交给对应执行器。Solo Cockpit 的 `ask_peer_cli` 接收调用者填写的 `prompt`，传给 Hub 的会话发送接口，随后进入本项目的 `sessions.send` 节点调用。源码未使用 PAL 的角色注册表、解析器或四个 clink 角色提示文件。对照了这四份英文提示词的输出约定，以及本地技能的入房、回帖、等待、顾问锁和外部评审流程。[PAL 实现](https://github.com/BeehiveInnovations/pal-mcp-server/blob/7afc7c1cc96e23992c8f105f960132c657883bb1/tools/clink.py#L164) · [PAL 角色提示词](https://github.com/BeehiveInnovations/pal-mcp-server/tree/7afc7c1cc96e23992c8f105f960132c657883bb1/systemprompts/clink) · [本地 Hub 路由](../solo-cockpit/apps/hub/src/server.ts)

## 比对范围与判据

本地取了 160 份产品源码、模板、技能、测试与部署文本。上游分别取了 256 份 MCP Agent Mail 文本和 352 份 PAL 文本。比较了统一换行后的整文件哈希，另对大小写和 Unicode 形式做归一化，忽略标点和空白，将标识符、数字和单个汉字作为比对单元，搜索连续 12 个相同单元并复核命中上下文。

两组均无整文件相同。PAL 没有达到阈值的连续片段。MCP Agent Mail 的命中全部是其他界面文件里的标准 HTML 页头和常见 Tailwind 类名组合；目标 MCP 文件、数据表、会话发送器及三份技能均无此类命中。阈值检查只能发现一定长度的连续重合；实现结构、短描述和角色用途另行人工核对。翻译、深度改写、其他上游版本及未保存的首稿仍是本次核查的边界。

仓库保留两处设计参考的署名。Apache-2.0 适用于本项目有权授权的原创材料。[项目许可证](../LICENSE) · [依赖与第三方声明](THIRD-PARTY.md)
