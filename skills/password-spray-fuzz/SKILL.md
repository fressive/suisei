---
name: password-spray-fuzz
description: Context-driven Password Spraying & Credential Fuzzing methodology and generator (`人名+Password1k`, `产品名@xxx`, `人名变形`, template transfer, and multi-user horizontal spraying across Web, SSH, DB, and internal pivot services).
---

# Password Spray & Contextual Credential Fuzzing Skill (`password-spray-fuzz`)

在渗透测试与多阶段靶场（Web 登录、管理后台、SSH 跳板、MySQL/PostgreSQL/Redis、FTP/SMB、内网横向）中，**切忌盲目拿 10 万级通用字典对单一账号死磕**。真实题目与企业靶场的弱口令高度遵循 **「场景上下文组合」**（如 `产品名@123`、`Dify@2025`、`人名+123456`、`人名+Password1k`、或与已泄露口令同构的模板）。

本 Skill 提供完整的 **「四步解题法：种子采集 → 规则合成（Fuzz）→ 横向喷洒（Spray）→ 梯度扩容」**，并配套两个脚本：
- `scripts/cred_fuzz_gen.py`：按上下文规则合成定制密码表与 `user:pass` 喷洒对（纯生成，不发网络请求）；
- `scripts/ssh_spray.py`：标准 SSH/SFTP 喷洒执行器（paramiko 单连接复用、banner/EOF 自动退避重试、绝不吞密码、admin/root 强制第一顺位、默认 `--threads 2`）。

---

## 一、解题第一阶段：在发包前先做「上下文种子采集」

启动任何口令尝试前，必须先从当前已落库的 Facts、页面源码、API 响应、配置文件或报错信息中提取 4 类种子：

1. **人名 / 账号种子（Users & Person Names）**
   - **来源**：Web 页面员工展示/评论区/作者名、接口遍历（`/api/users`、UID 枚举）、Git 提交记录（`git log` 作者邮箱前缀）、SSH 枚举/配置文件（`/etc/passwd`、`ssh_users.txt`）、SSL 证书 `CN`、登录框占位符。
   - **全量覆盖铁律**：当已枚举或发现少量真实用户名（`<= 15` 个，如 `admin, zhangsan, lisi, wangwu, dev, ops, backup`）时，**必须将所有已发现用户全部纳入喷洒列表**。许多题目故意将 `admin` 设为不可破解的强口令诱饵，真正的突破口往往在某个普通人名（如 `zhangsan:zhangsan123` 或 `alice:Alice@2025`）上。
2. **产品名 / 组件名 / 组织名 / 题目名种子（Product & Brand Tokens）**
   - **来源**：HTTP `<title>`、Server/指纹 Banner、开源或商业软件名（如 `ofbiz`, `dify`, `gitlab`, `grafana`, `zabbix`, `weblogic`, `tomcat`, `jenkins`, `gitea`, `minio`, `nexus`）、页面底部版权公司缩写、域名主体、主机名（`hostname`）、题目代号（如 `tsec`, `suisei`, `oa`, `erp`, `crm`）。
   - **保留题干初始品牌词铁律**：即使首跳页面指纹与题目描述不一致（例如题干 `__origin__` 提到 `Weaver/泛微`，而入口/内网页面显示另一套公司名或 OA 名称），**依然必须把题干中的品牌/系统词（如 `weaver`）一并传入 `--products`**，绝不能在发现实际指纹后把题干关键字丢弃。
3. **年份 / 常见编号种子（Years & Numbers）**
   - 默认覆盖最近 10 年（由近到远，如 `2026`–`2017`）以及高频数字后缀（`123`, `1234`, `123456`, `888`, `666`, `01`, `001`）。
4. **已获口令的结构模板种子（Known Password Skeletons）**
   - 若已在前序阶段（如配置文件、LFI、数据库、其他节点）拿到过任何一个密码（例如 `Alice@2025!` 或 `Dify_2025#`），立即提取其**「大小写形式 + 分隔符 + 后缀」**模板，平移套用到其他用户名和产品名上（如 `Bob@2025!`, `Admin@2025!`, `Root@2025!`）。

---

## 二、解题第二阶段：6 类高命中率规则口令合成（Contextual Fuzzing）

优先使用本 Skill 目录下的 `scripts/cred_fuzz_gen.py` 一键合成高优先级定制字典与横向喷洒 `user:pass` 对：

