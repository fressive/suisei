---
name: password-spray-fuzz
description: Context-driven Password Spraying & Credential Fuzzing methodology and generator (`人名+Password1k`, `产品名@xxx`, `人名变形`, template transfer, and multi-user horizontal spraying across Web, SSH, DB, and internal pivot services).
---

# Password Spray & Contextual Credential Fuzzing Skill (`password-spray-fuzz`)

在 Web 登录、管理后台、SSH 跳板、数据库与内网横向场景中，**切忌盲目拿 10 万级通用字典死磕单一账号**，优先基于上下文生成「场景组合口令」并按 **「种子采集 → 规则合成 → 横向喷洒 → 梯度扩容」** 推进。

配套脚本（位于本 Skill 目录下 `scripts/`）：
- `scripts/cred_fuzz_gen.py`：合成定制密码表与横向喷洒 `user:pass` 对；
- `scripts/ssh_spray.py`：SSH/SFTP 喷洒执行器（单连接复用、banner/EOF 自动退避、`admin`、`root` 永远排在喷洒第一顺位、默认 `--threads 2`）。

---

## 一、种子采集铁律（发包前先提取 4 类上下文种子）

1. **人名 / 账号**：页面人员、评论区、`/api/users`、`git log`、`/etc/passwd` 等；已发现少量用户名（`<= 15` 个）时**全量纳入喷洒**（防 `admin` 诱饵）。
2. **产品 / 组件 / 品牌词**：`<title>`、Banner、组件名（`dify`, `ofbiz`, `gitlab` 等）；**即使现场指纹不同，仍须把题干 `__origin__` 中的原始品牌词一并传入 `--products`**。
3. **年份与后缀**：默认近 10 年（`2026..2017`）与 `123/1234/123456/888/666/01`。
4. **已知口令模板**：已获任一口令（如 `Alice@2025!`）时提取大小写+分隔符+后缀骨架，平移给其他账号。

---

## 二、合成规则（`cred_fuzz_gen.py`）

核心优先级：**P0 同构模板迁移** → **P1 `产品名/组件名@xxx`** → **P2 人名变形** → **P3 企业复杂度/键盘轨迹** → **P4 原厂默认凭据**（`/usr/share/wordlists/default-creds/all.txt`）→ **P5 `人名 × Password1k` 常用词表**。

```bash
SKILL_DIR="$(find /opt/suisei-skills ./skills -maxdepth 2 -name password-spray-fuzz -type d 2>/dev/null | head -n 1)"
python3 "$SKILL_DIR/scripts/cred_fuzz_gen.py" \
  --users admin,zhangsan,lisi,dev \
  --products dify,oa \
  --known-passwords "Alice@2025" \
  --tier 1k \
  --max-passwords 3500 \
  --max-pairs 25000 \
  --out-passwords ./artifacts/custom_passwords.txt \
  --out-pairs ./artifacts/spray_pairs.txt
```

- `--tier 1k` 自动交错加载 `common-1k.txt` / `chinese-top1k.txt` / `pwdb-top1k.txt` / `corporate.txt` 并保留一半配额给基础词表。
- `--out-pairs` 按 **Password-Outer, User-Inner** 横向排序，避免死磕单一账号。

---

## 三、先横向喷洒（Spray）再纵向扩容（Tiered Fuzz）

1. **快速横向（<15s）**：先用 `--tier 100` 生成高优 `spray_pairs.txt` 扫全量用户，再试 `/usr/share/wordlists/default-creds/all.txt`（未知用户名时也可补充 `/usr/share/wordlists/ctf-micro/usernames.txt`）。
2. **梯度扩容（禁止跳级）**：
   - **Tier 1 (`1k`)**：`/usr/share/wordlists/passwords/pwdb-top1k.txt`、`chinese-top1k.txt`、`common-1k.txt`、`/usr/share/wordlists/ctf-micro/passwords.txt`
   - **Tier 2 (`10k`)**：`common-10k.txt`、`chinese-top10k.txt`、`darkweb-top10k.txt`
   - **Tier 3 (`100k`，仅限无其他入口且目标无惩罚时)**：`common-100k.txt`、`chinese-top100k.txt`、`ncsc-100k.txt`
3. **换梯度 = 换配速**：进入下一梯度前必须回看上一轮 `[SUMMARY]` 与 `probe/cred/<service>` 事实，若延迟增长或接近惩罚窗口先降档/休整。

---

## 四、协议执行与按需参考文档

- **Web 登录接口（JSON/Form/CSRF）**：先测 1 次基准失败响应，脚本静默只打 `[HIT]` 与 `[SUMMARY]`。完整 Python 并发模板按需 `read`：`references/web-spray.md`。
- **SSH / FTP / DB / 内网跳板**：
  - 首选 `scripts/ssh_spray.py`（`--threads 2`、`admin`/`root` 永远排在喷洒第一顺位、遇到 banner/EOF/超时自动退避重入队，**绝不把网络拥塞当作「密码错误」计数**）。
  - **喷洒前先探测目标的限速特征，再动态定档**（如先用 `ssh-keyscan` + 20~30 对小样本测速，**宁慢勿封**）。
  - 详细采样命令、信号诊断调参表、跳板中继流与 `hydra` 备选按需 `read`：`references/ssh-pacing.md`。

```bash
python3 "$SKILL_DIR/scripts/ssh_spray.py" 10.0.0.5 --pairs ./artifacts/spray_pairs.txt
python3 "$SKILL_DIR/scripts/ssh_spray.py" 10.0.0.5:2222 --service ftp \
  --users admin,root,zhangsan --password Dify@2025 --stop-on-hit --out-hits ./artifacts/ssh_hits.txt
```

---

## 五、结果实时沉淀（`record_fact`）

- **探测特征**：写入 `path: "probe/cred/<service>"`（记录单密码耗时、限速/惩罚特征、稳定并发档位），供后续轮次直接复用。
- **命中凭据**：写入 `path: "cred/<service>"`（目标、用户、密码、验证结果），并第一时间跨服务横向复用。
- **梯度未命中**：写入 `path: "negative/cred/<service>"`（写明已测接口、用户集、词表与范围；`UNANSWERED` 条目不得计入已排除边界）。
