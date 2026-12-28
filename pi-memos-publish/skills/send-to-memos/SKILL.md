---
name: send-to-memos
description: 把对话中生成的 Markdown 文件发布为自托管 Memos 的一条备忘录（memo）。每次发布都是新建，绝不修改或覆盖已有备忘录；自动探测 Memos 新旧 API 前缀（/api 与 /api/v1），可见性可控。当用户要求把笔记、文档、md 文件「发布到 Memos」「发到 Memos」「存为备忘录」或类似说法时使用。
---

# 发布 Markdown 到 Memos

用 `memos_send` 工具把 `.md` / `.markdown` / `.mdown` / `.mdx` 文件通过 Memos REST API 创建为新备忘录。只创建、不修改、不删除任何已有备忘录。

## 工具选择

| 场景 | 工具 |
|---|---|
| 发布 Markdown 文件为 memo | `memos_send` |
| 查看配置 / 排查连接问题 | `memos_status`（check=true 实测连接，只读） |

## 工作流程

1. **确定要发布的文件。** 收集本次对话中生成或修改过的 Markdown 文件的绝对路径。用户指定了文件名则以用户为准；不明确时先列出候选让用户确认，不要擅自发布。发布前把待发送的文件清单告知用户。
2. **调用 `memos_send`。** 传入 `files` 数组；可选参数：
   - `visibility`：临时覆盖默认可见性（PRIVATE / PROTECTED / PUBLIC）
   - `apiMode`：auto（默认）/ new（/api）/ legacy（/api/v1）
   - `timeout`：请求超时毫秒（2000–60000，默认 15000）
   - `config`：换配置文件路径
3. **处理结果。** 工具输出逐文件汇报：
   - 成功（✅）：向用户汇报 `title`、`link`（memo 永久链接）与实际使用的可见性。
   - 失败（❌）：把原因转述给用户并按提示处理；失败的文件不影响已成功的条目。
4. **首次使用 / 连接异常时**，先调用 `memos_status`（`check: true`）确认配置与连通性——只读诊断，不会写入任何内容。它还会报告探测到的 API 前缀与 memo 总数。

## 配置

配置文件默认 `%USERPROFILE%\.memos-publish.json`（可用 `MEMOS_PUBLISH_CONFIG` 环境变量或 `config` 参数指定）：

```json
{
  "endpoint": "https://memo.example.com",
  "token": "memos_pat_...",
  "apiMode": "auto",
  "visibility": "PRIVATE",
  "timeoutMs": 15000
}
```

也支持把 Token 放环境变量：`MEMOS_ENDPOINT` / `MEMOS_API_TOKEN`，或在配置里用 `tokenEnv` 指向自定义环境变量名。优先级：工具参数 > 环境变量 > 配置文件。

| 项 | 从哪来 |
|---|---|
| **服务器地址** | Memos 站点根地址，到端口为止，如 `https://memo.example.com`（不要加 `/api`） |
| **Access Token** | Memos「设置 → 个人资料 → 访问令牌」生成 |

## 故障处理

| 症状 | 处理 |
|---|---|
| Token 被拒（HTTP 401/403） | Memos 26.10 起会轮换旧 token：让用户到「设置 → 个人资料 → 访问令牌」新建一个并更新配置 |
| 找不到 REST API | 确认地址指向 Memos 实例本身（不带 `/api` 后缀），或用 `apiMode` 指定 new/legacy |
| 证书校验失败 | 自签名证书暂不支持，需换受信证书或反向代理 |
| 连接超时/拒绝 | 检查地址与端口、服务是否启动，或调大 `timeout` |

## 约束

- 只接受 Markdown 文件；空文件拒绝发布。
- 每次发布都是新建 memo，绝不修改、覆盖已有备忘录。
- 任何输出都不包含 Token 明文。