### 1. 核心合成模式清单
| 优先级 | 模式类别 | 典型生成示例 | 适用场景 |
| :--- | :--- | :--- | :--- |
| **P0** | **同构模板迁移** | 已知 `Alice@2025!` $\rightarrow$ `Bob@2025!`, `Admin@2025!`, `Zhangsan@2025!` | 多节点内网横向、同系统多账号 |
| **P1** | **产品名/组件名@xxx** | `dify@123`, `Dify@123`, `Dify@123456`, `Dify@2025`, `Dify@2026!`, `DIFY@123`, `dify_admin`, `ofbiz` | Web 后台、开源/商业组件管理端、定制业务系统 |
| **P2** | **人名/用户名自身变形** | `zhangsan`, `zhangsan123`, `zhangsan123456`, `zhangsan@123`, `Zhangsan@123`, `Zhangsan@2025`, `zhangsan888`, `zhangsan@dify` | 员工账号、SSH 跳板机、Git/OA/邮箱账号 |
| **P3** | **企业策略与键盘轨迹** | `Aa123456`, `Aa123456!`, `Aa@123456`, `P@ssw0rd`, `Pass@123`, `Admin@123`, `Admin@123456`, `Root@123`, `1qaz2wsx`, `1qaz@WSX`, `Qwer@1234` | 要求「大小写+数字+符号」复杂度校验的后台与域/Linux 账号 |
| **P4** | **组件原厂默认凭据对** | `/usr/share/wordlists/default-creds/all.txt`（1511 对 `user:pass`，如 `admin:ofbiz`, `tomcat:s3cret`） | 各类中间件、数据库、设备默认后台 |
| **P5** | **人名 × Password1k 常用词表** | 已枚举人名 $\times$ (`common-100.txt` $\rightarrow$ `pwdb-top1k.txt` / `chinese-top1k.txt` / `common-1k.txt`) | 常规弱口令（中文环境必加 `chinese-top1k.txt`） |

### 2. 调用 `cred_fuzz_gen.py` 生成定制字典与喷洒对

你可以直接通过 `bash` 运行本 Skill 目录下的 `scripts/cred_fuzz_gen.py`（将该路径替换为当前 Skill 所在目录下的 `scripts/cred_fuzz_gen.py`）：

```bash
# 示例：针对已枚举用户 (admin, zhangsan, lisi, dev) 与产品名 (dify, oa) 生成定制密码表与横向喷洒 user:pass 对
SKILL_SCRIPT="$(find /opt/suisei-skills ./ -name cred_fuzz_gen.py 2>/dev/null | head -n 1)"
python3 "$SKILL_SCRIPT" \
  --users admin,zhangsan,lisi,dev \
  --products dify,oa \
  --known-passwords "Alice@2025" \
  --tier 1k \
  --max-passwords 3500 \
  --max-pairs 25000 \
  --out-passwords ./artifacts/custom_passwords.txt \
  --out-pairs ./artifacts/spray_pairs.txt
```

- `--years` 默认自动覆盖最近十年（按年份倒序优先近期年份，如 `2026..2017`），通常无需手动覆盖；仅需收窄或追加更早年份时传 `--years`。
- `--tier 1k` 会把 `common-100.txt` 后继的 `common-1k.txt` / `chinese-top1k.txt` / `pwdb-top1k.txt` / `corporate.txt` 轮询交错加载，并强制保留一半 `--max-passwords` 配额给基础词表，避免被大量 `--products`/`--users` 变体挤掉 `common-1k.txt`。

- `--out-passwords`：输出按命中率从高到低去重排序的纯密码列表（适合单用户爆破或 `hydra -P`）。
- `--out-pairs`：输出按 **横向喷洒顺序（Password-Outer, User-Inner）** 排列的 `user:password` 列表（先轮询每个用户的同名/人名高概率变形，再按密码优先级横向轮询所有用户，避免死磕单个诱饵账号，可直接喂给 `hydra -C` 或自定义脚本）。

---

## 三、解题第三阶段：先横向喷洒（Spray）再纵向加深（Tiered Fuzz）

### 阶段 A：快速横向喷洒（Password Spraying，耗时 < 15s）
当存在多个候选用户名（如 3~20 个用户）时：
1. **第一波（人名变形 + `产品名@xxx` + Top 100）**：
   先用 `--tier 100` 生成高优 `spray_pairs.txt`（通常仅数百至两千对），横向测遍所有用户。
2. **第二波（组件默认凭据 `default-creds/all.txt`）**：
   若目标为知名中间件/服务（SSH/MySQL/PostgreSQL/Tomcat/FTP），检查 `/usr/share/wordlists/default-creds/sources/` 下对应服务的默认凭据表。

