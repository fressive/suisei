---
name: password-spray-fuzz
description: Context-driven Password Spraying & Credential Fuzzing methodology and generator (`人名+Password1k`, `产品名@xxx`, `人名变形`, template transfer, and multi-user horizontal spraying across Web, SSH, DB, and internal pivot services).
---

# Password Spray & Contextual Credential Fuzzing Skill (`password-spray-fuzz`)

在渗透测试与多阶段靶场（Web 登录、管理后台、SSH 跳板、MySQL/PostgreSQL/Redis、FTP/SMB、内网横向）中，**切忌盲目拿 10 万级通用字典对单一账号死磕**。真实题目与企业靶场的弱口令高度遵循 **「场景上下文组合」**（如 `产品名@123`、`Dify@2025`、`人名+123456`、`人名+Password1k`、或与已泄露口令同构的模板）。

本 Skill 提供完整的 **「四步解题法：种子采集 → 规则合成（Fuzz）→ 横向喷洒（Spray）→ 梯度扩容」** 以及配套脚本 `scripts/cred_fuzz_gen.py`。

---

## 一、解题第一阶段：在发包前先做「上下文种子采集」

启动任何口令尝试前，必须先从当前已落库的 Facts、页面源码、API 响应、配置文件或报错信息中提取 4 类种子：

1. **人名 / 账号种子（Users & Person Names）**
   - **来源**：Web 页面员工展示/评论区/作者名、接口遍历（`/api/users`、UID 枚举）、Git 提交记录（`git log` 作者邮箱前缀）、SSH 枚举/配置文件（`/etc/passwd`、`ssh_users.txt`）、SSL 证书 `CN`、登录框占位符。
   - **全量覆盖铁律**：当已枚举或发现少量真实用户名（`<= 15` 个，如 `admin, zhangsan, lisi, wangwu, dev, ops, backup`）时，**必须将所有已发现用户全部纳入喷洒列表**。许多题目故意将 `admin` 设为不可破解的强口令诱饵，真正的突破口往往在某个普通人名（如 `zhangsan:zhangsan123` 或 `alice:Alice@2025`）上。
2. **产品名 / 组件名 / 组织名 / 题目名种子（Product & Brand Tokens）**
   - **来源**：HTTP `<title>`、Server/指纹 Banner、开源或商业软件名（如 `ofbiz`, `dify`, `gitlab`, `grafana`, `zabbix`, `weblogic`, `tomcat`, `jenkins`, `gitea`, `minio`, `nexus`）、页面底部版权公司缩写、域名主体、主机名（`hostname`）、题目代号（如 `tsec`, `suisei`, `oa`, `erp`, `crm`）。
3. **年份 / 常见编号种子（Years & Numbers）**
   - 近期年份（`2024`, `2025`, `2026`, `2023`）以及高频数字后缀（`123`, `1234`, `123456`, `888`, `666`, `01`, `001`）。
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
  --years 2024,2025,2026 \
  --known-passwords "Alice@2025" \
  --tier 1k \
  --max-passwords 1500 \
  --max-pairs 8000 \
  --out-passwords ./artifacts/custom_passwords.txt \
  --out-pairs ./artifacts/spray_pairs.txt
```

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
- **直连 SSH 多用户喷洒**：
  ```bash
  hydra -C ./artifacts/spray_pairs.txt -t 8 -f ssh://TARGET:22
  ```
- **直连 SSH 指定用户列表 + `Password1k`**：
  ```bash
  hydra -L ./users.txt -P /usr/share/wordlists/passwords/pwdb-top1k.txt -t 8 -f ssh://TARGET:22
  hydra -L ./users.txt -P /usr/share/wordlists/passwords/chinese-top1k.txt -t 8 -f ssh://TARGET:22
  ```

### 3. 经 WebShell / HTTP-PHP 中继探测内网 SSH（防打崩中继铁律）
当通过单进程 PHP 容器或 HTTP 隧道代理测试内网 `.2+` 节点的 SSH 时：
- **严禁高并发 `hydra`**：高并发会瞬间耗尽 PHP Worker 或导致 socket 假死。
- **优先方案**：在单次 SSH TCP 连接内利用 `paramiko.Transport` 复用 `auth_password`（OpenSSH 默认允许单连接连续尝试 `MaxAuthTries=6` 次密码，速度提升 5 倍且连接极稳），并发严格控制在 `<= 2`。

---

## 五、结果实时沉淀规范（`record_fact`）

1. **一旦命中有效凭据**：
   立即调用 `record_fact`（`path: "cred/<service>"`，如 `cred/ssh`、`cred/web-admin`），写明准确的目标地址、用户名、明文密码及验证结果，并第一时间尝试跨服务横向复用（同一套 `user:pass` 同步测 SSH / Web / DB / `su` / `sudo -l`）。
2. **若完成某梯度仍未命中**：
   在结束或切换方向前，必须调用 `record_fact`（`path: "negative/cred/<service>"`）写明**已排除边界**：
   > 例：`已在 10.0.0.5:8080/login 针对用户 [admin, zhangsan, lisi] 完成 Dify@xxx 规则变体、人名变形及 pwdb-top1k.txt / chinese-top1k.txt 共 3,400 对口令喷洒，全部返回 401 Invalid credentials。`
   这样后续轮次的 Subagent 会直接在「已排除方向与负结论边界」看到该记录，避免重复跑相同词表。
