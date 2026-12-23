"""Scan models/ and build data/models_manifest.json for the static GitHub Pages web app.

For every .webp / .png figurine in models/, pre-computes:
- Chinese display name (`cn`) resolved from sci_to_cn.json / sticker_aliases.json / taxonomy_cn.csv
- exact tight non-transparent crop rectangle (sx, sy, sw, sh) with ZERO bottom padding
  so the wood-slice pedestal always lands flush on the oak shelf (even for square-padded WebPs!)
- exact wood-slice pedestal contact footprint (base_x0, base_x1, base_center in 0..1 of sw)
  from the bottom 3.5% band (ignoring hovering tail tips!)

Usage:
    python scripts/build_manifest.py
"""

from __future__ import annotations

import csv
import json
from pathlib import Path
from typing import Dict, List, Optional

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
MODELS_DIR = ROOT / "models"
DATA_DIR = ROOT / "data"
MANIFEST_PATH = DATA_DIR / "models_manifest.json"
OFFSETS_PATH = DATA_DIR / "clay_offsets.json"
ALIASES_PATH = DATA_DIR / "sticker_aliases.json"
SCI_TO_CN_PATH = DATA_DIR / "sci_to_cn.json"

# Recent AviList / IOC genus-split Chinese names not yet in older alias tables
EXTRA_SCI_TO_CN: Dict[str, str] = {
    "anas_carolinensis": "美洲绿翅鸭",
    "anthus_japonicus": "西伯利亚鹨",
    "cinnyris_ornatus": "黑胸花蜜鸟",
    "ketupa_blakistoni": "毛腿渔鸮",
    "psilopogon_cyanotis": "蓝耳拟啄木鸟",
    "suthora_brunnea": "褐翅鸦雀",
    "suthora_conspicillata": "白眶鸦雀",
}


def _has_cjk(s: str) -> bool:
    return any("\u4e00" <= ch <= "\u9fff" for ch in s)


def _norm_sci(s: str) -> str:
    return s.strip().lower().replace(" ", "_").replace("-", "_")


