# 批量 OCR 引擎与组合预处理模板

## 1. 一键对比各引擎候选

先在单张样本上同时用不同清洗档位测试 `ddddocr` 与 `tesseract`（`--ranges` 可限制字母表减少误判）：

```bash
python3 /opt/suisei-skills/ocr/scripts/preprocess_image.py ./artifacts/sample.png \
  --out-dir ./artifacts --mode auto --ocr --ranges "0123456789abcdefABCDEF" --json
```

若 `auto` 对干扰线过滤不足，按需切换 `--mode speckle --close` 或 `--mode color --min-neighbors 1` 再跑 `--ocr` 比较准确率。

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
