# Changelog

## [0.1.0] - 2026-12-09

- 首个 Pi 原生版本：由 Qoder 插件 `siyuan-publish` 移植。
- 新增 `extensions/index.ts`，用 `pi.registerTool()` 注册 `siyuan_send` / `siyuan_upload_asset` / `siyuan_status`，并注册 `/siyuan` 命令。
- 新增 `package.json`（pi-package 清单：`pi.extensions` + `pi.skills`），移除 Qoder 专属 `.qoder-plugin/`。
- 多目标配置（`targets`）逐实例发布/上传，一个实例失败不影响其余；支持 `SIYUAN_PUBLISH_CONFIG` 指定配置文件。
- 上传资源不再要求配置 `notebook`；`siyuan_status` 支持 `check` / `list_notebooks` 只读诊断。
- 保留 `skills/send-to-siyuan/scripts/` 下的零依赖 CLI 脚本作为备用。