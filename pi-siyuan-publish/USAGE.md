# 思源发布插件（pi-siyuan-publish）安装与使用指南

把本地 Markdown 文件一键发布到自建思源笔记（SiYuan），支持同时发布到多个思源实例，并支持把图片等资源上传到思源资源目录。

- 安装位置（pi 配置目录）：`C:\Users\Tony3322\.pi\agent\packages\pi-siyuan-publish`
- 配置文件：`C:\Users\Tony3322\.siyuan-publish.json`
- 当前版本：`0.1.0`

---

## 一、安装

### 1. 前置条件

| 项 | 要求 |
| --- | --- |
| pi | 已安装（本机 1.8.0） |
| 思源服务 | 至少一个可访问的思源内核实例 |
| API Token | 思源里「设置 → 关于 → API token」复制 |

### 2. 安装命令

在 pi 的配置目录（`~/.pi/agent`）下执行，包会被声明为 `packages\pi-siyuan-publish`：

```bash
cd ~/.pi/agent
pi install ./packages/pi-siyuan-publish
```

新机器上先把包目录放到 `~/.pi/agent/packages/pi-siyuan-publish`，再执行上面两行。

安装会把包声明写入 `~/.pi/agent/settings.json`。加 `-l` / `--local` 则写到当前项目的 `.pi/settings.json`（需项目已被信任）。

### 3. 确认安装

```bash
pi list
```

应能看到 `packages\pi-siyuan-publish` → `C:\Users\Tony3322\.pi\agent\packages\pi-siyuan-publish`。

### 4. 让扩展生效

重启 pi，或在 pi 里执行 `/reload`。

### 5. 临时试用（不写入配置）

```bash
pi -e "C:/Users/Tony3322/.pi/agent/packages/pi-siyuan-publish/extensions/index.ts"
```

### 6. 卸载

```bash
pi remove "packages\pi-siyuan-publish"
```

> ⚠️ 包现在位于 pi 自己的配置目录 `~/.pi/agent/packages/`，属于 pi 托管资源，不要移动到别处，也不要随某个项目目录一起清理。
> 分发给别人时：把整个 `pi-siyuan-publish` 目录拷给对方放到其 `~/.pi/agent/packages/` 下，或发布到 npm 后用 `pi install npm:<包名>`。

---

## 二、配置

配置文件默认 `%USERPROFILE%\.siyuan-publish.json`。查找顺序（高 → 低）：

1. 工具参数 `config`（单次调用临时指定）
2. 环境变量 `SIYUAN_PUBLISH_CONFIG`
3. `~/.siyuan-publish.json`（默认）

### 模式 A：多目标（推荐）

文件里含非空 `targets` 数组即启用。文档会**同时发布到每个实例**，每个实例独立查重、独立报告成败，一个实例失败不影响其余。

```json
{
  "notebook": "默认笔记本",
  "parentPath": "/",
  "timeoutMs": 15000,
  "allowSelfSigned": false,
  "targets": [
    { "name": "nas", "endpoint": "http://10.28.41.201:6806", "token": "***", "notebook": "DSH笔记" },
    { "name": "vps", "endpoint": "https://note.cstq.top",    "tokenEnv": "SIYUAN_VPS_TOKEN", "notebook": "DSH笔记", "parentPath": "/Pi" }
  ]
}
```

字段说明：

| 字段 | 位置 | 说明 |
| --- | --- | --- |
| `name` | 目标 | 目标标识，`target` 参数用它选择实例 |
| `endpoint` | 目标 | 思源内核**基础地址**，到端口为止，**不带 `/api`** |
| `token` / `tokenEnv` | 目标 | 二选一。推荐 `tokenEnv` 指向环境变量名，避免明文 |
| `notebook` | 目标或顶层 | 笔记本**名称或 ID**，目标字段优先 |
| `parentPath` | 目标或顶层 | 笔记本内父路径，`/` 表示根目录 |
| `timeoutMs` | 目标或顶层 | 1000–120000，默认 15000 |
| `allowSelfSigned` | 目标或顶层 | 私有 HTTPS 自签名证书时才设 `true` |

**多目标模式下不能用工具参数覆盖** `endpoint` / `notebook` / `parent` / `timeout` / `allowSelfSigned`——要改就改配置文件；只想发到部分实例时传 `target`。

### 模式 B：单目标（兼容旧格式）

没有 `targets` 时启用。优先级：**工具参数 > 环境变量 > 配置文件顶层字段**。

```json
{
  "endpoint": "http://10.28.41.201:6806",
  "notebook": "DSH笔记",
  "parentPath": "/",
  "timeoutMs": 15000,
  "allowSelfSigned": false,
  "token": "***"
}
```

环境变量：`SIYUAN_ENDPOINT`、`SIYUAN_API_TOKEN`、`SIYUAN_NOTEBOOK`。Token 也可通过顶层 `tokenEnv` 指向其它环境变量名。

### 通用规则

- 地址是思源内核基础地址（到端口为止，不带 `/api`）。
- Token 来自各思源实例的「设置 → 关于 → API token」。
- 笔记本可用名称或 ID；不确定时先列一下（见下文 `list_notebooks`）。

