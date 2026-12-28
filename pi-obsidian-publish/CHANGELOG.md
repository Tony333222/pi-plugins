# Changelog

## [0.1.0] - 2026-12-09

- 首个 Pi 原生版本：由 Qoder 插件 `obsidian-publish` 移植。
- 新增 `extensions/index.ts`，用 `pi.registerTool()` 注册 `obsidian_publish` / `obsidian_list_vaults`，并注册 `/obsidian` 命令。
- 新增 `package.json`（pi-package 清单：`pi.extensions` + `pi.skills`），移除 Qoder 专属 `.qoder-plugin/` 与 `scripts/publish.js`。
- vault 解析优先级：参数 > 环境变量 `OBSIDIAN_VAULT` > Obsidian 配置自动探测。
- `dest` 增加 `..` 逃逸校验；复制仍使用 `COPYFILE_EXCL` 双保险，绝不覆盖。