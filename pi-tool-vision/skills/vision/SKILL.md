---
name: vision
description: 用外部视觉模型看图。当当前对话模型没有视觉能力、图片块看不到内容、需要 OCR/定位/多图对比外部图片或工作区图片时使用。通过 pi-tool-vision 扩展的工具把本地图片或图片 URL 发给任意 OpenAI 兼容视觉模型，并可用实测探针判断模型是否真能看图。触发词：看图、描述图片、这张图里、OCR、识别文字、图片定位、视觉模型。
---

# 外置视觉（vision）

让文本模型通过独立的视觉模型获得「眼睛」。扩展本身不改变当前对话模型，只负责把图片换成可靠的文字事实。

## 先决条件

首次使用或任何视觉工具返回 `VISION_BACKEND_UNAVAILABLE` 时，先调 `vision_status`（`check=true` 会实测端点）：

- 没有 key → 向用户要端点、模型 ID 和 API Key，用 `configure_vision` 写入，**不要回显 key 原文**。
- 用户提到「我在 DSH/Qoder 里配过视觉模型」→ 默认配置字段与 dsh-tool-vision 一一对应；扩展还会在自身配置不存在时只读回退加载旧版 `~/.qoder-tool-vision/settings.json`。
- 可用 `probe_vision_model` 判断某个候选模型到底能不能看图，别只信模型名或路由声明。

## 工具选择

| 需求 | 工具 |
| --- | --- |
| 这是什么 / 图里有什么 / 描述一下 / 对比两张图 | `describe_image` |
| 要逐字原文（代码、报错、表格数字、合同表单、引用） | `ocr_image` |
| 要按钮/目标的位置坐标（裁剪、点击、布局测量） | `locate_in_image` |
| 这个端点真的支持图片输入吗 | `probe_vision_model` |
| 配置、限额、连通性 | `vision_status` |
| 换端点/模型/存密钥 | `configure_vision` |

## 何时该调用

按优先级：

1. **当前模型能自己看图就别调**。若 pi 宿主已把图片直接呈现给模型，原生视觉优先，外置模型反而多一次转述损失。
2. 用户发来图片但你在上下文里看不到图像内容（纯文本模型、或图片只以路径/URL 形式出现）→ 用该绝对路径调 `describe_image`。
3. 需要精确坐标、逐字符转录、或跨图对比 → 用对应工具，而不是让文本模型猜。
4. 需要看网页/本地文件的渲染结果：先自己截图或用现有工具落盘成 PNG，再把路径交给 `describe_image`。

## 用法要点

- 图片一律给**绝对路径**或 http(s) URL；`~` 会展开，相对路径不稳定，避免使用。
- `describe_image` 支持 1-4 张图，一次传多图做对比，不要为「对比」分两次调用后自行拼接结论。
- 提问要具体：「这个弹窗的标题和按钮文案分别是什么」优于「看看这张图」。
- 结构化需求（要把结果写回代码、表格、设计稿核对）传 `json=true`。
- `locate_in_image` 返回的是**原图像素坐标**，同时给出图片尺寸；用它决定裁剪框或点击点，不要再按缩放图坐标换算。
- 语言跟随用户：看图结果转述时用用户提问的语言，但 OCR 保持原文不翻译。

## 失败语义（重要）

返回值里出现 `ok: false` 时：

- `VISION_BACKEND_UNAVAILABLE`：鉴权、配额、端点或网络问题。**换措辞重试没有用**，不要连续重调同一工具，也不要拿 `ocr_image` 当 `describe_image` 的替补。告知用户视觉暂时不可用，继续用已有信息完成文本部分。
- `VISION_CONTENT_FILTERED`：图片被端点内容策略拒绝，不是端点故障。请用户换一张图。
- 探针返回 `unknown`：只能说明「这次没测成」，绝不能报告「该模型不支持图片」。
- `ocr_image` 回答「未检测到可转写的文字」是**成功结果**（图里确实没字），不是故障，别重试也别改调 `describe_image`。

## 配置

配置文件默认 `~/.pi-tool-vision/settings.json`（可用 `PI_TOOL_VISION_HOME` 或旧版 `QODER_VISION_HOME` 环境变量换目录）：

```json
{
  "baseUrl": "https://api.openai.com/v1",
  "apiKey": "sk-...",
  "model": "gpt-4o-mini",
  "maxTokens": 4096,
  "timeoutMs": 60000,
  "maxImageBytes": 10485760,
  "maxImagesPerCall": 4,
  "detail": "auto"
}
```

环境变量覆盖：`VISION_BASE_URL` / `VISION_MODEL`（优先于配置文件）、`VISION_API_KEY`（配置文件未写 apiKey 时生效）、再兜底 `OPENAI_API_KEY`。

## 边界

- 本扩展不会把文本模型变成原生多模态模型：模型拿到的是视觉模型的转述。
- 不做像素级操作（裁剪、像素 diff、取色、矢量化、HTML 截图）。需要时改用 sharp 等系统工具。
- 图片会发送到配置的端点：涉及隐私或客户截图时，先确认端点可信（本地 Ollama / LM Studio 也算端点）。
- 超过 `maxImageBytes`（默认 10MB）的图片会被拒绝，扩展不会缩放。要么调大限额，要么先压缩再传。
- SVG 有意拒绝：聊天端点很少栅格化它。