---

## 三、使用

### 1. 对话触发（最常用）

安装并 `/reload` 后，在任意项目的 pi 会话里直接说：

```
把 report.md 发送到思源
把刚才生成的这三篇笔记发到思源
只发到 nas 那个实例
```

Agent 会调用 `siyuan_send`，返回每个实例的结果与文档在思源内的路径。

### 2. 上传资源

```
把 cover.png 上传到思源
这张配图传到思源的 /assets/2026/ 下
```

Agent 调用 `siyuan_upload_asset`。

### 3. 排查配置 / 连通性

```
检查一下思源发布配置
列出思源里的笔记本
思源两个实例都通吗
```

Agent 调用 `siyuan_status`。也可在 pi 里直接用斜杠命令：

```
/siyuan                        # 只看配置概览
/siyuan check                  # 逐实例实测连接
/siyuan notebooks              # 逐实例列笔记本
/siyuan check notebooks        # 两者都做
```

这些诊断**全部只读**，不会向思源写入任何内容。

---

## 四、工具一览

| 工具 | 作用 | 主要参数 |
| --- | --- | --- |
| `siyuan_send` | 发布 Markdown 到思源 | `files`（必填数组）、`target`、`notebook`、`parent`、`endpoint`、`timeout`、`allowSelfSigned`、`config` |
| `siyuan_upload_asset` | 上传图片/附件到资源目录 | `files`（必填数组）、`assetsDirPath`（默认 `/assets/`）、`target`、`config` |
| `siyuan_status` | 只读诊断 | `check`、`list_notebooks`、`target`、`config` |

三个工具都是顺序执行（逐实例请求），支持 Esc 取消。

`siyuan_upload_asset` 支持 `.png` / `.jpg` / `.jpeg` / `.gif` / `.webp` / `.svg`，其它扩展名以 `application/octet-stream` 上传。上传**不要求**配置 `notebook`，只要有 `endpoint` + `token`。

---

## 五、行为约定

- **只创建新文档**：绝不调用思源的更新/删除类接口，绝不覆盖已有笔记。
- **标题**：取正文第一个 `#` 标题（≤120 字符），没有就用文件名；路径中的非法字符 `\/:*?"<>|` 自动替换为 `-`。
- **重名保护**：先 `getIDsByHPath` 查重；重名时追加 `YYYY-MM-DD HH:mm` 时间戳，再重复则加 `(2)`、`(3)`…（最多到 20）。
- **只接受 Markdown**：`.md` / `.markdown` / `.mdown` / `.mdx`，其它扩展名会被拒绝。
- **Token 不回显**：所有输出都对密钥做脱敏。

---

## 六、故障处理

| 现象 | 处理 |
| --- | --- |
| 缺少地址 / Token / 笔记本 | 按返回的 error 提示补配置。**不要把 Token 贴进对话**，引导用户写进配置文件或环境变量 |
| `notebook-missing` | 先 `/siyuan notebooks` 列出实际笔记本名，再选一个重试 |
| 证书校验失败 | 确认用户同意后，给该目标加 `"allowSelfSigned": true` |
| 超时 | 调大 `timeoutMs`（最大 120000）或工具的 `timeout` 参数 |
| `思源拒绝连接` | 检查端口与服务是否启动（内网地址注意网络可达性） |
| `该地址没有返回思源的响应` | 确认填的是思源内核地址，不是其它 Web 服务，且不带 `/api` |
| 非 Markdown 被拒 | 只发布 Markdown；其它格式建议用思源自带的导入功能 |
| 扩展没加载 | `pi list` 看包在不在；目录是否完整；执行 `/reload` |

---

## 七、备用 CLI（扩展未加载时）

包内保留了零第三方依赖的命令行脚本，输出 JSON：

```bash
cd "C:/Users/Tony3322/.pi/agent/packages/pi-siyuan-publish"

node skills/send-to-siyuan/scripts/siyuan-send.js report.md      # 发布
node skills/send-to-siyuan/scripts/siyuan-send.js --test          # 逐实例连通性检查
node skills/send-to-siyuan/scripts/siyuan-send.js --list-notebooks
node skills/send-to-siyuan/scripts/siyuan-upload-asset.mjs cover.png /assets/
```

日常优先用扩展工具（重名保护与结果汇报一致）；CLI 仅作兜底。

---

## 八、当前本机配置状态

已确认扩展能正确读取现有配置：

```
配置文件: C:\Users\Tony3322\.siyuan-publish.json
模式: targets，共 2 个目标
- nas · http://10.28.41.201:6806   notebook: DSH笔记 · parentPath: / · timeout: 15000ms · token: 已配置
- vps · https://note.cstq.top      notebook: DSH笔记 · parentPath: / · timeout: 15000ms · token: 已配置
```

两点建议：

1. `vps` 走 HTTPS，当前 `allowSelfSigned: false`。证书链正常就没问题，报证书错误再单独开。
2. 两个 token 目前明文写在文件里，建议改为 `"tokenEnv": "SIYUAN_NAS_TOKEN"` / `"SIYUAN_VPS_TOKEN"` 指向环境变量。