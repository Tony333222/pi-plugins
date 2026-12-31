# pi Agent 插件合集（pi-plugins）

本仓库包含 7 个 pi coding agent 扩展（npm 包形式，`pi install` 安装），与 WorkBuddy 版本同源（见 `workbuddy-plugins` 仓库）。每个扩展都自带技能（skills/），安装即生效。

依赖宿主：`@earendil-works/pi-coding-agent` + `pi-ai` / `pi-agent-core` + `typebox`（peerDependencies，由 pi 宿主提供，零第三方运行时依赖）。

## 插件一览

| 插件 | 版本 | 功能 | 工具 | 斜杠命令 |
| --- | --- | --- | --- | --- |
| [pi-image-gen](./pi-image-gen) | 0.2.0 | 通过 Agnes（OpenAI 兼容接口）生成与编辑图片，本地图库 + HTML 画廊 + 历史记录 | `generate_image` / `edit_image` / `list_images` / `delete_image` / `image_gen_status` / `configure_image_gen` | — |
| [pi-zhipu-image](./pi-zhipu-image) | 0.2.0 | 按智谱新版 zai-sdk 协议调用 BigModel 生图模型（默认国内站免费版 `cogview-3-flash`），本地图库与历史管理；`id.secret` 形式 Key 自动生成 HS256 JWT | `zhipu_generate_image` / `zhipu_list_images` / `zhipu_delete_image` / `zhipu_image_status` / `configure_zhipu_image` | — |
| [pi-sensenova-image](./pi-sensenova-image) | 0.1.0 | 专用日日新 SenseNova U1.6 Lite（`sensenova-u1.6-lite`，token.sensenova.cn）文生图与图片编辑/参考图生图；本地图库 + HTML 画廊 + 历史记录，全部配置集中在单个 `config.json`；与 pi-image-gen / pi-zhipu-image 共享同一份图库索引（记录带 `provider: "sensenova"` 标签） | `sensenova_generate_image` / `sensenova_edit_image` / `sensenova_list_images` / `sensenova_delete_image` / `sensenova_image_status` / `configure_sensenova_image` | — |
| [pi-tool-vision](./pi-tool-vision) | 0.1.0 | 把图片理解路由到任意 OpenAI 兼容视觉模型，让纯文本对话模型也能看图；含描述/OCR/定位、能力实测探针、状态与配置 | `describe_image` / `ocr_image` / `locate_in_image` / `probe_vision_model` / `vision_status` / `configure_vision` | — |
| [pi-memos-publish](./pi-memos-publish) | 0.1.0 | 把本地 Markdown 发布为自托管 Memos 备忘录；自动探测新旧 API 前缀（`/api` 与 `/api/v1`），可见性可控，只创建不覆盖 | `memos_send` / `memos_status` | `/memos` |
| [pi-siyuan-publish](./pi-siyuan-publish) | 0.1.0 | 通过思源内核 API 把 Markdown 发布到自建思源笔记，重名自动加时间戳、支持多实例同时发布与资源（图片）上传 | `siyuan_send` / `siyuan_upload_asset` / `siyuan_status` | `/siyuan` |
| [pi-obsidian-publish](./pi-obsidian-publish) | 0.1.0 | 把 Markdown 一键发布到本地 Obsidian 笔记库（默认 Inbox 目录），自动探测 vault、同名加时间戳、纯复制绝不覆盖 | `obsidian_publish` / `obsidian_list_vaults` | `/obsidian` |

各插件目录内含 README（部分另有 CHANGELOG / USAGE / 说明文档），安装后技能会自动注册，对话中说「把 xxx.md 发到思源」「用智谱画一张……」「用商汤/日日新生图……」等即可触发。

## 目录结构

```text
pi-image-gen/               # Agnes 生图
pi-zhipu-image/             # 智谱生图
pi-sensenova-image/         # 商汤日日新 SenseNova U1.6 Lite 生图
pi-tool-vision/             # 视觉助手（OpenAI 兼容视觉模型）
pi-memos-publish/           # Memos 发布
pi-siyuan-publish/          # 思源发布
pi-obsidian-publish/        # Obsidian 发布
*.tgz / *.zip / *.tar.gz    # 各插件原始分发安装包（npm pack 或本地备份）
```

## 安装

在 pi 配置目录（`~/.pi/agent`）下执行：

```bash
# 从目录安装
pi install ./pi-image-gen
pi install ./pi-zhipu-image
pi install ./pi-sensenova-image
# 或从 npm 安装包安装
pi install pi-image-gen-0.2.0.tgz
pi install pi-sensenova-image-0.1.0.tgz
```

## 通用约定

- **密钥策略**：包内不写密钥；API Key 首次使用时由助手写入本机 settings.json（或用环境变量，如 `ZHIPU_API_KEY` / `SENSENOVA_API_KEY` / `VISION_API_KEY`），全程脱敏不回显原文。
- **数据位置**：各扩展使用 `~/.pi/agent/<插件名>/settings.json`（可用对应 `*_HOME` 环境变量覆盖，如 `PI_ZHIPU_IMAGE_HOME`、`PI_SENSENOVA_IMAGE_HOME`、`PI_TOOL_VISION_HOME`）。
- **信任边界**：发布类插件只把内容发往**你自己配置的**端点（Memos / 思源 / Obsidian 本地库），无其他出站请求；只创建不覆盖。
- **工具执行模式**：共享本地索引/图库的扩展工具为 `sequential`，避免并发写坏 `index.json`。

## 许可

MIT（各包 `package.json` 中声明）。