### 阶段 B：人名 + Password1k / 10k 纵向扩容（Targeted Fuzzing）
若阶段 A 未命中，对**已确认真实存在**的用户名按词表梯度逐级扩大（不要跳级）：
1. **Tier 1 (`1k` 级)**：`/usr/share/wordlists/passwords/pwdb-top1k.txt`、`/usr/share/wordlists/passwords/chinese-top1k.txt`（中文/拼音人名必测）、`/usr/share/wordlists/passwords/common-1k.txt`（SSH 蜜罐高频 Top 1k）。
2. **Tier 2 (`10k` 级)**：`/usr/share/wordlists/passwords/common-10k.txt`、`/usr/share/wordlists/passwords/chinese-top10k.txt`、`/usr/share/wordlists/passwords/darkweb-top10k.txt`。
3. **Tier 3 (`100k` 级，仅在明确无其他漏洞入口且服务响应极快时使用)**：`common-100k.txt`、`chinese-top100k.txt`、`ncsc-100k.txt`、`honeypot-multi.txt`。

**换梯度 = 换配速**：每进入下一梯度前，先回看上一梯度的 `[SUMMARY]`（`requeued`/`unanswered`/单对耗时）与已记录的 `probe/cred/<service>` 探测事实——累计失败量变大后服务端惩罚阈值（fail2ban/PerSourcePenalties）会更早触发；必要时按第四节对照表降档休整，再开新梯度，而不是带着旧档位硬冲。

---

## 四、解题第四阶段：各协议实战执行模板与防坑规范

### 1. Web 登录接口（JSON / Form / 含 CSRF 或预检逻辑）
Web 登录优先用 `write` 工具落盘一个紧凑的 Python `requests.Session` / `concurrent.futures` 喷洒脚本，**不要写超长单行命令**：
- **先测 1 次基准请求**：确认正常失败的 HTTP 状态码、响应长度与错误文案（如 `"Invalid password"` vs `"User does not exist"`）。**若错误文案区分「用户不存在」与「密码错误」，先用单密码喷洒筛出真实存在的用户，再只对有效用户跑 `Password1k`！**
- **静默输出铁律**：脚本内**严禁打印每一次失败尝试**，只打印 `[HIT] user:pass`、异常状态码变化以及最终 `[SUMMARY] tested N pairs`。

```python
# Web 横向喷洒模板（先 write 到 spray_web.py 再通过 bash 运行）
import concurrent.futures, requests

URL = "http://TARGET:PORT/api/login"
PAIRS_FILE = "./artifacts/spray_pairs.txt"

def test_pair(line: str):
    user, pw = line.split(":", 1)
    try:
        r = requests.post(URL, json={"username": user, "password": pw}, timeout=6, allow_redirects=False)
        # 根据基准失败特征过滤：例如失败固定包含 "Invalid" 或 status_code == 401
        if r.status_code in (200, 302) and "Invalid" not in r.text and "错误" not in r.text:
            return f"[HIT] {user}:{pw} (status={r.status_code}, len={len(r.text)})"
    except Exception:
        pass
    return None

pairs = [l.strip() for l in open(PAIRS_FILE, encoding="utf-8") if ":" in l]
hits = []
with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
    for res in ex.map(test_pair, pairs):
        if res:
            print(res, flush=True)
            hits.append(res)
print(f"[SUMMARY] tested={len(pairs)} hits={len(hits)}")
```

