# 高频自动识别脚本模板（`ddddocr` + 点阵退避参考）

## 1. `ddddocr` 批量自动识别模板

在批量循环外**只初始化一次** `DdddOcr`；若含噪声/边框先用 Pillow 阈值/中值滤波预处理：

```python
# write 落盘后 bash 运行
import io, ddddocr
from PIL import Image

ocr = ddddocr.DdddOcr(show_ad=False)  # 效果不佳可试 beta=True
# ocr.set_ranges("0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ")

def solve_captcha(raw_bytes: bytes) -> str:
    img = Image.open(io.BytesIO(raw_bytes)).convert("RGB")
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return ocr.classification(buf.getvalue()).strip()
```

## 2. `ddddocr` 试探 2~3 张即失效时的定性换路

- **SVG / 纯文本算术 / HTML Canvas**：直接正则/XML 解析或读绘制参数，100% 精准。
- **干净/轻微粘连印刷体**：Pillow 缩放 + 灰度二值化 + `tesseract out.png stdout --psm 7`（可加 `-c tessedit_char_whitelist=...`）。
- **离散点阵 / 粗波浪线遮挡**：先运行 `scripts/solve_captcha.py --list`（如 `dot_matrix_wave`）；若不匹配内置模板且需离线脚本批量识别，统计字形主色与固定 `x` 槽位（垂直投影），按通道/长度剔除波浪线后做网格采样与字模匹配。