def load_sci_to_cn_map() -> Dict[str, str]:
    """Build scientific_name -> Chinese name lookup from local data files."""
    mapping: Dict[str, str] = {}

    # 1. Bundled self-contained sci_to_cn.json (if already generated)
    if SCI_TO_CN_PATH.is_file():
        try:
            raw = json.loads(SCI_TO_CN_PATH.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                for k, v in raw.items():
                    if isinstance(k, str) and isinstance(v, str) and v.strip():
                        mapping[_norm_sci(k)] = v.strip()
        except Exception:
            pass

    # 2. sticker_aliases.json (by_cn -> sci)
    if ALIASES_PATH.is_file():
        try:
            raw = json.loads(ALIASES_PATH.read_text(encoding="utf-8"))
            by_cn = raw.get("by_cn", {}) if isinstance(raw, dict) else {}
            for cn, sci in by_cn.items():
                if isinstance(cn, str) and isinstance(sci, str) and _has_cjk(cn):
                    mapping.setdefault(_norm_sci(sci), cn.strip())
        except Exception:
            pass

    # 3. Sibling bird-gallery-engine taxonomy_cn.csv (overrides with official AviList/Zheng4 Chinese names)
    csv_candidates = [
        DATA_DIR / "taxonomy_cn.csv",
        ROOT.parent / "bird-gallery-engine" / "data" / "taxonomy_cn.csv",
    ]
    for csv_path in csv_candidates:
        if csv_path.is_file():
            try:
                with open(csv_path, encoding="utf-8-sig", newline="") as f:
                    for row in csv.DictReader(f):
                        sci = (row.get("scientific_name") or "").strip()
                        cn = (row.get("common_name_cn") or "").strip()
                        if sci and cn:
                            mapping[_norm_sci(sci)] = cn
            except Exception:
                pass
            break

    # 4. Explicit AviList split overrides
    for k, v in EXTRA_SCI_TO_CN.items():
        mapping.setdefault(k, v)

    return mapping


def analyze_model(fpath: Path, sci_to_cn: Dict[str, str]) -> Optional[Dict[str, object]]:
    """Measure exact non-transparent crop box, pedestal footprint, and Chinese name."""
    try:
        with Image.open(fpath) as raw:
            im = raw.convert("RGBA")
            w, h = im.size
            arr = np.array(im)
            alpha = arr[:, :, 3]
            mask = alpha > 18
            if not np.any(mask):
                return None

            row_has = mask.any(axis=1)
            col_has = mask.any(axis=0)
            y_idx = np.flatnonzero(row_has)
            x_idx = np.flatnonzero(col_has)

            pad = 2
            x0 = max(0, int(x_idx[0]) - pad)
            x1 = min(w - 1, int(x_idx[-1]) + pad)
            y0 = max(0, int(y_idx[0]) - pad)
            # Zero bottom padding so the lowest bark pixel touches the shelf baseline directly
            y1 = int(y_idx[-1])

            cw = x1 - x0 + 1
            ch = y1 - y0 + 1

            crop_mask = mask[y0 : y1 + 1, x0 : x1 + 1]
            band_start = max(0, int(ch * 0.965))
            bcols = np.flatnonzero(crop_mask[band_start:, :].any(axis=0))
            if len(bcols) >= 3:
                bx0 = float(bcols[0]) / max(1, cw)
                bx1 = float(bcols[-1]) / max(1, cw)
            else:
                bx0, bx1 = 0.20, 0.80
            bcenter = (bx0 + bx1) * 0.5

            stem = fpath.stem.strip()
            cn_name = stem if _has_cjk(stem) else sci_to_cn.get(_norm_sci(stem), stem)

            rel_file = fpath.relative_to(ROOT).as_posix()
            return {
                "name": stem,
                "cn": cn_name,
                "file": rel_file,
                "w": w,
                "h": h,
                "crop": [x0, y0, cw, ch],
                "aspect": round(cw / max(1.0, float(ch)), 4),
                "base_x0": round(bx0, 4),
                "base_x1": round(bx1, 4),
                "base_center": round(bcenter, 4),
            }
    except Exception as exc:
        print(f"[SKIP] {fpath.name}: {exc}")
        return None


def main() -> int:
    MODELS_DIR.mkdir(parents=True, exist_ok=True)
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    if not OFFSETS_PATH.is_file():
        OFFSETS_PATH.write_text("{}\n", encoding="utf-8")

    sci_to_cn = load_sci_to_cn_map()

    files = sorted(
        [p for p in MODELS_DIR.iterdir() if p.is_file() and p.suffix.lower() in (".webp", ".png")],
        key=lambda p: p.name.lower(),
    )

    items: List[Dict[str, object]] = []
    cn_matched = 0
    used_sci_map: Dict[str, str] = {}

    for idx, fpath in enumerate(files, 1):
        rec = analyze_model(fpath, sci_to_cn)
        if rec is not None:
            items.append(rec)
            cn_str = str(rec["cn"])
            if _has_cjk(cn_str):
                cn_matched += 1
                if not _has_cjk(str(rec["name"])):
                    used_sci_map[_norm_sci(str(rec["name"]))] = cn_str
        if idx % 100 == 0 or idx == len(files):
            print(f"Scanned {idx}/{len(files)} models...")

    # Save compact self-contained sci_to_cn.json for future standalone runs
    if used_sci_map:
        SCI_TO_CN_PATH.write_text(
            json.dumps(used_sci_map, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )

    payload = {
        "version": 1,
        "count": len(items),
        "models": items,
    }
    MANIFEST_PATH.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"DONE: wrote {len(items)} models ({cn_matched}/{len(items)} with Chinese names) to {MANIFEST_PATH}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
