---
name: config-path-fuzz
description: Context-driven local configuration and credential file path fuzzing workflow (`config_path_gen.py`, `/proc` runtime anchor extraction, existence-oracle calibration, and single-batch reading) when directory listing is unavailable under LFI or database/service file-read primitives.
---

# 本地配置文件与凭据路径探测 Skill (`config-path-fuzz`)

拿到 LFI、数据库文件读取或受限读取原语且**无法直接列举目录**时，**严禁只凭大脑手写十几个常见词（如 `config.conf`、`credentials.txt`）撞墙后就下 `negative/*` 结论**。统一按 **「环境锚定 → 响应状态标定 → 生成器交叉扩展 → 单脚本批量验证」** 执行。

配套脚本（位于本 Skill 目录下 `scripts/`）：
- `scripts/config_path_gen.py`：基于目标目录（`--dirs`）与上下文词根（`--stems`）按高价值波次交叉生成 `<dir>/<stem>_<role><ext>`、`<dir>/<stem>-<role><ext>`、单文件与双词组合候选矩阵。

---

## 一、第一步：先拿运行时目录与词根锚点（避免瞎猜目录）

在盲猜文件路径之前，先用已获得的读文件原语读取低噪声运行时文件（如返回 `Content-Length: 0` 可改用 raw socket 或忽略长度头读取）：
1. `/proc/self/mountinfo`、`/proc/1/environ`、`/proc/1/cmdline`、`/proc/self/cwd`（定位真实工作目录、`$HOME`、挂载卷以及 `*_URL`/`*_TOKEN`/`*_DB` 等环境变量前缀）；
2. `/etc/hosts`、`/etc/passwd`、应用主配置（如已知服务配置文件及其 `include` 指令）以及 `/etc/periodic/daily`、`/etc/cron.d` 等定时任务目录（注：`run-parts` 执行的 `/etc/periodic/*` 脚本通常无后缀名）。
3. 收集 Prompt 中 **`Context Seeds`** 列出的产品名、环境变量前缀、服务别名与已知用户名，全部汇总作为下一步 `--stems`。

---

## 二、第二步：建立文件存在性状态标定（Oracle）

批量探测前，先用 1 个已知必定存在的文件（如 `/etc/passwd`）和 1 个必定不存在的随机路径确认当前通道如何区分 4 类状态：
- **命中内容**（可读文件）；
- **存在但无权读取**（`Permission denied` —— 高价值提示，说明路径真实存在，可结合角色切换或更高权限排查）；
- **是目录**（`Is a directory` —— 确认目录存在后，把该目录直接加入 `--dirs`）；
- **不存在**（`No such file` —— 确切排除）。

---

## 三、第三步：用 `config_path_gen.py` 生成标准路径矩阵并单脚本批测

```bash
SKILL_DIR="$(find /opt/suisei-skills ./skills -maxdepth 2 -name config-path-fuzz -type d 2>/dev/null | head -n 1)"

python3 "$SKILL_DIR/scripts/config_path_gen.py" \
  --dirs /app,/etc/app,/var/lib/postgresql,/run/secrets \
  --stems "<从Context Seeds与题面/环境变量提取的服务与业务词根，逗号分隔>" \
  --max 60 \
  --out ./artifacts/cfg_paths.txt
```

- **必须先用 `config_path_gen.py` 生成标准矩阵，再在一个脚本里循环读取 `./artifacts/cfg_paths.txt`**（不要按单个文件拆轮次，也不要绕过生成器只手猜十几个路径）。遇网关/限流（如 429）或时间紧凑时，直接调小 `--max`（如 `--max 30` / `--max 50`，生成器默认按最高价值波次优先排序输出）并控制单批并发与 `sleep`，打印 `[HIT]`、`[PERM_DENIED]`、`[IS_DIR]` 与总请求数。
- 遇到二进制或含 NUL 字节导致文本接口报错的文件（常见于 `/proc/*/environ`、`/proc/*/cmdline` 等），用 `offset/length` 分片读取、转十六进制/替换 NUL（如 `replace(..., chr(0), ' ')`）或切换支持二进制的读取通道。

---

## 四、结果实时沉淀（`record_fact`）

- **命中配置文件/凭据**：写入 `path: "cred/<service>"` 或 `path: "harvest/read"`，写明完整路径、关键字段与目标连接坐标。
- **确认目录存在但无权/未命中文件名**：目录存在写入 `recon/fs-dir`；全部 `No such file` 时写入 `negative/recon/config-paths`，必须注明已测试目录、传入的 `--stems` 集合与总候选数。
