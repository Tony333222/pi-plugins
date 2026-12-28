# pi-tool-vision

Pi Agent 原生扩展：把图片理解路由到任意 OpenAI 兼容视觉模型，让纯文本对话模型也能「看图」。

由 Qoder/MCP 插件 `qoder-tool-vision` 移植而来：剥离 MCP stdio 运行时，六个 MCP 工具原样改成 pi 的 `registerTool` 工具，全部业务逻辑（格式嗅探、像素尺寸解析、JSON 框归一化、能力探针）保持不变。零第三方依赖。

## 工具

| 工具 | 功能 |
|---|---|
| `describe_image` | 用视觉模型看 1-4 张图并回答问题；`json=true` 返回结构化结果 |
| `ocr_image` | 逐字转写图中文字；「没有文字」是成功结果 |
| `locate_in_image` | 定位目标，返回原图像素坐标边界框 |
| `probe_vision_model` | 实测端点是否真能读图（控制请求 + 两张纯色探针 PNG） |
| `vision_status` | 查看配置（Key 脱敏）；`check=true` 实测连通性 |
| `configure_vision` | 写入端点/模型/密钥/限额到 settings.json |

## 安装

```bash
pi install <本目录>
```

## 配置

配置文件默认 `~/.pi-tool-vision/settings.json`；不存在时只读回退加载旧版 `~/.qoder-tool-vision/settings.json`（与 Qoder 版共用已有配置）。

- `VISION_BASE_URL` / `VISION_MODEL` 环境变量优先于配置文件
- Key 解析顺序：settings.json 的 `apiKey` → `apiKeyEnv` 指向的环境变量（默认 `VISION_API_KEY`）→ `OPENAI_API_KEY`
- 数据目录可用 `PI_TOOL_VISION_HOME`（或旧版 `QODER_VISION_HOME`）覆盖

## 失败语义

- `VISION_BACKEND_UNAVAILABLE`：鉴权/配额/端点/网络问题，换措辞重试没有用
- `VISION_CONTENT_FILTERED`：图片被端点内容策略拒绝，请换图
- 探针 `unknown`：只是「这次没测成」，不能当作「模型不支持图片」的结论

## 许可

MIT。