### 2. 直连 SSH / FTP / MySQL / PostgreSQL / Redis
- **首选：本 Skill 内置的标准 SSH 喷洒执行器 `scripts/ssh_spray.py`**（防丢包 + 连接复用 + 强制 admin/root 优先）：
  ```bash
  # 先用 cred_fuzz_gen.py 生成 spray_pairs.txt，再用 ssh_spray.py 执行（user 按块轮询，admin/root 永远第一顺位）
  python3 "$SKILL_SCRIPT_DIR/scripts/ssh_spray.py" 10.0.0.5 --pairs ./artifacts/spray_pairs.txt

  # 组件原厂默认凭据表（user:pass 对）直接喂入
  python3 "$SKILL_SCRIPT_DIR/scripts/ssh_spray.py" 10.0.0.5 --pairs /usr/share/wordlists/default-creds/all.txt --stop-on-hit

  # 少量已知用户 + 单一密码（如统一弱口令）横向快测，命中即停并把凭据写盘
  python3 "$SKILL_SCRIPT_DIR/scripts/ssh_spray.py" 10.0.0.5:2222 --service ftp \
    --users admin,root,zhangsan,lisi --password Dify@2025 --stop-on-hit --out-hits ./artifacts/ssh_hits.txt
  ```
  **喷洒前先探测目标的限速特征，再动态定档**（Agent 控制循环，两次 `ssh_spray.py` 调用之间决策）：

  **第 1 步 · 探测（写清采样，不靠感觉）**：不要一上来就跑全量。先切一小份样本探路：
  ```bash
  # 零成本探测：banner/KEX 是否始终可用（不消耗任何 auth 尝试，也几乎不触发 MaxStartups 计数）
  time ssh-keyscan -T 5 -p 22 10.0.0.5 > ./artifacts/target_banner.txt 2>&1   # 连试 2~3 次记录耗时
  # 耗时采样探测：head 切 20~30 对，计时跑一轮，读完输出再决定正式档位
  head -n 24 ./artifacts/spray_pairs.txt > ./artifacts/probe_pairs.txt
  time python3 "$SKILL_SCRIPT_DIR/scripts/ssh_spray.py" 10.0.0.5 --pairs ./artifacts/probe_pairs.txt --threads 1
  ```
  从中提取四个手感值：**TCP/KEX 建立耗时**（`ssh-keyscan` 计时）、**单对密码判定耗时**、**requeued/unanswered 数**、**失败计数是否异常增长**（对照 `[SUMMARY]`）。基线探测一轮即可，后续每个词表梯度换档时允许再探测一轮。

  **第 2 步 · 信号 → 诊断 → 调参对照表**：
  | 探测轮观察到的信号 | 判断依据 | 下一轮 `ssh_spray.py` 参数调整 |
  | :--- | :--- | :--- |
  | `requeued` 集中出现且 `unanswered=0` | `MaxStartups` 满载（10:30:60 默认）或瞬时拒绝，重试能自愈 | `--threads` 降 1（最低 1）；`--backoff 3`~`10`；`--auths-per-conn` 降到 3（每连接更少但更"轻"的脚印） |
  | 每对密码判定耗时**逐次变慢**（从毫秒级涨到秒级） | PAM `auth sufficient pam_faildelay` / fail2ban 风格的服务端惩罚延迟在累积 | **绝对不要加并发**：保持 `--threads 1`，并把样本拆小、分多轮跑；每轮之间主动 `sleep`（先等上次惩罚窗口，经验值 30s~10min） |
  | `ssh-keyscan` 都拿不到 banner（超时/EOF）且 `unanswered>0` | 目标或链路已将本源 IP 列入黑名单/半开连接堆积 | 停止喷洒！检查入口路径（换 veth/代理/换时段）；恢复后从 `negative` 边界的下一对继续，**不要把黑名单期测掉的密码算进已排除** |
  | `requeued=0` 且响应稳定在毫秒级 | 目标无防护或阈值远未触顶 | 可升 `--threads 2` → `4`（直连）；走中继**封顶 2**；`--backoff` 保持默认 |
  | `auth_disabled>0`（`password-auth refused`） | sshd 只允许 publickey（或该用户禁止密码登录） | 该用户立即停测，剩余密码不计为失败；转而找 publickey 泄露/其它入口 |

  **第 3 步 · 配速纪律（写死上限，动态的只有 Agent 的判断）**：
  - 直连目标：`--threads` 封顶 **4**；任何 HTTP/PHP/单进程中继：封顶 **2**。
  - `--backoff` 只在观察到 `requeued` 后才上调；见到 `unanswered` 一律先修链路再谈配速。
  - 升档必须逐级、有测据：`1 → 2 → 4`，每一档跑一轮小样本确认 `requeued=0` 再升下一档；**宁慢勿封**——被封掉的 IP 会让后续所有方向（枚举/漏洞利用/横向）全部失效，代价远大于慢几分钟。
  - 同一目标累计失败尝试明显过量时（如已跑完整个 1k 词表），在记录负边界前**主动休整一段**再换下一梯度，避开 PerSourcePenalties 的累计惩罚窗口。

  **第 4 步 · 探测结论入库**：把实测到的限速特征写入事实，后续轮次直接复用既定档位、不必重探：
  > `record_fact`（`path: "probe/cred/ssh"`）：`10.0.0.5:22 探测结论：单密码判定 ~80ms、无惩罚延迟、--threads 2 / --auths-per-conn 5 稳定无 requeued；MaxStartups 或 fail2ban 未观测到触发。`

  **为什么用它而不是 `hydra` / 临时手写 paramiko 脚本**：
  1. **单连接多密码复用**：每条 `paramiko.Transport` 连接连续测同一用户的 5 个密码（`--auths-per-conn 5`，低于 OpenSSH `MaxAuthTries=6`）再重连，TCP/KEX 握手数与 `MaxStartups` 冲击降低约 80%。注意 OpenSSH 会拒绝同连接中途换用户名（`Change of username or service not allowed`），所以一个批次必然是单用户。
  2. **Banner/EOF 错误自动退避重入队（绝不吞密码）**：遇到 `Error reading SSH protocol banner`、`EOFError`、连接重置/超时等网络故障时，未测完的密码会退避后自动重新入队、换新连接重试，**绝不把网络拥塞当作「密码错误」计数**。真正「未送达」(UNANSWERED) 的密码会在 `[SUMMARY]` 中单独列出，`record_fact` 负结论时**不得**把它们算进已排除边界。
  3. **默认低并发（`--threads 2`）+ 强制保留 admin/root 优先**：无论其它用户被枚举出多少，`admin`、`root` 永远排在喷洒第一顺位（每块密码首先测这两个特权账号）。
  4. **静默输出铁律内置**：只打印 `[HIT]`、`UNANSWERED`/`auth refused` 少量事件与最终 `[SUMMARY] tested=N hits=M`，不打印每次失败。
