# 批量 OCR 引擎与组合预处理模板

## 1. 一键对比各引擎候选

先在单张样本上同时用不同清洗档位测试 `ddddocr` 与 `tesseract`（`--ranges` 可限制字母表减少误判）：

```bash
python3 /opt/suisei-skills/ocr/scripts/preprocess_image.py ./artifacts/sample.png \
  --out-dir ./artifacts --mode auto --ocr --ranges "0123456789abcdefABCDEF" --json
```

若 `auto` 对干扰线过滤不足，按需切换 `--mode speckle --close` 或 `--mode color --min-neighbors 1` 再跑 `--ocr` 比较准确率。

### 1.1 模式选择对照表

| 图像场景与典型问题 | 推荐 `--mode` / 参数 | 处理原理与注意事项 |
| :--- | :--- | :--- |
| **未知图片先探路** | `--mode auto`（默认） | 自动检测尺寸、浅/深背景极性与孤立噪点比例：清晰大图走轻量 `document` 保真，小噪图走 `speckle`/`dotmatrix` |
| **干净高清截图 / 文档 / 终端暗色图** | `--mode document` | **不做破坏性硬二值化**，保留抗锯齿笔画；自动将深底浅字反白为黑字白底，微调对比度后直接喂给 `tesseract` 或视觉模型 |
| **纯靠颜色区分的粘连字符** | `--mode none` | 零降噪无损转 PNG + 整数倍放大，保留完整 RGB 色彩边界供视觉模型分辨 |
| **浅色波浪线 + 椒盐噪点 + 深色实体字** | `--mode speckle` | 极性自适应 Otsu 色距分离 + 8-邻域孤立噪点过滤（`--min-neighbors`）+ 小连通域剔除（`--min-area`） |
| **离散点阵 / 虚线 / 笔画断裂** | `--mode dotmatrix`（或加 `--close`） | 先去噪，再做尺度安全的 `3x3` 形态学闭运算把点阵/虚线笔画连实（对超小字体会自动倍频防糊洞） |
| **前景与干扰线亮度相近、但颜色不同** | `--mode color --keep-colors 4` | 量化 RGB 聚类分离非背景主色，并自动剔除横跨全图的整条背景网格/干扰线 |
| **宽长串（8 位以上）或密集文本漏字** | 任一模式加 `--tile 2`（或 `3`） | 横向导出带重叠边距的局部切片，逐段高精度识别再拼接 |
| **非图片载体（SVG / Canvas / DOM）** | 不走 OCR | 直接解析矢量元素/脚本/接口响应，100% 精准 |

---

## 2. `ddddocr` 批量循环模板（高频验证码）

在批量循环外**只初始化一次** `DdddOcr`；将 `preprocess_image.py` 中验证有效的 Pillow 清洗函数内联或直接复用即可：

```python
import io
import ddddocr
from PIL import Image

ocr = ddddocr.DdddOcr(show_ad=False)  # 若准确率低可试 beta=True
# ocr.set_ranges("0123456789abcdefghijklmnopqrstuvwxyz")

def recognize_bytes(img_bytes: bytes) -> str:
    img = Image.open(io.BytesIO(img_bytes)).convert("RGB")
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return ocr.classification(buf.getvalue()).strip()
```

---

## 3. `tesseract` 适用场景（清晰截图、终端文本、印刷体）

`tesseract` 适合行文字、数字串或文档截图（对高密度扭曲验证码通常不如 `ddddocr`）：

- **单行验证码 / 短文本**：`tesseract clean.png stdout --psm 7`
- **多行代码块 / 表格 / 终端截图**：先跑 `preprocess_image.py --mode document --invert auto`（深底自动反白），再跑 `tesseract clean.png stdout --psm 6`
- **已知固定字符集（如纯数字/Hex）**：追加 `-c tessedit_char_whitelist=0123456789abcdef`

---

## 4. 非位图文本载体（直接解析，不做像素 OCR）

- **SVG 图形**：`<text>` 明文可直接正则提取；若为 `<path>` 混淆，先检查常见简单字形或统计路径特征。
- **HTML Canvas / JS 绘制**：直接读取绘制函数入参，很多场景在客户端源码/接口返回值中即可还原明文。
- **PDF 截图 / 二维码**：优先检查原 PDF 文本流（`pdftotext`）或条码工具（`zbarimg --quiet --raw`），避免走有损截图识别。
