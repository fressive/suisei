---
name: captcha-solver
description: Practical CAPTCHA solving decision tree, built-in dot-matrix template solver (solve_captcha.py / dot_matrix_wave), PNG preprocessing (preprocess_captcha.py), ddddocr automation for high-frequency recognition (>5 requests), and vision fallback (inspect_image / read) for low-frequency hard CAPTCHAs (1–5 requests).
---

# 验证码识别与绕过 Skill (`captcha-solver`)

遇到图形验证码时，**严禁一上来就盲写多版像素逆向脚本死磕**，按 **「零成本绕过 → 频次与难度分流 → 严格收敛」** 执行。

---

## 一、第零步：先用 2~3 次请求排查「零成本绕过」

1. **复用/未失效**：同一 Session 下已通过或错误的验证码能否重复提交？
2. **参数绕过**：删去字段、传 `""`、传数组 `code[]=1`、或改 Form/JSON 是否跳过校验？
3. **明文泄露**：答案是否在 HTML/JS、未签名 Cookie、JSON 字段或 SVG `<text>` 中？
4. **TTL / 会话绑定**：验证码是否与 Cookie 强绑定、每次刷新还是固定窗口轮换？

---

## 二、第一步：核心分流决策（高频 vs 低频）

| 场景 | 选择路线 | 核心策略 |
| :--- | :--- | :--- |
| **需要高频 / 批量自动识别**（`> 5` 次校验） | **路线 A：本地自动脚本** | 用 `ddddocr` / `tesseract` / 模板匹配写自动脚本，先小样本实测再批跑；**严禁**逐张用 `inspect_image` 或 `read`（最多抽样 1 张） |
| **只需低频识别（`1 ~ 5` 次）且难度高**（粗波浪线/离散点阵/艺术字） | **路线 B：视觉识别 / 模板直解** | 先查内置模板 `scripts/solve_captcha.py --list`（如 **`dot_matrix_wave`** 可 `<1s` 直解）；否则优先用 **`inspect_image`**（prompt 写客观字符转录，禁写 `captcha/bypass`），或用 `preprocess_captcha.py` 转 PNG 后 `read` |
| **低频且无视觉能力与 `inspect_image`** | **路线 A（轻量脚本）** | 禁对图片调 `read`；按色彩聚类/终端点阵打印最小化脚本求解 |

---

## 三、路线 A 与内置模板工具（`preprocess_captcha.py` / `solve_captcha.py`）

```bash
SKILL_DIR="$(find /opt/suisei-skills ./skills -maxdepth 2 -name captcha-solver 2>/dev/null | head -n 1)"
# 1. 快速探路 (ddddocr + 生成 raw_3x / clean_3x PNG)
python3 "$SKILL_DIR/scripts/preprocess_captcha.py" ./artifacts/cap.png --out-dir ./artifacts --ocr
# 2. 内置模板直解 (如 5x7 点阵 + 彩色波浪线 dot_matrix_wave)
python3 "$SKILL_DIR/scripts/solve_captcha.py" --list
python3 "$SKILL_DIR/scripts/solve_captcha.py" ./artifacts/cap.bmp --template dot_matrix_wave --prefix RB- --length 8 --charset hex --json
```

`ddddocr` 批量脚本模板与点阵手动退避细节按需 `read`：`references/ddddocr-template.md`。

---

## 四、路线 B：视觉识别操作（`inspect_image` / `preprocess_captcha.py` + `read`）

- **已挂载 `inspect_image`**：直接传入原图路径（自动 `.bmp→PNG` 去噪放大，仅返回文本不污染长上下文）；若长串差 1~2 位，可先 `--close` 或切半再局部识别。
- **需直接 `read` 原图**：多数多模态网关不接受 `.bmp`，先转放大 PNG（`<100ms`）：

```bash
SKILL_DIR="$(find /opt/suisei-skills ./skills -maxdepth 2 -name captcha-solver 2>/dev/null | head -n 1)"
python3 "$SKILL_DIR/scripts/preprocess_captcha.py" ./artifacts/cap.bmp --out-dir ./artifacts --scale 3 --close
```

生成 `./artifacts/cap_raw_3x.png` 与 `./artifacts/cap_clean_3x.png`。宽图裁切与混淆位兜底技巧按需 `read`：`references/vision-tips.md`。

---

## 五、收敛与 Fact 记录铁律

1. **禁止版本叠罗汉**：同一解码思路连改 **2~3 版仍全错**时，立刻排查外围前提（Cookie 绑定、大小写/前缀、TTL 轮换或改用视觉定性），禁堆叠 `v2`~`v19`。
2. **精简沉淀 Fact**：只记录已验证的验证码规则与可复用脚本路径，禁止把整段解码器源码或坐标日志写入 `record_fact`。