- **直连 SSH 多用户喷洒（hydra 备选，目标稳定、允许并发时）**：
  ```bash
  hydra -C ./artifacts/spray_pairs.txt -t 8 -f ssh://TARGET:22
  ```
- **直连 SSH 指定用户列表 + `Password1k`（hydra 备选）**：
  ```bash
  hydra -L ./users.txt -P /usr/share/wordlists/passwords/pwdb-top1k.txt -t 8 -f ssh://TARGET:22
  hydra -L ./users.txt -P /usr/share/wordlists/passwords/chinese-top1k.txt -t 8 -f ssh://TARGET:22
  ```

### 3. 经 WebShell / 跳板机 / HTTP-PHP 中继探测内网 SSH（防打崩与标准执行流）
当目标位于仅能从已控入口/跳板容器访问的内网（如 `172.18.0.2`）时，**严禁在跳板里随手拼 `pw.txt` 并用高并发 `sshpass`/`hydra` 猛打**（极易触发 `MaxStartups` 拥塞、IP 临时封禁甚至容器重建导致 IP/指纹漂移）：
1. **先在 Suisei 本地用 `cred_fuzz_gen.py` 生成完整 `spray_pairs.txt`**（务必包含题干 `__origin__` 品牌词、页面公司名与所有已枚举用户名）。
2. **标准执行方式（二选一）**：
   - **经中继在本机跑 `ssh_spray.py`（首选）**：在已控入口起轻量 `socat` / PHP TCP 中继将内网 `TARGET:22` 暴露到可达端口，然后在本机直接运行 `python3 "$SKILL_SCRIPT_DIR/scripts/ssh_spray.py" <RELAY_HOST> --port <RELAY_PORT> --pairs ./artifacts/spray_pairs.txt --threads 2`（单连接复用 5 次认证 + `--auth-timeout 15` 防假死 + 自动退避重入队 + 连续断连触发 `CIRCUIT_OPEN` 熔断）。**严禁同时在同一入口跳板容器内起高并发 `curl_multi`/`hydra` 洪泛**，以免抢占跳板 CPU 造成 `socat` 断流或把目标容器打崩。
   - **无直接 TCP 端口可达时传进跳板跑**：若跳板容器有 `python3` + `paramiko`（或把 `spray_pairs.txt` 分块上传），直接把 `ssh_spray.py` 与 `spray_pairs.txt` 上传到跳板 `/tmp/` 后用 `--threads 1`~`2` 执行；若跳板无 `paramiko` 只能用 `sshpass`/`ftp`，也必须按 `spray_pairs.txt` 顺序以并发 `<= 2`、失败后退避重测的方式慢速执行，不得把超时/断连计为密码错误。

---

## 五、结果实时沉淀规范（`record_fact`）

1. **一旦命中有效凭据**：
   立即调用 `record_fact`（`path: "cred/<service>"`，如 `cred/ssh`、`cred/web-admin`），写明准确的目标地址、用户名、明文密码及验证结果，并第一时间尝试跨服务横向复用（同一套 `user:pass` 同步测 SSH / Web / DB / `su` / `sudo -l`）。
2. **若完成某梯度仍未命中**：
   在结束或切换方向前，必须调用 `record_fact`（`path: "negative/cred/<service>"`）写明**已排除边界**：
   > 例：`已在 10.0.0.5:8080/login 针对用户 [admin, zhangsan, lisi] 完成 Dify@xxx 规则变体、人名变形及 pwdb-top1k.txt / chinese-top1k.txt 共 3,400 对口令喷洒，全部返回 401 Invalid credentials。`
   这样后续轮次的 Subagent 会直接在「已排除方向与负结论边界」看到该记录，避免重复跑相同词表。
