"""
Persistent local personal presets & glossary store (F:\\vlogcut-studio\\user_presets.json).
Stores:
  - personal_glossary: custom terms (fed into Whisper initial_prompt) & wrong->right auto-correction pairs
  - subtitle_presets: reusable personal subtitle styles (16:9 / 9:16 / Travel / Daily)
  - color_presets: reusable LUT + grading + beauty combinations
"""
import json
import threading
import uuid
from pathlib import Path
from typing import Any, Dict, List

from config import BASE_DIR

PRESETS_PATH = BASE_DIR / "user_presets.json"
_lock = threading.RLock()

_DEFAULT_DATA: Dict[str, Any] = {
    "glossary_terms": ["Action 5 Pro", "D-Log M", "Vlog", "Rec.709"],
    "glossary_replacements": [
        {"wrong": "大江", "right": "大疆"},
        {"wrong": "敌老格", "right": "D-Log"},
    ],
    "subtitle_presets": [],
    "color_presets": [],
    "overlay_presets": [],
}


def load_user_presets() -> Dict[str, Any]:
    with _lock:
        if not PRESETS_PATH.exists():
            save_user_presets(dict(_DEFAULT_DATA))
            return json.loads(json.dumps(_DEFAULT_DATA))
        try:
            data = json.loads(PRESETS_PATH.read_text(encoding="utf-8"))
        except Exception:
            data = json.loads(json.dumps(_DEFAULT_DATA))
        for k, v in _DEFAULT_DATA.items():
            if k not in data:
                data[k] = json.loads(json.dumps(v))
        return data


def save_user_presets(data: Dict[str, Any]) -> Dict[str, Any]:
    with _lock:
        tmp = PRESETS_PATH.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(PRESETS_PATH)
        return data


def update_glossary(terms: List[str], replacements: List[Dict[str, str]]) -> Dict[str, Any]:
    with _lock:
        data = load_user_presets()
        clean_terms = []
        seen = set()
        for t in terms:
            s = (t or "").strip()
            if s and s not in seen:
                seen.add(s)
                clean_terms.append(s)
        clean_reps = []
        for r in replacements:
            w = (r.get("wrong") or "").strip()
            rg = (r.get("right") or "").strip()
            if w and rg and w != rg:
                clean_reps.append({"wrong": w, "right": rg})
        data["glossary_terms"] = clean_terms
        data["glossary_replacements"] = clean_reps
        return save_user_presets(data)


def add_subtitle_preset(name: str, style: Dict[str, Any]) -> Dict[str, Any]:
    with _lock:
        data = load_user_presets()
        item = {"id": f"subp_{uuid.uuid4().hex[:6]}", "name": name.strip() or "个人字幕样式", "style": style}
        data["subtitle_presets"].append(item)
        return save_user_presets(data)


def add_color_preset(name: str, color: Dict[str, Any]) -> Dict[str, Any]:
    with _lock:
        data = load_user_presets()
        item = {"id": f"colp_{uuid.uuid4().hex[:6]}", "name": name.strip() or "个人调色风格", "color": color}
        data["color_presets"].append(item)
        return save_user_presets(data)


def add_overlay_preset(name: str, overlay: Dict[str, Any]) -> Dict[str, Any]:
    with _lock:
        data = load_user_presets()
        item = {"id": f"ovp_{uuid.uuid4().hex[:6]}", "name": name.strip() or "个人包装样式", "overlay": overlay}
        data["overlay_presets"].append(item)
        return save_user_presets(data)


def delete_preset(kind: str, preset_id: str) -> Dict[str, Any]:
    with _lock:
        data = load_user_presets()
        key = {
            "subtitle": "subtitle_presets",
            "color": "color_presets",
            "overlay": "overlay_presets",
        }.get(kind, "color_presets")
        data[key] = [x for x in data.get(key, []) if x.get("id") != preset_id]
        return save_user_presets(data)


def build_whisper_glossary_prompt() -> str:
    data = load_user_presets()
    terms = data.get("glossary_terms") or []
    base = "以下是日常Vlog口播记录，请使用规范简体中文标点。"
    if terms:
        joined = "、".join(terms[:30])
        return f"{base}常用专有名词：{joined}。"
    return base
