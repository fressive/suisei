# 视觉识别（`inspect_image` / `read`）配合按需降噪技巧

## 1. 为 `inspect_image` 选择合适的 `preprocess` 模式

- **干扰明显的小图、`.bmp`、噪点图**：保持默认 `preprocess: "auto"`；若存在明显断笔、虚线或点阵间隔，显式传 `preprocess: "clean"`（会自动附加 `--close` 连实笔画）。
- **高清网页/仪表盘/长段文字截图（即使小于 150KB）**：若觉得细节被平滑或想保持原汁原味字体，显式传 `preprocess: "none"`。
- **提示词保持客观**：在 `prompt` 中仅写客观转录要求（例如 `"Transcribe the monospace characters left to right"`），避免无谓的敏感词导致上游视觉接口拒答。

---

## 2. 宽图 / 长串（8 位以上）或同色干扰收敛法

1. **切片分段识别**：全图偶发漏读/错读 1~2 位时，用 `--tile 2` 或 `--tile 3` 导出带重叠区的局部切片，再对各切片分别调用 `inspect_image` 核对重叠区：
   ```bash
   python3 /opt/suisei-skills/ocr/scripts/preprocess_image.py ./artifacts/wide.png --out-dir ./artifacts --mode dotmatrix --tile 2
   ```
2. **原图 + 清洗图对照**：用支持多模态的 `read` 核对时，同时查看 `_raw_3x.png`（保留不同字符的颜色差异）和 `_clean_3x.png`（已剥离浅色波浪与噪点）。
3. **同亮度彩色干扰**：遇到“灰度差不多但颜色不同”的干扰线，改用 `--mode color --keep-colors 4` 重新清洗后识别。
4. **易混位复核**：对 `0/O/D/Q`、`1/l/I/7`、`2/Z`、`5/S`、`6/G`、`8/B`、`c/e` 等高风险位，结合页面规定的前缀、长度与字符集（如 hex 排除 `g-z`）快速排除不可能候选；切忌退回手写多个版本像素猜字脚本死循环。
