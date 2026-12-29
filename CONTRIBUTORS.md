# Contributors

金谷园饺子馆 Skill 的贡献者记录。

## 代码与测试

- [@liuxiaotong](https://github.com/liuxiaotong)（Kai）
  - PR #34：提出并实现零依赖的契约/安全回归测试，覆盖版本与文档一致性、公开能力白名单、参数校验、路径穿越、确认门禁与输出脱敏。
  - 报告 `call` 子命令在参数错误时退出码为 `0` 的问题，推动本仓库修复为统一非零退出码。
  - Issue #33：报告特殊日 `specialDay` 字段被覆盖、导致 MCP 输出 schema 校验失败的问题。

本仓库的 `tests/contract-bundle.test.cjs` 基于其在 PR #34 中的 `test/contract.test.cjs` 改写，适配开发仓构建产物与发布流程。原始提交保留在 Git 历史中。
