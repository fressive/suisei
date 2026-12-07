---
name: ocr
description: Adaptive multi-scenario OCR and visual text extraction skill (`preprocess_image.py` + `inspect_image` + `ddddocr` + `tesseract`). Automatically analyzes image size, background polarity (light/dark), noise density, and color interference to apply on-demand denoising (`auto`/`none`/`speckle`/`dotmatrix`/`color`/`document`), routing smoothly between vision inspection and high-frequency batch recognition.
---

# 通用 OCR 与按需降噪 Skill (`ocr`)

从图形验证码、强干扰小图、终端/暗色截图、模糊文档或带噪扫描件中提取文字时，**按「零成本前置排查 → 按需降噪选档 → 引擎分流 → 严格收敛」执行**，严禁一上来不看图特征就盲写多版像素逆向脚本死磕。

配套文件（位于本 Skill 目录下）：
- `scripts/preprocess_image.py`：自适应图像诊断、按需降噪（`auto` / `none` / `speckle` / `dotmatrix` / `color` / `document`）、暗底反色、切片（`--tile`）与 `ddddocr` / `tesseract` 一键探针（`--ocr`）。
- `references/batch-engines.md`：高频批量识别脚本模板（`ddddocr`、`tesseract`）及非图片类（SVG/Canvas/DOM 明文）直接解析技巧。
- `references/vision-tips.md`：宽长串切片识别、多色重叠分辨及易混字符收敛策略。

---

## 一、第零步：先排查「无需 OCR / 零成本绕过」

若目标是业务验证码或登录/提交校验（非单纯读图任务），先用 2~3 次请求排查是否根本不必 OCR：
1. **复用 / 未失效**：同一 Session 下已验证或错过的验证码能否重复提交？
2. **参数绕过**：删除验证码字段、传空串、传数组 `code[]=1` 或改 Form/JSON 类型是否跳过校验？
3. **明文与文本载体**：答案是否在 HTML/JS、响应头、未签名 Cookie、JSON 字段或 SVG `<text>` 中？若是 SVG/Canvas 计算题，直接解析矢量/脚本即可 100% 精准。

---

## 二、第一步：一键诊断与按需降噪（`preprocess_image.py`）

不要对所有图片套用同一种暴力二值化。先用 `preprocess_image.py` 自动诊断并输出对齐图像（如 `.bmp` 会自动转 PNG，大截图保持 `1x`，小图自动 `3x`）：

```bash
python3 /opt/suisei-skills/ocr/scripts/preprocess_image.py ./artifacts/target.img --out-dir ./artifacts --ocr --json
```

根据图像特征**按需选择降噪档位**（默认 `--mode auto` 会自动判别浅底/深底、噪点比例与尺寸并择优处理）：

| 图像场景与典型问题 | 推荐 `--mode` / 参数 | 处理原理与注意事项 |
| :--- | :--- | :--- |
| **未知图片先探路** | `--mode auto`（默认） | 自动检测尺寸、浅/深背景极性与孤立噪点比例：清晰大图走轻量 `document` 保真，小噪图走 `speckle`/`dotmatrix` |
| **干净高清截图 / 文档 / 终端暗色图** | `--mode document` | **不做破坏性硬二值化**，保留抗锯齿笔画；自动将深底浅字反白为黑字白底，微调对比度后直接喂给 `tesseract` 或视觉模型 |
| **纯靠颜色区分的粘连字符** | `--mode none` | 零降噪无损转 PNG + 整数倍放大，保留完整 RGB 色彩边界供视觉模型分辨 |
| **浅色波浪线 + 椒盐噪点 + 深色实体字** | `--mode speckle` | 极性自适应 Otsu 色距分离 + 8-邻域孤立噪点过滤（`--min-neighbors`）+ 小连通域剔除（`--min-area`） |
| **离散点阵 / 虚线 / 笔画断裂** | `--mode dotmatrix`（或加 `--close`） | 先去噪，再做尺度安全的 `3x3` 形态学闭运算把点阵/虚线笔画连实（对超小字体会自动倍频防糊洞） |
| **前景与干扰线亮度相近、但颜色不同** | `--mode color --keep-colors 4` | 量化 RGB 聚类分离非背景主色，并自动剔除横跨全图的整条背景网格/干扰线 |
| **宽长串（8 位以上）或密集文本漏字** | 任一模式加 `--tile 2`（或 `3`） | 横向导出带重叠边距的局部切片，逐段高精度识别再拼接 |

---

## 三、第二步：按「频次 × 复杂度」路由识别引擎

| 场景 | 选择路线 | 核心做法 |
| :--- | :--- | :--- |
| **低频识别（1~5 次）** 或 **强干扰 / 长文本 / 语义截图** | **路线 A：视觉识别（`inspect_image` 或 `read`）** | 已挂载 `inspect_image` 时直接传原图（`auto` 自动预处理，点阵/断笔加 `preprocess: "clean"`，高清大截图用 `preprocess: "none"`）；若用 `read` 看图，必须先把 `.bmp`/小图用 `preprocess_image.py` 转为 PNG 再读（严禁对 `.bmp` 直接调 `read`） |
| **高频批量识别（`> 5` 次）** | **路线 B：本地 OCR 脚本** | 先在 1~2 张样本上跑 `preprocess_image.py --ocr --ranges <字符集>` 比对 `ddddocr`（default / beta）与 `tesseract`（`--psm 7/6`），确认命中后再把同套清洗参数写进批量脚本循环；**严禁**对几十张图逐张调 `inspect_image` 或 `read` |
| **无视觉能力且无 `inspect_image`** | **路线 B（脚本探针）** | 禁对图片调 `read`；用 `preprocess_image.py --mode ... --ocr` 与 `references/batch-engines.md` 中的轻量化脚本组合识别 |

需要批量引擎写法时按需 `read`：`references/batch-engines.md`；视觉局部纠偏技巧按需 `read`：`references/vision-tips.md`。

---

## 四、收敛与止损铁律

1. **禁止“脚本 v1~v15”盲目叠代**：同一思路连续调整 **2~3 版参数仍全错**时，立刻核查外围前提（Session/Cookie 绑定、TTL 轮换频率、大小写/固定前缀格式、或是否存在更低成本的绕过），不要把时间耗尽在手写像素猜字符上。
2. **精简沉淀 Fact**：只记录确认有效的预处理参数、OCR 流程、提交格式与已排除前提（勿把大段日志或解码器源码贴进 `record_fact`）。
