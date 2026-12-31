---
name: sensenova-image
description: 通过日日新 SenseNova U1.6 Lite（sensenova-u1.6-lite）生图与图片编辑接口生成或修改图片，并管理本地图库与历史记录。当用户要求"用 SenseNova 画图/日日新生图/U1.6 Lite 出图/用 SenseNova 改图"，或询问 SenseNova 生图配置、历史、图库时使用。
---

# SenseNova 生图（sensenova-image）

通过 pi 扩展 `pi-sensenova-image` 注册的工具，专门调用日日新 **SenseNova U1.6 Lite**（`sensenova-u1.6-lite`）完成文生图与图片编辑，并维护本地图库与历史索引。

## 工具选择

| 用户意图 | 工具 |
| --- | --- |
| 用 SenseNova 画一张新图 | `sensenova_generate_image` |
| 一次出多张（"来 4 张备选"） | `sensenova_generate_image`，`n=2..4` |
| 用已有图片做参考/换背景/改场景/修正文字 | `sensenova_edit_image` + `image_paths`（1-5 张，第 1 张为主编辑图） |
| 查看以前生成过什么 | `sensenova_list_images`（可按 `query` 过滤） |
| 删除某条记录及文件 | `sensenova_delete_image` |
| 配置异常、问连没连通 | `sensenova_image_status`（`check=true` 实测端点） |
| 换 Key/尺寸/水印/图库等配置 | `configure_sensenova_image` |

## 工作流程

1. 首次使用或用户说配置好了：先 `sensenova_image_status` 确认 `apiKey` 已设置。若显示 `(unset)`，向用户要 Key 后用 `configure_sensenova_image` 保存（不要回显 Key 原文）。
2. 写提示词：主体 + 构图 + 风格 + 光线 + 画面内需要的准确文字。用户说中文就用中文描述，细节不足时按常识补全，不要反问琐碎问题。
   - 比例按内容选：默认 1:1（2048x2048）；横图 16:9（2720x1536）；竖图 9:16（1536x2720）；海报 2:3 / 3:2。也可以显式传 `size`（32 的倍数，512~4096，比例 ≤3:1）。
3. 需要"角色/物体保持一致，换个场景"时，用 `sensenova_edit_image` 并传入上一张成图的路径或历史 id 作为参考；第 1 张是主编辑图，最多 5 张。
4. 结果文件自动保存在图库目录（本机为 `C:\Users\Tony3322\Pictures\AI生图\<日期>\<id>-N.<ext>`，与 pi-image-gen、pi-zhipu-image 共用同一份 `index.json` / `gallery.html`，来源标签显示 SenseNova），同时更新历史索引与画廊。把返回的绝对路径用 Markdown 链接发给用户。
5. 若图片要用于当前项目（网页、文档配图），传 `save_copy_to` 指向项目内的资源目录，而不是只留在图库里。
6. 用户提到"图库/历史/画廊"时，给出 `gallery.html` 的路径（`sensenova_image_status` 或 `sensenova_list_images` 的返回里有）。

## 配置（单个 config.json）

所有用户配置集中在 `~/.pi/agent/sensenova-image/config.json`，用 `configure_sensenova_image` 修改即可：

- `apiKey`（优先环境变量 `SENSENOVA_API_KEY`）
- `baseUrl`（默认 `https://token.sensenova.cn/v1`）
- `size` 默认 `auto`；`outputFormat`（png/jpeg/webp）；`responseFormat`（b64_json/url）
- `watermark`（默认 false 无水印，官方当前免费公测）、`promptExtend`、`selfCorrection`
- `timeoutMs`、`maxImagesPerCall`、`library`（图库根目录）

## 约束

- 接口 `n` 仅支持 1，多张由插件逐张请求实现；单张耗时约 8-20 秒。
- `response_format=url` 返回的链接 24 小时失效；插件默认 `b64_json` 直接落盘，不受影响。
- 编辑接口必须至少传 1 张图片，不能只靠 prompt。
- 不要为了"验证成功"去 read/glob 刚生成的图片，返回值即事实。
- 生图失败时把服务端错误原文转述给用户（已脱敏），常见原因是配额、Key、网络。
