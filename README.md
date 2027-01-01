# dsh-rootd · 内核级 Root 通道

为 **DSH Go**（Android 手机版 Harness）打造的 Root 通道：
- **dsh-go 原生插件**：三页面板（主页 / 功能 / 设置），状态、模式、诊断、审计一屏看全；
- **设备侧 root 守护**：由 KernelSU / Magisk 以 root 启动，监听 `127.0.0.1:39671`，令牌认证后执行命令；
- **KSU 模块**：开机自启、崩溃 5 秒重拉，装完重启即生效；
- **外部 Agent 通道**：stdio MCP 服务（`root_exec` / `root_status`），外部后端也能用同一条真 root 通道。

> 为什么不用容器里的 `su`：KernelSU 的 `su` 是 exec 钩子，proot 用真实路径 `open()`，
> 容器里永远看不到它；容器内 `uid=0` 只是名义 root（`CapEff=0`）。
> 本插件用「设备侧守护」绕开这一层，拿到的是真正的 `uid=0` + 完整内核能力。

## 仓库结构

```
plugin/            dsh-go 原生插件（放进 $DSH_HOME/dsh-go/plugins/local-rootd）
  lib/index.js     三页视图、胶囊、状态条、动作
  lib/channel.js   真实通道内核：令牌、探测、审计、看护、守护客户端
  lib/rootd-mcp.mjs
  daemon/rootd-daemon.c / rootd-daemon   设备侧守护源码与静态二进制
  package.json / cordis.patch.yml
ksu/               KernelSU / Magisk 模块（模块目录直接打包）
  module.prop  service.sh  post-fs-data.sh  customize.sh
  rootd-daemon   META-INF/com/google/android/{update-binary,updater-script}
examples/root.sh   命令行客户端示例
build-ksu.sh       重新打包模块 zip
plugin/build-daemon.sh  重新编译守护
```

## 安装（三步）

### 1. 装插件

```sh
P="${DSH_HOME:-$HOME/.dsh}/dsh-go/plugins/local-rootd"
mkdir -p "$(dirname "$P")" && cp -r plugin "$P"
dsh plugin --profile web add "$P"
```
装完在 DSH Go 的「引擎」页重启引擎。输入框上方会出现「Root 通道」胶囊，
对话详情页 / 全部功能里有三页面板。

### 2. 装 KSU 模块（开机自启）

把仓库里 `dsh-rootd-ksu-1.0.0.zip`（或自己 `./build-ksu.sh` 重新打）放到手机，
在 **KowSU / KernelSU / Magisk** 的「模块」里安装，然后**重启手机**。

模块做的事：
- `post-fs-data.sh`：只做权限准备（`chmod 700`）；
- `service.sh`：等 `/sdcard` 挂好后以 root 常驻 `rootd-daemon --port 39671 --token-file /sdcard/Download/DSH-Go/rootd.token`，退出后 5 秒重拉；
- 日志 `/data/local/tmp/rootd.log`，pid `/data/local/tmp/rootd.pid`。

> 不想刷模块？也可以手动起：装一次插件后，在已授权的 root 终端执行
> `sh /sdcard/Download/DSH-Go/install-rootd.sh`（每次开机后需重跑）。

### 3. 校验

打开面板 →「功能」→ **验证通道**。
通过的标准是：`uid=0` 且 `CapEff` 非零。通过后：
- 状态条显示 `ROOT · 真机 root`（绿色）；
- 主页传输层显示 **真机守护**，告警条消失；
- 「设置」里可看到 `rootd.token` 校验、心跳 5s、MCP 入口。

## 使用

### 面板

| 页 | 内容 |
|---|---|
| 主页 | CHANNEL 状态、三段模式（永久开启 / 限时 10 分 / 永久关闭）、UID / 执行次数 / 守护进程 / 容器客户端、最近活动、授权与终端入口 |
| 功能 | 验证通道、自检并修复（八项）、纯净重装（先备份可回滚）、终端输出与八项检查结果、清空 / 复制 |
| 设置 | 模式与传输层概览、启动真机守护（复制命令）、授权真通道、打开 Root 终端、系统设置页、备份并重置 |

### 命令行（示例 `examples/root.sh`）

```sh
./root.sh 'id; grep CapEff /proc/self/status'
```
协议（每条一行）：
```
AUTH <token>
EXEC <base64(cmd)> <timeout_ms>
→ OK <exit> <base64(stdout)>
  <base64(stderr)>
```
令牌文件 `/sdcard/Download/DSH-Go/rootd.token`（插件自动生成，与 `~/.dsh/dsh-go/rootd/daemon.token` 保持一致）。

### 外部 Agent（MCP）

插件通过 `ctx.dshGo.mcpServer()` 注册 stdio MCP 服务 `rootd`：
- `root_exec`：在 root 通道执行一条 shell 命令，返回 stdout/stderr/退出码；
- `root_status`：通道开关、传输层、UID、执行次数、最近活动。

## 安全边界

- 守护只监听 `127.0.0.1`，每条连接先 `AUTH`，令牌不匹配直接断开；
- 令牌 0600 落在 `~/.dsh/dsh-go/rootd/`，共享存储那份只给设备侧守护读；
- 每条命令写 `audit.log`（自动截断到最近 200 行）；
- 通道关闭（永久关闭 / 限时到期）时所有执行直接拒绝；
- 只执行 `/system/bin/sh -c <命令>`，无交互式会话。

## 卸载与清理

只卸模块不干净，按顺序：

```sh
# 1. 停守护、清临时文件（需 root）
kill $(cat /data/local/tmp/rootd.pid) 2>/dev/null
rm -f /data/local/tmp/rootd* /data/local/tmp/rootd.log
# 2. 删共享存储里的二进制、脚本、令牌
rm -rf /sdcard/Download/DSH-Go
# 3. 卸插件
dsh plugin --profile web remove local-rootd
rm -rf ~/.dsh/dsh-go/plugins/local-rootd ~/.dsh/dsh-go/rootd
```
4. KowSU → 模块 → `dsh-rootd 真 root 通道` 卸载 → 重启；
5. 想连授权一起清：KowSU → 超级用户 → `DSH Go` 关闭。

## 故障排查

| 现象 | 处理 |
|---|---|
| 面板显示「容器内 root」 | 守护没起来：看 `/data/local/tmp/rootd.log`；确认模块启用或重跑 `install-rootd.sh` |
| 端口不通 | `ss -ltn 2>/dev/null | grep 39671`（root 下）；没有就启动守护 |
| 「守护令牌不匹配」 | 令牌文件被删或两边不一致：重启引擎或重启手机让插件重建，再起守护 |
| 校验通过但面板没刷新 | 点一次「验证通道」或重开面板（会强制重新探测） |

## 许可

MIT
