# pi-image-gen

Pi Agent 原生扩展（由 Qoder 插件 `qoder-image-gen` 移植）：通过 **Agnes（OpenAI 兼容接口）** 生成与编辑图片，并把所有结果收进本地图库文件夹（日期目录 + `index.json` 历史索引 + `gallery.html` 画廊页面）。

## 组成

| 组件 | 路径 | 作用 |
| --- | --- | --- |
| 扩展入口 | `extensions/index.ts` | `pi.registerTool()` 注册 6 个工具，零第三方依赖 |
| Skill | `skills/image-gen/SKILL.md` | 告诉 Agent 何时用哪个工具、怎么写提示词 |
| 清单 | `package.json` | pi-package 声明（`pi.extensions` + `pi.skills`） |

## 工具

- `generate_image` — 文生图（`aspect_ratio`/`size`/`n` 1-4/`model`/`save_copy_to`）
- `edit_image` — 图生图/参考图编辑（1-4 张本地参考图，也支持传历史 id）
- `list_images` — 历史分页与关键词过滤
- `delete_image` — 按 id 删除记录与图库内文件
- `image_gen_status` — 查看配置/路径/记录数，`check=true` 实测 `/models`
- `configure_image_gen` — 保存 baseUrl/apiKey/model 到 settings.json

工具共享 `index.json` 状态，均以 `executionMode: sequential` 顺序执行，避免并发写冲突。

## 数据位置

默认在 `~/.pi/agent/image-gen/`，可用环境变量 `PI_IMAGEGEN_HOME` 覆盖：

```text
settings.json          # baseUrl / apiKey / model / timeoutMs
library/
  index.json           # 历史记录（新→旧）
  gallery.html         # 打开即画廊：缩略图、提示词、模型、比例、搜索框
  2026-12-07/<id>-0.png
```

## 配置 API Key（三选一，优先级从高到低）

1. 环境变量 `AGNES_API_KEY`
2. `settings.json` 里的 `apiKey`（让 Agent 调 `configure_image_gen`，或手动写入）
3. 未配置时工具会报错并提示

端点与模型默认值：`https://api.agnes-ai.cn/v1`、`agnes-image-2.1-flash`（实测可用：`agnes-image-2.1-flash`）。换任意 OpenAI 兼容中转：改 `baseUrl` + `model` 即可，尺寸自动映射为 `WIDTHxHEIGHT`（Agnes 不接受比例字符串，图生图走 `generations + image[dataURL]`）。环境变量 `AGNES_BASE_URL` / `AGNES_IMAGE_MODEL` 也可覆盖端点与模型。

## 安装

作为本地 pi 包安装（或发布到 npm 后用 `pi install npm:...`）：

```bash
pi install ./pi-image-gen   # 本地目录，写入 ~/.pi/agent/settings.json
```

安装后重启 pi（或 `/reload`），对话里说"画一张……"即可触发。也可临时试用：`pi -e ./pi-image-gen`。

## 已知限制

- `n>1` 是服务端逐张请求，不是原生批量；单张约 8-15 秒。
- 编辑是"参考图重绘"，不是像素级局部重绘（inpainting）。
- 图片不内联显示在对话里；返回绝对路径，需要看图时用 Read 打开。