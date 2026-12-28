---
name: zhipu-image
description: 通过智谱 BigModel 生图接口（新版 zai-sdk 协议，默认国内站 + 免费版 cogview-3-flash）生成图片并管理本地图库。当用户要求"用智谱生图/CogView 画图/GLM-Image 出图"、询问智谱生图历史、配置或切换智谱生图模型时使用。API Key 首次使用时填入。
---

# 智谱生图（zhipu-image）

通过 pi 扩展 `pi-zhipu-image` 注册的工具，按官方新版 zai-sdk 的协议（`POST {baseUrl}/images/generations`，`id.secret` 形式 Key 自动转 HS256 JWT）调用智谱生图模型，并维护本地图库文件夹与历史索引。

## 工具选择

| 用户意图 | 工具 |
| --- | --- |
| 画一张新图（默认免费版） | `zhipu_generate_image` |
| 一次出多张 | `zhipu_generate_image`，`n=2..4` |
| 图中文字多（海报/封面） | `zhipu_generate_image`，`model=glm-image`（需账号余额） |
| 追求画质 | `model=cogview-3-plus` + `quality=hd` |
| 查看生成历史 | `zhipu_list_images`（可按 `query` 过滤） |
| 删除记录及文件 | `zhipu_delete_image` |
| 查看配置/模型清单 | `zhipu_image_status` |
| 首次填 Key / 换端点 / 换模型 | `configure_zhipu_image` |

## 模型清单

| 模型 | 说明 |
| --- | --- |
| `cogview-3-flash` | **轻量免费版**（默认，用户实测可用） |
| `glm-image` | 文字渲染突出（需账号余额，免费额度不可用） |
| `cogview-3-flash-ex` | 免费版（实测已下线，报"模型不存在"） |
| `cogview-3-flash` | 轻量免费版 |
| `cogview-3` | 标准质量 |
| `cogview-3-plus` | 高质量，配合 `quality=hd` |
| `cogview-4-250304` | CogView-4 固定版本 |

尺寸：`aspect_ratio` 支持 1:1(1024x1024)、4:3(1152x864)、16:9(1280x720)。**免费模型 cogview-3-flash 仅支持这三个尺寸，更大的尺寸不支持**（工具会直接拒绝并提示换付费模型）；也可用 `size=WIDTHxHEIGHT` 显式指定（付费模型适用，长宽均需为 16 的整数倍）。

## 工作流程

1. **首次使用**：先 `zhipu_image_status` 看 `apiKey` 是否为 `(unset)`。未配置时向用户要 Key（在 open.bigmodel.cn 控制台创建，形如 `id.secret`），用 `configure_zhipu_image` 保存——不要回显 Key 原文。默认端点已是国内站 `https://open.bigmodel.cn/api/paas/v4`；国际站用户把 `baseUrl` 设为 `https://api.z.ai/api/paas/v4`。
2. 写提示词：主体 + 构图 + 风格 + 光线 + 画面内需要的准确文字。用户说中文就用中文描述，细节不足时按常识补全。比例默认 1:1，横图选 16:9、常规横构图选 4:3（免费模型不支持竖图比例，竖图需求改用付费模型）。
3. 结果自动保存到图库目录 `<日期>/<id>-N.<ext>`（本机为 `C:\Users\Tony3322\Pictures\AI生图`，与 Agnes 插件共用同一份 `index.json` / `gallery.html`），同时更新历史索引与合并画廊。把返回的绝对路径用 Markdown 链接发给用户。
4. 图片要用于当前项目（网页、文档配图）时，传 `save_copy_to` 指向项目资源目录。
5. 用户提到"图库/历史/画廊"时给出 `gallery.html` 路径。

## 约束

- `n` 最大 4，逐张请求实现。
- 免费模型 `cogview-3-flash` 只支持 1024x1024 / 1152x864 / 1280x720；更大尺寸会报“模型不存在/尺寸不支持”，需要大尺寸时改用付费模型（需账号余额）。
- 不要为了"验证成功"去 read 刚生成的图片，返回值即事实。
- 失败时把服务端错误原文转述（已脱敏）。常见原因：Key 无效/欠费、模型名错误、国内 Key 打到国际端点（反之亦然）、内容审核拦截。
- 智谱生图无独立健康检查端点，连通性实测只能靠真实生成一张小图。
- 修改默认模型/端点前向用户确认一句。