# pi-zhipu-image

Pi 原生扩展：调用智谱 BigModel 生图模型（新版 zai-sdk 协议），默认国内站端点 + 免费版 `cogview-3-flash`，附带本地图库文件夹、HTML 画廊与历史记录管理。

## 特性

- **新版 SDK 协议**：`POST {baseUrl}/images/generations`，与 `zai-sdk` 的 `ZhipuAiClient/ZaiClient` 行为一致；`id.secret` 形式 API Key 自动生成 HS256 JWT（`sign_type=SIGN`，3.5 分钟有效期），纯 Bearer Key 直发。
- **默认端点**：国内站 `https://open.bigmodel.cn/api/paas/v4`（用户实测可用）；国际站可切 `https://api.z.ai/api/paas/v4`。
- **默认模型**：`cogview-3-flash`（免费轻量版）；可切 `cogview-3` / `cogview-3-plus`(hd) / `cogview-4-250304` / `glm-image`（文字渲染强，需账号余额）。注：`cogview-3-flash-ex` 实测已下线。
- **API Key 首次使用时填入**：对话里说"配置智谱 Key"，Agent 调 `configure_zhipu_image` 写入 `~/.pi/agent/zhipu-image/settings.json`；也支持环境变量 `ZHIPU_API_KEY`（优先）。
- **本地图库**：日期目录 + `index.json` + `gallery.html` 画廊，支持分页/过滤/删除。
- 零第三方依赖；工具顺序执行（`executionMode: sequential`），支持 Esc 取消。

## 工具

| 工具 | 用途 |
| --- | --- |
| `zhipu_generate_image` | 文生图（prompt、model、aspect_ratio/size、quality、n、save_copy_to） |
| `zhipu_list_images` | 历史查询（分页 + 关键词过滤） |
| `zhipu_delete_image` | 按历史 id 删除记录及文件 |
| `zhipu_image_status` | 查看配置（脱敏）、模型清单、图库状态 |
| `configure_zhipu_image` | 持久化 apiKey / baseUrl / model / quality / timeoutMs |

## 安装

```bash
pi install ./pi-zhipu-image   # 本地目录（安装后目录不可移动/删除）
# 或分发：npm pack 生成 tgz 后 pi install ./pi-zhipu-image-0.1.0.tgz
```

安装后重启 pi 或 `/reload`，对话"用智谱画一张……"即可触发。

## 首次配置

1. 在 https://open.bigmodel.cn （国内）或 https://z.ai （国际）控制台创建 API Key。
2. 对 Agent 说"配置智谱生图 Key"，或直接：
   ```
   configure_zhipu_image(apiKey="xxx.yyy", baseUrl="https://open.bigmodel.cn/api/paas/v4")  # 国内站
   ```
3. `zhipu_image_status` 确认。

## 数据目录

- 配置：`~/.pi/agent/zhipu-image/settings.json`
- 图库：`C:\Users\Tony3322\Pictures\AI生图`（settings.json 的 `library` 指定；未配置时回退 `~/.pi/agent/zhipu-image/library/`；优先级 `PI_ZHIPU_IMAGE_LIBRARY` > `library` > 默认。本机与 pi-image-gen 指向同一目录，共享 index.json 与合并画廊 gallery.html）

## 环境变量（优先于 settings.json）

- `ZHIPU_API_KEY`、`ZHIPU_BASE_URL`、`ZHIPU_IMAGE_MODEL`、`PI_ZHIPU_IMAGE_HOME`