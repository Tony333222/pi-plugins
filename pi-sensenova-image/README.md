# pi-sensenova-image

Pi Agent 原生扩展：**专门使用日日新 SenseNova U1.6 Lite（`sensenova-u1.6-lite`）** 生成与编辑图片，并把所有结果收进本地图库文件夹（日期目录 + `index.json` 历史索引 + `gallery.html` 画廊）。

全部用户配置集中在**单个文件** `~/.pi/agent/sensenova-image/config.json`。

## 组成

| 组件 | 路径 | 作用 |
| --- | --- | --- |
| 扩展入口 | `extensions/index.ts` | `pi.registerTool()` 注册 6 个工具，零第三方依赖 |
| Skill | `skills/sensenova-image/SKILL.md` | 告诉 Agent 何时用哪个工具、怎么写提示词 |
| 清单 | `package.json` | pi-package 声明（`pi.extensions` + `pi.skills`） |

## 工具

- `sensenova_generate_image` — 文生图（`aspect_ratio` / `size` / `n` 1-4 / `save_copy_to`）
- `sensenova_edit_image` — 图片编辑/参考图生图（1-5 张：本地路径、历史 id 或公网 URL；第 1 张为主编辑图）
- `sensenova_list_images` — 历史分页与关键词过滤
- `sensenova_delete_image` — 按 id 删除记录与图库内文件
- `sensenova_image_status` — 查看配置/路径/记录数，`check=true` 实测端点
- `configure_sensenova_image` — 把 apiKey/baseUrl/size/outputFormat/responseFormat/watermark/promptExtend/selfCorrection/timeoutMs/maxImagesPerCall/library 写入 config.json

工具共享 `index.json` 状态，均以 `executionMode: sequential` 顺序执行，避免并发写冲突。

## 配置文件（单一文件）

`~/.pi/agent/sensenova-image/config.json`（数据目录可用 `PI_SENSENOVA_IMAGE_HOME` 覆盖）：

```json
{
  "baseUrl": "https://token.sensenova.cn/v1",
  "apiKey": "",
  "model": "sensenova-u1.6-lite",
  "size": "auto",
  "outputFormat": "png",
  "responseFormat": "b64_json",
  "watermark": false,
  "promptExtend": true,
  "selfCorrection": true,
  "timeoutMs": 180000,
  "maxImagesPerCall": 4,
  "library": "C:\\Users\\Tony3322\\Pictures\\AI生图"
}
```

- `model` 固定为 `sensenova-u1.6-lite`，不提供切换（本插件专用该模型）。
- `size`：`auto` / `2K` / `4K` / `WIDTHxHEIGHT`（宽高为 32 的倍数，512~4096，比例 ≤3:1）。
  比例映射（均为 32 的倍数）：1:1 → 2048x2048、16:9 → 2720x1536、9:16 → 1536x2720、2:3 → 1664x2496、3:2 → 2496x1664、4:3 → 2048x1536、3:4 → 1536x2048、4:5 → 1664x2080、5:4 → 2080x1664、3:1 → 3072x1024、1:3 → 1024x3072、21:9 → 3136x1344。
- `watermark`：默认 `false` 无水印（官方当前免费公测），接口默认值是 `true`，插件每次调用都显式传该参数。
- `promptExtend` / `selfCorrection`：提示词自动扩写、自修正（提升图中文字准确性）。
- `library`：图库根目录，默认共享 `C:\Users\Tony3322\Pictures\AI生图`（与 pi-image-gen、pi-zhipu-image 合并同一份索引与画廊，记录带 `provider: "sensenova"` 标签）；优先级：环境变量 `PI_SENSENOVA_IMAGE_LIBRARY` > `config.json` 的 `library` > `<数据目录>/library`。

## 配置 API Key（三选一，优先级从高到低）

1. 环境变量 `SENSENOVA_API_KEY`
2. `config.json` 里的 `apiKey`（让 Agent 调 `configure_sensenova_image`，或手动写入）
3. 未配置时工具会报错并提示

## 接口对照（platform.sensenova.cn 文档）

- 文生图 `POST {baseUrl}/images/generations`，`model` + `prompt` + 可选 `size/output_format/response_format/watermark/prompt_extend/self_correction`
- 图片编辑 `POST {baseUrl}/images/edits`，`images: [{image_url}]`（data URL 或公网 URL）+ `prompt`
- 响应 `data[].url`（24 小时有效）或 `data[].b64_json`；`n` 仅支持 1，多张由插件逐张请求
- 请求带 `Authorization: Bearer <apiKey>`

## 安装

```bash
pi install ./pi-sensenova-image
```

安装后重启 pi（或 `/reload`），对话里说"用 SenseNova 画一张……"即可触发。

## 已知限制

- `n>1` 是服务端逐张请求，不是原生批量；单张约 8-20 秒。
- 编辑是"参考图重绘"，不是像素级局部重绘（inpainting）。
- 图片不内联显示在对话里；返回绝对路径，需要看图时用 Read 打开。
- `response_format=url` 的链接 24 小时失效，插件默认 `b64_json` 直接落盘。
