"""Scan models/ and build data/models_manifest.json for the static GitHub Pages web app.

For every .webp / .png figurine in models/, pre-computes:
- Chinese display name (`cn`), bird order (`order`), family (`family`), and taxonomic sort rank (`taxon_idx`)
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
from typing import Dict, List, Optional, Tuple

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
MODELS_DIR = ROOT / "models"
DATA_DIR = ROOT / "data"
MANIFEST_PATH = DATA_DIR / "models_manifest.json"
OFFSETS_PATH = DATA_DIR / "clay_offsets.json"
ALIASES_PATH = DATA_DIR / "sticker_aliases.json"
SCI_TO_TAXON_PATH = DATA_DIR / "sci_to_taxon.json"

# Canonical ornithological order sequence (Chinese bird taxonomy)
CANONICAL_ORDER_SEQ: List[str] = [
    "鸡形目", "雁形目", "䴙䴘目", "红鹳目", "鹲形目", "鸽形目", "沙鸡目",
    "夜鹰目", "雨燕目", "鹃形目", "鹤形目", "鸨形目", "潜鸟目", "鹱形目",
    "鹳形目", "鹈形目", "鲣鸟目", "鸻形目", "鸮形目", "鹰形目", "咬鹃目",
    "犀鸟目", "佛法僧目", "啄木鸟目", "隼形目", "鹦鹉目", "雀形目",
]

# Recent AviList / IOC genus-split Chinese names & orders not in older CSV rows
EXTRA_TAXON_OVERRIDES: Dict[str, Tuple[str, str, str]] = {
    # sci_norm -> (cn_name, order_cn, family_cn)
    "anas_carolinensis": ("美洲绿翅鸭", "雁形目", "鸭科"),
    "anthus_japonicus": ("西伯利亚鹨", "雀形目", "鹡鸰科"),
    "botaurus_flavicollis": ("黑鳽", "鹈形目", "鹭科"),
    "botaurus_sinensis": ("黄苇鳽", "鹈形目", "鹭科"),
    "cinnyris_ornatus": ("黑胸花蜜鸟", "雀形目", "太阳鸟科"),
    "ketupa_blakistoni": ("毛腿渔鸮", "鸮形目", "鸱鸮科"),
    "padda_oryzivora": ("爪哇禾雀", "雀形目", "梅花雀科"),
    "poliolimnas_cinereus": ("白眉田鸡", "鹤形目", "秧鸡科"),
    "psilopogon_cyanotis": ("蓝耳拟啄木鸟", "啄木鸟目", "拟啄木鸟科"),
    "suthora_brunnea": ("褐翅鸦雀", "雀形目", "鸦雀科"),
    "suthora_conspicillata": ("白眶鸦雀", "雀形目", "鸦雀科"),
    "yuhina_bakeri": ("白项凤鹛", "雀形目", "绣眼鸟科"),
}


def _has_cjk(s: str) -> bool:
    return any("\u4e00" <= ch <= "\u9fff" for ch in s)


def _norm_sci(s: str) -> str:
    return s.strip().lower().replace(" ", "_").replace("-", "_")


def load_taxon_maps() -> Tuple[Dict[str, Tuple[str, str, str, int]], Dict[str, Tuple[str, str, str, int]]]:
    """Return (by_sci, by_cn) mapping to (cn_name, order_cn, family_cn, taxon_idx)."""
    by_sci: Dict[str, Tuple[str, str, str, int]] = {}
    by_cn: Dict[str, Tuple[str, str, str, int]] = {}
    order_rank_map = {o: i for i, o in enumerate(CANONICAL_ORDER_SEQ)}

    # 1. Bundled self-contained sci_to_taxon.json (for standalone runs without sibling repo)
    if SCI_TO_TAXON_PATH.is_file():
        try:
            raw = json.loads(SCI_TO_TAXON_PATH.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                for sci, val in raw.items():
                    if isinstance(val, list) and len(val) >= 4:
                        rec = (str(val[0]), str(val[1]), str(val[2]), int(val[3]))
                        by_sci[_norm_sci(sci)] = rec
                        if rec[0]:
                            by_cn.setdefault(rec[0], rec)
        except Exception:
            pass

    # 2. Sibling bird-gallery-engine taxonomy_cn.csv (full authoritative order/family/sequence)
    csv_candidates = [
        DATA_DIR / "taxonomy_cn.csv",
        ROOT.parent / "bird-gallery-engine" / "data" / "taxonomy_cn.csv",
    ]
    for csv_path in csv_candidates:
        if csv_path.is_file():
            try:
                with open(csv_path, encoding="utf-8-sig", newline="") as f:
                    for idx, row in enumerate(csv.DictReader(f)):
                        sci = (row.get("scientific_name") or "").strip()
                        cn = (row.get("common_name_cn") or "").strip()
                        ord_cn = (row.get("order_cn") or "").strip()
                        fam_cn = (row.get("family_cn") or "").strip()
                        if not sci:
                            continue
                        ord_r = order_rank_map.get(ord_cn, len(CANONICAL_ORDER_SEQ))
                        t_idx = ord_r * 100000 + idx
                        rec = (cn, ord_cn, fam_cn, t_idx)
                        by_sci[_norm_sci(sci)] = rec
                        if cn:
                            by_cn.setdefault(cn, rec)
            except Exception:
                pass
            break

    # 3. sticker_aliases.json (fills any Chinese name aliases not in CSV)
    if ALIASES_PATH.is_file():
        try:
            raw = json.loads(ALIASES_PATH.read_text(encoding="utf-8"))
            by_cn_alias = raw.get("by_cn", {}) if isinstance(raw, dict) else {}
            for cn, sci in by_cn_alias.items():
                if isinstance(cn, str) and isinstance(sci, str) and _has_cjk(cn):
                    ns = _norm_sci(sci)
                    if ns not in by_sci:
                        # Try pulling order/family if cn exists in by_cn
                        ref = by_cn.get(cn.strip())
                        if ref:
                            by_sci[ns] = (cn.strip(), ref[1], ref[2], ref[3])
                        else:
                            by_sci[ns] = (cn.strip(), "", "", 9999999)
        except Exception:
            pass

    # 4. Explicit AviList split overrides
    for sci, (cn, ord_cn, fam_cn) in EXTRA_TAXON_OVERRIDES.items():
        ord_r = order_rank_map.get(ord_cn, len(CANONICAL_ORDER_SEQ))
        existing = by_sci.get(sci)
        if existing is None or not existing[1]:
            rec = (cn, ord_cn, fam_cn, ord_r * 100000 + 99000)
            by_sci[sci] = rec
            by_cn.setdefault(cn, rec)

    return by_sci, by_cn


def analyze_model(
    fpath: Path,
    by_sci: Dict[str, Tuple[str, str, str, int]],
    by_cn: Dict[str, Tuple[str, str, str, int]],
) -> Optional[Dict[str, object]]:
    """Measure exact non-transparent crop box, pedestal footprint, and taxonomy metadata."""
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
            rec = by_cn.get(stem) if _has_cjk(stem) else by_sci.get(_norm_sci(stem))
            if rec is None and _has_cjk(stem):
                cn_name, ord_cn, fam_cn, t_idx = stem, "", "", 9999999
            elif rec is not None:
                cn_name = stem if _has_cjk(stem) else (rec[0] or stem)
                ord_cn, fam_cn, t_idx = rec[1], rec[2], rec[3]
            else:
                cn_name, ord_cn, fam_cn, t_idx = stem, "", "", 9999999

            rel_file = fpath.relative_to(ROOT).as_posix()
            return {
                "name": stem,
                "cn": cn_name,
                "order": ord_cn or "未分类",
                "family": fam_cn,
                "taxon_idx": t_idx,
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

    by_sci, by_cn = load_taxon_maps()

    files = sorted(
        [p for p in MODELS_DIR.iterdir() if p.is_file() and p.suffix.lower() in (".webp", ".png")],
        key=lambda p: p.name.lower(),
    )

    items: List[Dict[str, object]] = []
    cn_matched = 0
    order_matched = 0
    used_taxon_map: Dict[str, List[object]] = {}
    present_orders: set[str] = set()

    for idx, fpath in enumerate(files, 1):
        rec = analyze_model(fpath, by_sci, by_cn)
        if rec is not None:
            items.append(rec)
            cn_str = str(rec["cn"])
            ord_str = str(rec["order"])
            if _has_cjk(cn_str):
                cn_matched += 1
            if ord_str and ord_str != "未分类":
                order_matched += 1
                present_orders.add(ord_str)
            if not _has_cjk(str(rec["name"])):
                used_taxon_map[_norm_sci(str(rec["name"]))] = [
                    cn_str,
                    ord_str if ord_str != "未分类" else "",
                    str(rec["family"]),
                    int(rec["taxon_idx"]),
                ]
        if idx % 200 == 0 or idx == len(files):
            print(f"Scanned {idx}/{len(files)} models...")

    if used_taxon_map:
        SCI_TO_TAXON_PATH.write_text(
            json.dumps(used_taxon_map, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )

    # Order list in canonical ornithological order
    order_rank_map = {o: i for i, o in enumerate(CANONICAL_ORDER_SEQ)}
    ordered_list = sorted(present_orders, key=lambda o: (order_rank_map.get(o, 999), o))

    payload = {
        "version": 2,
        "count": len(items),
        "orders": ordered_list,
        "models": items,
    }
    MANIFEST_PATH.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(
        f"DONE: wrote {len(items)} models (CN: {cn_matched}/{len(items)}, Order: {order_matched}/{len(items)}, "
        f"{len(ordered_list)} orders) to {MANIFEST_PATH}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
