# pi-memos-publish

Pi Agent 原生扩展：把本地 Markdown 文件发布为自托管 [Memos](https://usememos.com/) 上的一条备忘录（memo）。

由 DeepSeek Harness 插件 `dsh-memos-publish` 移植而来：剥离 DSH 专属的界面按钮/设置页/凭据库，保留核心的 REST 发布逻辑，改成 pi 的 `registerTool` 工具形态。零第三方依赖。

## 功能

- **`memos_send` 工具** —— 说「把 xxx.md 发到 Memos」即可发布；多个文件逐个发布，失败不影响已成功条目
- **`memos_status` 工具** —— 只读诊断：查看配置（Token 脱敏）、实测连接、报告探测到的 API 前缀与 memo 总数
- **`/memos [check]` 命令** —— TUI 里直接查配置与连通性
- **新旧 API 通吃** —— 自动探测 Memos 26.x+ 的 `/api` 与 ≤0.24 的 `/api/v1`，成功后进程内缓存前缀；401/403 视为 Token 被拒（26.10 起轮换旧 token），不是前缀问题
- **只创建不覆盖** —— 每次发布都是新 memo，绝不调用修改/删除类接口
- **可见性可控** —— 默认可见性在配置文件里，工具调用可临时覆盖（PRIVATE / PROTECTED / PUBLIC）

## 安装

```bash
pi install D:/Documents/qwen-agent/pi-memos-publish
```

> 本地目录按路径加载，安装后原目录不可移动或删除。

## 配置

配置文件默认 `%USERPROFILE%\.memos-publish.json`（与 Qoder 版脚本共用同一份配置）：

```json
{
  "endpoint": "https://memo.example.com",
  "token": "memos_pat_...",
  "apiMode": "auto",
  "visibility": "PRIVATE",
  "timeoutMs": 15000
}
```

- **endpoint**：Memos 站点根地址，到端口为止，不带 `/api`（误带会自动纠正）
- **token**：Memos「设置 → 个人资料 → 访问令牌」生成；也可用 `tokenEnv` 指向环境变量名
- 环境变量 `MEMOS_ENDPOINT` / `MEMOS_API_TOKEN` / `MEMOS_PUBLISH_CONFIG` 可覆盖对应配置
- 优先级：工具参数 > 环境变量 > 配置文件

## 使用

```text
把 report.md 发布到 Memos，可见性 PUBLIC
```

标题取正文第一个 `#` 标题（没有则用文件名，≤120 字符）；正文按 Markdown 原样作为 memo 内容；成功后返回 memo 永久链接。

## 约束与信任

- 只读用户点名的 `.md/.markdown/.mdown/.mdx` 文件；空文件拒绝
- 只把标题与正文发往**你自己配置的** Memos 端点，无任何其他出站请求
- 输出不含 Token 明文；脱敏只作用于后端错误消息，不误伤路径与文件名

## 许可

MIT（沿用上游 dsh-memos-publish 的 LICENSE）。