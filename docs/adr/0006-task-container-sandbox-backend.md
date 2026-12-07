# ADR-0006: 任务级 Docker 沙盒作为沙盒后端

- **状态**: 已采纳
- **日期**: 2026-12-07

## 背景

Subagent 需要执行真实命令（nmap、ffuf、java-chains…）。这些工具装在宿主上会带来
两个问题：宿主环境不可复现，以及 Agent 之间的文件系统隔离只能靠 bwrap/Landlock 这类
用户态方案兜底。

## 决策

沙盒后端有三种：`local`（bwrap / Landlock）、`host`（宿主直接执行）、
`docker`（按 Task 起独立容器）。

`docker` 后端下，每个 Task 一个容器（`suisei-sandbox:latest`），workspace 与共享
产物目录以 bind mount 挂进容器；Subagent 的 bash 全部经 `docker exec` 执行，
read/write/edit 则直接操作宿主文件系统（挂载保证两边看到同一份文件）。

工具链固化在镜像里，版本与 SHA256 全量校验。

## 理由

- 工具集可复现，不依赖宿主装了什么。
- 容器提供比用户态隔离更强的边界。
- bash 之外的文件工具走宿主，避免把整个文件系统语义塞进容器。

## 代价

- 镜像体积变大（工具链 + 离线知识基线）。
- 容器内看不到宿主的环境变量与路径。
- 多一层 `docker exec` 的延迟。

## 影响

`agent/docker-sandbox.ts` 管理容器生命周期；`agent/sandbox-tools.ts` 按后端选择隔离层。
`docker` 不可用时自动降级，并在设置与日志中显式说明降级到哪个后端。
