# pi-obsidian-publish

Pi Agent 原生扩展：把本地 Markdown 文件一键发布到本地 Obsidian 笔记库（由 Qoder 插件 `obsidian-publish` 移植）。

## 功能

- 自动探测本机 Obsidian 笔记库（读取 `%APPDATA%\obsidian\obsidian.json`），也可用 `vault` 参数或环境变量 `OBSIDIAN_VAULT` 指定
- 发布到库内 `Inbox` 子目录（可用 `dest` 更改），目录不存在时自动创建
- 同名文件自动追加时间戳重命名，**绝不覆盖**库中已有文件
- 只接受 `.md` / `.markdown` 文件；纯复制，不移动、不删除、不修改源文件
- `dest` 禁止 `..` 逃逸出笔记库

## 使用方式

安装后，在对话中直接说：

> 把刚才生成的报告发布到 Obsidian

## 工具

| 工具 | 作用 |
| --- | --- |
| `obsidian_publish` | 把 Markdown 文件复制到笔记库（参数：`files` 必填，`vault`/`dest` 可选） |
| `obsidian_list_vaults` | 列出本机全部笔记库（只读诊断） |

命令：`/obsidian [check]` 查看笔记库探测结果与当前生效的 vault。

## vault 解析优先级

1. `vault` 参数
2. 环境变量 `OBSIDIAN_VAULT`
3. Obsidian 配置自动探测（选 `open` 标记的库，否则最近打开的库）

## 环境要求

- 本机已安装并配置过 Obsidian（至少打开过一次，否则需手动指定 `vault`）
- 零第三方依赖、零网络请求