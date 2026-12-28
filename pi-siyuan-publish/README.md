# 思源笔记一键发布（Pi 扩展）

Pi Agent 原生扩展（由 Qoder 插件 `siyuan-publish` 移植）：把本地 Markdown 文件一键发布到自建思源笔记（SiYuan），支持同时发布到多个思源实例。

走思源内核 API：`lsNotebooks` 解析笔记本 → `getIDsByHPath` 查重 → `createDocWithMd` 创建文档。零第三方依赖。

## 组成

| 组件 | 路径 | 作用 |
| --- | --- | --- |
| 扩展入口 | `extensions/index.ts` | `pi.registerTool()` 注册 3 个工具 + `/siyuan` 命令，零第三方依赖 |
| Skill | `skills/send-to-siyuan/SKILL.md` | 告诉 Agent 何时用哪个工具、如何排错 |
| 清单 | `package.json` | pi-package 声明（`pi.extensions` + `pi.skills`） |
| 备用 CLI | `skills/send-to-siyuan/scripts/*.js` | 原 Qoder 版脚本，扩展未加载时可手工运行 |

## 工具

- `siyuan_send` — 发布 Markdown 到思源（`files` 数组，可传 `target` / `notebook` / `parent` / `endpoint` / `timeout` / `allowSelfSigned` / `config`）
- `siyuan_upload_asset` — 上传图片或附件到思源资源目录（`assetsDirPath` 默认 `/assets/`）
- `siyuan_status` — 只读诊断：配置概览、`check=true` 实测连接、`list_notebooks=true` 列笔记本

命令：`/siyuan`、`/siyuan check`、`/siyuan notebooks`、`/siyuan check notebooks`。

三个工具均为 `executionMode: sequential`（逐目标顺序请求），支持 `signal` 取消（Esc 中断请求）。

## 功能

- **多实例同时发布**：配置含 `targets` 数组时逐目标执行，每个实例独立查重（重名各自加时间戳）、独立报告成败，一个实例失败不影响其余
- 标题取正文第一个 `#` 标题（≤120 字符），没有则用文件名；路径中的非法字符自动替换
- 重名不覆盖：自动追加 `YYYY-MM-DD HH:mm` 时间戳，再重复则加 `(2)`、`(3)`…
- 只接受 `.md` / `.markdown` / `.mdown` / `.mdx`；图片等资源用 `siyuan_upload_asset` 上传
- 全程不回显 Token（输出统一脱敏），不打印长随机串

## 配置

配置文件 `%USERPROFILE%\.siyuan-publish.json`（可用 `config` 参数或环境变量 `SIYUAN_PUBLISH_CONFIG` 换路径），支持两种模式。

**单目标（兼容旧格式）**：

```json
{
  "endpoint": "http://<思源主机>:6806",
  "notebook": "<笔记本名称或ID>",
  "parentPath": "/",
  "timeoutMs": 15000,
  "allowSelfSigned": false,
  "token": "<思源 API Token>"
}
```

环境变量 `SIYUAN_ENDPOINT`、`SIYUAN_API_TOKEN`、`SIYUAN_NOTEBOOK` 也可用；Token 也可通过 `tokenEnv` 字段指向其它环境变量名。优先级：工具参数 > 环境变量 > 配置文件顶层字段。

**多目标（同时发布到多个思源实例）**：

```json
{
  "notebook": "<默认笔记本，可被各目标覆盖>",
  "parentPath": "/",
  "timeoutMs": 15000,
  "allowSelfSigned": false,
  "targets": [
    { "name": "nas",  "endpoint": "http://10.0.0.1:6806",           "token": "<Token A>", "notebook": "DSH笔记" },
    { "name": "work", "endpoint": "https://siyuan.example.com:6806", "tokenEnv": "SIYUAN_WORK_TOKEN", "notebook": "工作笔记", "parentPath": "/Pi" }
  ]
}
```

- 含非空 `targets` 即启用多目标模式；顶层 `notebook` / `parentPath` / `timeoutMs` / `allowSelfSigned` 为各目标缺省值，目标字段优先
- 每个目标的 Token 只认自身 `token` 或 `tokenEnv` 指向的环境变量（推荐 `tokenEnv`，避免明文）
- `target "名1,名2"` 只发布到部分目标；此模式下不支持 `endpoint` / `notebook` / `parent` / `timeout` / `allowSelfSigned` 覆盖

## 安装

作为本地 pi 包安装（或发布到 npm 后用 `pi install npm:...`）：

```bash
pi install ./siyuan-publish
```

安装后重启 pi（或 `/reload`），对话里说"把 report.md 发送到思源"即可触发。临时试用：`pi -e ./siyuan-publish/extensions/index.ts`。

注意：本地包按路径加载，`D:\Documents\qwen-agent\siyuan-publish` 目录不要删除或移动。

## 使用方式

安装后在对话中直接说：

> 把 report.md 发送到思源

排查配置：

> 检查一下思源发布配置 / 列出思源的笔记本

## 环境要求

- Node.js（pi 自身运行时）
- 一个可访问的思源笔记内核服务（API Token 在思源「设置 → 关于」中获取）