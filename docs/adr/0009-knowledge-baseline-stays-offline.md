# ADR-0009: 离线知识基线随镜像分发

- **状态**: 已采纳
- **日期**: 2026-12-07

## 背景

攻击过程中需要的参考资料（方法论、payload 列表、词表）要么联网取，要么预置在镜像里。
联网取在评测环境与离线部署里不可用。

## 决策

离线知识基线随镜像分发到 `/opt/knowledge`：

- HackTricks 方法论
- PayloadsAllTheThings 技术与 payload 参考
- SecLists 精选子集（web / passwords / usernames）

上游内容按完整 commit SHA 钉死，blob-less fetch 保持层体积小。
检索通过 `pentest-knowledge-lookup <keyword>`，返回参考文件路径而不是摘录，
要求 Agent 读完文件再动手。

## 理由

- 参考资料全文比摘要有用：payload 与绕过细节通常在文件深处。
- SHA 钉死保证内容可复现，也避免上游被篡改。
- 关键词检索 + 全文阅读，比预置提示词更省上下文。

## 代价

- 镜像体积增加约 30 MB。
- 关键词检索召回有限，需要 Agent 换词重试。
- 基线内容会过期，需要定期更新 SHA。

## 影响

`scripts/install-knowledge-baseline.sh` 构建基线，
`scripts/pentest-knowledge-lookup.sh` 提供检索，
两者都在 `sandbox-base` 层，因此任务沙盒与主程序镜像都可用。
