"""Extensible registry of CAPTCHA solver templates."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional
from PIL import Image


@dataclass
class SlotCandidate:
    char: str
    score: float


@dataclass
class SlotDetail:
    index: int
    char: str
    score: float
    margin: float
    x: int
    y: int
    top_candidates: List[SlotCandidate] = field(default_factory=list)


@dataclass
class TemplateResult:
    template: str
    text: str
    raw_text: str
    confidence: float
    elapsed_ms: float
    slots: List[SlotDetail] = field(default_factory=list)
    meta: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "template": self.template,
            "text": self.text,
            "raw_text": self.raw_text,
            "confidence": round(self.confidence, 4),
            "elapsed_ms": round(self.elapsed_ms, 2),
            "uncertain_slots": [
                {
                    "index": s.index,
                    "char": s.char,
                    "margin": round(s.margin, 4),
                    "candidates": [
                        {"char": c.char, "score": round(c.score, 4)}
                        for c in s.top_candidates
                    ],
                }
                for s in sorted(self.slots, key=lambda item: item.margin)[:2]
            ],
            "meta": self.meta,
        }


@dataclass(frozen=True)
class CaptchaTemplate:
    name: str
    description: str
    detect: Callable[[Image.Image], float]
    solve: Callable[..., TemplateResult]


from .dot_matrix_wave import DOT_MATRIX_WAVE_TEMPLATE  # noqa: E402

TEMPLATES: Dict[str, CaptchaTemplate] = {
    DOT_MATRIX_WAVE_TEMPLATE.name: DOT_MATRIX_WAVE_TEMPLATE,
}


def list_templates() -> List[CaptchaTemplate]:
    return list(TEMPLATES.values())


def select_template(img: Image.Image, template_name: str = "auto") -> CaptchaTemplate:
    if template_name != "auto":
        if template_name not in TEMPLATES:
            available = ", ".join(sorted(TEMPLATES.keys()))
            raise ValueError(f"Unknown template '{template_name}'. Available: {available}")
        return TEMPLATES[template_name]

    best_tpl: Optional[CaptchaTemplate] = None
    best_score = -1.0
    for tpl in TEMPLATES.values():
        score = tpl.detect(img)
        if score > best_score:
            best_score = score
            best_tpl = tpl
    if best_tpl is None:
        raise RuntimeError("No CAPTCHA templates registered")
    return best_tpl
