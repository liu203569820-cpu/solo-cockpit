# Solo Cockpit 决策卡 V2 本机切换

仅用于本地单节点维护。默认只读检查。正式切换和回滚均会短暂中断 Hub、节点及网页连接，原工作台需重新加载。只在已获授权的维护窗口执行。

## 只读检查

~~~powershell
# 从仓库根目录进入 pnpm 工作区
Set-Location -LiteralPath '.\solo-cockpit'
node scripts/decision-v2-release.mjs --check
~~~

预检只查本机健康接口和 SQLite 只读聚合。检查运行与磁盘构建时间是否一致、在线节点是否为 1、pending 下各队列是否均为 0。activeRooms 是房间状态，openDecisions 是仍未处理的决策数。另核对工作台是否有尚未入库的调用、正在进行的派发或对账。确认无任务在途后关闭工作台页面，切换期间勿再次打开，以免触发旧版自动拉起。

## 构建和切换

~~~powershell
node scripts/decision-v2-release.mjs --prepare
~~~

在本项目 .cockpit-data/decision-v2-releases/批次ID/next 内单独构建 contracts、Web、Hub，复用已有依赖，运行隔离测试。保留输出中的批次 ID。构建不改变当前 dist。不要直接在运行目录执行 pnpm build，桌面工作台会检测构建时间并可能自行重启。

确认已获本次维护授权和停机时机后，将下列占位符换成构建返回的批次 ID。

~~~powershell
node scripts/decision-v2-release.mjs --apply <批次ID> --owner-confirmed
node scripts/decision-v2-release.mjs --check
~~~

脚本核对原产物及新产物散列，验证队列后通过现有桌面授权请求一次优雅退出。确认端口释放才替换三个 dist 目录。上一版目录移至对应批次的 previous。启动参数为 --no-open --local-only，避免附带启动远程控制。核实运行构建时间与在线节点新心跳。若状态未知，先重新检查，不重投退出、重启、派单或审批。

现有 DSH 工作台直接读取原项目 apps/web/dist。Worker 必须从本项目 packages/dsh-workbench/lib/mobile-bridge.js 导入服务端适配器，不需要重装桌面插件。Hub 切换不会替你启用移动操作、配置机器人或开通任何权限。重新加载桌面工作台后，先验证只读查询，再按单独授权进行真实双端验收。

## 回滚

先暂停手机写入并让未消费的确认卡失效，检查无新请求在途，关闭工作台页面。旧版 /decide 默认执行，必须避免旧页面继续提交新卡。获准后使用同一批次。

~~~powershell
node scripts/decision-v2-release.mjs --rollback <批次ID> --owner-confirmed
node scripts/decision-v2-release.mjs --check
~~~

回滚恢复三个旧版 dist，退下版本保留在 withdrawn。不覆盖数据库、凭据和配置，不撤销已经执行或已发送的动作。如需回退源代码，请从经核实的 Git 版本中恢复，保留后续修改。若切换途中目录替换失败，脚本尝试逆序复原并停止。核实磁盘目录和端口状态，仅在确认旧 Hub 已退出且目录完整时使用本机独立启动命令。

~~~powershell
Start-Process -FilePath (Get-Command node.exe).Source -ArgumentList @('scripts/start-local.mjs','--no-open','--local-only') -WorkingDirectory (Get-Location).Path -WindowStyle Hidden
~~~

真实节点的重启与手机回执需另行验收，不能从离线测试推断。
