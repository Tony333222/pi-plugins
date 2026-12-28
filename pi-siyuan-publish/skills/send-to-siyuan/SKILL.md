---
name: send-to-siyuan
description: 通过 pi 扩展 pi-siyuan-publish 把本地 Markdown 文件发布到自建思源笔记（SiYuan），标题取正文首个 # 标题，重名自动加时间戳、绝不覆盖；也可把图片等资源上传到思源。当用户要求把笔记、文档、md 文件"发送到思源"、"发到思源笔记"、"推送到 SiYuan"，或要求"上传图片/资源到思源"时使用。
---

# 发布 Markdown 到思源笔记

使用 pi 扩展 `pi-siyuan-publish` 注册的工具，通过思源内核 API 把本地 `.md` / `.markdown` / `.mdown` / `.mdx` 文件创建为思源笔记文档。只创建、不修改、不删除任何已有笔记；重名文档自动追加时间戳。

## 工具选择

| 用户意图 | 工具 |
| --- | --- |
| 把 md 文件发布到思源 | `siyuan_send` |
| 把图片/附件上传到思源资源目录 | `siyuan_upload_asset` |
| 查看配置、排查连接、列笔记本 | `siyuan_status`（`check=true` 实测连接，`list_notebooks=true` 列笔记本） |
| 用户在命令行里想看一眼配置 | 斜杠命令 `/siyuan`、`/siyuan check notebooks` |

## 工作流程

1. **确定要发送的文件。** 收集本次对话中生成或修改过的 Markdown 文件的绝对路径。用户指定了文件名则以用户为准；不明确时先列出候选让用户确认，不要擅自发送。
2. **首次使用 / 配置异常时**先跑只读诊断（不写入任何内容）：`siyuan_status`，必要时加 `check=true` 与 `list_notebooks=true`。它会显示配置文件路径、每个目标的地址/笔记本/超时、Token 是否已配置（脱敏），并逐目标实测连接。
3. **调用 `siyuan_send`**，`files` 传绝对路径数组。返回文本按实例逐条给出结果：
   - `✅` 行：实例名、笔记本、发送文档数与每个文档在思源内的 `hpath`；标注"重名，已加时间戳"表示该实例发生了重名改名。
   - `❌` 行：把该实例的失败原因转述给用户。一个实例失败不影响其它实例，照常汇报成功与失败清单。
4. **发送前把待发送的文件清单告知用户**（本次对话刚生成且用户已明确要求发送时可省略确认）。

## 上传资源（图片等）到思源

当用户要求把图片、附件等资源上传到思源（例如为笔记准备配图），使用 `siyuan_upload_asset`：

- `files` 为本地文件路径数组，`assetsDirPath` 为思源内资源目录（默认 `/assets/`）
- 复用同一份连接配置；配置含 `targets` 时逐目标上传，一个失败不影响其余
- 支持 `.png` / `.jpg` / `.jpeg` / `.gif` / `.webp` / `.svg`，其它扩展名以 `application/octet-stream` 上传
- 只上传用户明确指定的文件；不要在用户未要求时批量上传

## 配置

配置文件为 `%USERPROFILE%\.siyuan-publish.json`（可用工具参数 `config` 或环境变量 `SIYUAN_PUBLISH_CONFIG` 换成其它路径），支持两种模式。

**多目标模式**（配置文件含非空 `targets` 数组时自动启用，内容同时发布到每个思源实例）：

```json
{
  "notebook": "默认笔记本",
  "parentPath": "/",
  "timeoutMs": 15000,
  "allowSelfSigned": false,
  "targets": [
    { "name": "nas",  "endpoint": "http://10.0.0.1:6806", "token": "...", "notebook": "DSH笔记" },
    { "name": "work", "endpoint": "https://siyuan.example.com:6806", "tokenEnv": "SIYUAN_WORK_TOKEN", "notebook": "工作笔记", "parentPath": "/Pi" }
  ]
}
```

- 顶层 `notebook` / `parentPath` / `timeoutMs` / `allowSelfSigned` 作为各目标的缺省值，目标自身字段优先。
- 每个目标的 token 只认自己的 `token` 字段或 `tokenEnv` 指向的环境变量；建议优先用 `tokenEnv`，避免明文。
- 此模式下不能传 `endpoint` / `notebook` / `parent` / `timeout` / `allowSelfSigned` 覆盖；用 `target`（逗号分隔目标名）只发布到部分目标。

**单目标兼容模式**（无 `targets` 时），优先级：工具参数 > 环境变量（`SIYUAN_ENDPOINT` / `SIYUAN_API_TOKEN` / `SIYUAN_NOTEBOOK`）> 配置文件顶层字段（`endpoint`、`notebook`、`parentPath`、`timeoutMs`、`allowSelfSigned`、`token` 或 `tokenEnv`）。

通用规则：

- 地址是思源内核基础地址（到端口为止，不带 `/api`）。
- Token 来自各思源实例的「设置 → 关于 → API token」。
- 笔记本可用名称或 ID；`siyuan_status` 的 `list_notebooks=true` 会逐目标列出实际名称与 ID。

## 故障处理

- **缺少地址 / Token / 笔记本**：按工具返回的 error 提示，请用户补充对应配置；不要把 Token 写进对话或代码，引导用户放入环境变量或本地配置文件。
- **notebook-missing**：先 `siyuan_status` 加 `list_notebooks=true` 列出实际笔记本名，让用户选一个后用 `notebook` 参数重试。
- **证书校验失败**（私有 HTTPS）：确认用户同意后传 `allowSelfSigned: true`（多目标模式改配置文件里的 `allowSelfSigned`）。
- **超时**：用 `timeout` 参数调大（最高 120000 毫秒）。
- **非 Markdown 文件被拒绝**：只发布 Markdown；用户坚持其它格式时说明限制，建议用思源自带的导入功能。

## 约束

- 只创建新文档，绝不调用思源的更新、删除类接口，绝不覆盖已有笔记。
- 一律通过 `siyuan_send` / `siyuan_upload_asset` 完成发布与上传，保证重名保护和结果汇报一致；不要在脚本之外自行调 API。
- 任何输出、日志、对话中都不得回显 Token 的值。

## 备用 CLI（可选）

扩展未加载时可直接跑脚本（输出 JSON，零第三方依赖）：

```sh
node skills/send-to-siyuan/scripts/siyuan-send.js report.md
node skills/send-to-siyuan/scripts/siyuan-send.js --test
node skills/send-to-siyuan/scripts/siyuan-upload-asset.mjs cover.png /assets/
```