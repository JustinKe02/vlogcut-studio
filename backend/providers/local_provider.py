"""
100% Local Offline Vision Analyzer (`local_provider.py`):
- Reuses `services.vision_ai._load_cn_clip` (OFA-Sys/chinese-clip-vit-base-patch16 on CUDA/CPU).
- Optionally estimates person area ratio & centroid using local cached RVM matting weights
  (via `services.matting._get_matting_engine` or non-evicting local ONNX CPU session when cached).
- Strictly offline: NEVER triggers HuggingFace or GitHub downloads even if HF_HUB_OFFLINE is unset.
  If local Chinese-CLIP weights are unavailable, falls back cleanly to lightweight heuristic
  color/edge/aspect descriptors and honestly reports `model_version="heuristic_fallback_v1"`.
- Caches all zero-shot Chinese prompt text embeddings ONCE in memory.
- Uses temperature-scaled softmax + top1-vs-top2 margin calibration (never presents raw cosine as probability).
"""
from __future__ import annotations

import os
import threading
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from PIL import Image

# ---------------- Chinese Zero-Shot Prompt Taxonomies ---------------- #
# Multi-template prompt ensembling per label improves zero-shot Chinese-CLIP accuracy significantly.
SCENE_TYPE_PROMPTS: Dict[str, List[str]] = {
    "室内": [
        "一张室内场景的画面",
        "建筑物内部的室内房间空间",
        "室内灯光下的房间环境",
    ],
    "室外": [
        "一张户外室外的自然光场景",
        "露天室外的开阔户外环境",
        "室外白天或傍晚的户外画面",
    ],
    "街道": [
        "城市街道马路与街景画面",
        "商业步行街商店与行人的街头场景",
        "城市道路人行道与沿街建筑",
    ],
    "路口": [
        "城市道路十字路口，斑马线和红绿灯",
        "马路交叉口的车辆与人行横道",
        "街道路口，行人和车辆在等红灯",
    ],
    "道路": [
        "道路旁的自行车道和非机动车道",
        "两侧有树木或护栏的城市道路",
        "路面、车道线与前方的道路",
    ],
    "住宅区": [
        "居民小区楼下停着车的小路",
        "住宅区内的道路，两侧是居民楼",
        "小区楼房之间的街巷",
    ],
    "楼道": [
        "居民楼里的楼梯间，台阶与扶手",
        "室内楼道和房门",
        "建筑物内走廊与楼梯",
    ],
    "地铁站": ["地铁站内的站台和屏蔽门", "地铁车站入口和进站闸机", "轨道交通车站的站台"],
    "隧道": ["穿过隧道的道路", "地下通道内通向出口的道路", "桥下涵洞或隧道中的车道"],
    "办公室": ["办公室里的工位", "办公桌、显示器和座椅", "写字楼中的办公环境"],
    "商店": ["商店的货架和商品", "超市货架与购物通道", "便利店的货架和收银台"],
    "快递站": ["快递驿站货架上的包裹", "堆满快递纸箱的取件处", "存放快递包裹的货架和柜台"],
    "餐厅": [
        "餐厅饭店或咖啡馆内部用餐场景",
        "餐馆桌椅菜单与美食餐饮环境",
        "咖啡厅或室内餐桌聚餐画面",
    ],
    "自然风景": [
        "户外的自然风景风光画面",
        "蓝天白云湖泊草原田野的自然景色",
        "壮阔优美的户外自然风光",
    ],
    "海边": [
        "海边沙滩大海和海浪风景",
        "蔚蓝海水海岸线海滨度假画面",
        "大海海滩与海边天空风景",
    ],
    "山林": [
        "山脉森林树木户外自然风光",
        "青山绿树树林小路与登山徒步场景",
        "茂密森林山谷自然景色",
    ],
    "交通工具": [
        "汽车驾驶室内部和车窗",
        "乘坐公交车或列车的车厢内部",
        "乘坐公共交通时看到的车厢与座位",
    ],
    "居家": [
        "温馨家里的客厅卧室书桌居家生活场景",
        "家中厨房沙发日常家居室内环境",
        "在家里拍摄的日常居家生活画面",
    ],
}

# Day/night describes illumination, independent of the setting.
LIGHT_PROMPTS = {
    "夜景": ["夜间的户外街景", "夜色下亮着路灯的城市道路", "夜晚建筑灯光与夜空"],
    "白天": ["白天的户外街景", "白昼自然光下的城市道路", "白天的建筑与天空"],
    "室内": ["室内场景", "室内灯光照明", "昏暗的房间内部"],
}

SUBJECT_PROMPTS: Dict[str, List[str]] = {
    "人物": [
        "人像照片，人物的脸和上半身",
        "站立、行走或坐着的人，能看到人的身影",
        "清晰可见的人物正面或背影",
    ],
    "宠物": [
        "可爱的猫咪小狗等宠物动物",
        "毛茸茸的宠物猫或宠物狗特写与互动",
        "家庭饲养的小动物和宠物",
    ],
    "食物": [
        "美味的食物菜肴甜品水果或饮品",
        "餐桌上的美食料理咖啡奶茶和点心",
        "近距离展示的美食菜品食物",
    ],
    "车辆": [
        "汽车、轿车或公交车",
        "马路上行驶或停放的汽车",
        "汽车车身车头或车尾",
    ],
    "自行车": ["自行车或共享单车", "自行车的车把和车筐", "自行车车头与把手"],
    "手机": ["一只手拿着智能手机", "手机屏幕上显示着应用界面", "近处的手机和屏幕",
           "手机屏幕亮着，屏幕上有文字和图标", "手持手机，能看到手机屏幕", "拿起手机查看信息"],
    "快递包裹": ["快递纸箱和包装袋", "贴有快递单的包裹", "拿在手上的快递包裹"],
    "楼梯": ["楼梯台阶和扶手", "室内的楼梯", "楼梯间的台阶"],
    "斑马线": ["路面上的斑马线", "人行横道的白色条纹", "马路上的斑马线"],
    "手部": ["伸向前方的双手", "画面里的手和手指", "正在拿东西的手部特写"],
    "建筑": [
        "高楼大厦桥梁古建筑或地标建筑外观",
        "城市现代建筑房屋街道楼宇",
        "宏伟的建筑结构外立面与天际线",
    ],
    "自然景物": [
        "天空云朵树木花草水流山石等自然景物",
        "大自然植被湖面海浪阳光与自然景观",
        "以自然元素为主的户外景物",
    ],
    "电子设备": [
        "电脑手机相机屏幕平板或数码电子设备",
        "桌面上的笔记本电脑键盘显示器数码产品",
        "正在使用的智能手机或摄影摄像器材",
    ],
}

ACTION_PROMPTS: Dict[str, List[str]] = {
    "骑行": [
        "第一人称视角骑自行车，手握车把，前方是道路",
        "骑着单车在路上行驶，能看到车头和车筐",
        "骑车人的视角，双手握着车把骑行",
    ],
    "查看手机": ["手里拿着手机看屏幕", "用手指操作手机屏幕", "手持手机查看信息"],
    "行走": [
        "人物正在走路行走漫步或户外徒步",
        "沿街散步迈步向前行走的画面",
        "行人在道路或小径上走路移动",
    ],
    "交谈": [
        "人物正在说话口播聊天或对话交谈",
        "面对镜头讲解口播或两人微笑交谈",
        "清晰表达交流说话的人像画面",
    ],
    "吃饭": [
        "人物正在吃饭品尝美食或喝饮料咖啡",
        "使用餐具进食享用饭菜甜品的画面",
        "聚餐吃饭喝东西的生活画面",
    ],
    "拍摄": [
        "手持相机手机正在拍照或录制视频",
        "举起摄影器材自拍杆取景拍摄的动作",
        "摄影师或博主正在拍摄记录画面",
    ],
    "移动": [
        "快速移动行进骑行乘车或视角推进运动",
        "动态穿梭前进中的运动画面",
        "镜头或主体持续行进移动的过程",
    ],
    "互动": [
        "人物之间或人与宠物的亲密互动玩耍",
        "一起挥手合影拥抱递东西嬉笑互动",
        "生动有趣的情感交流与互动瞬间",
    ],
    "静止观赏": [
        "安静静止地欣赏风景或平稳定格展示静物",
        "静态画面安静观赏环境美食或建筑",
        "轻松停驻欣赏景色的平稳镜头",
    ],
}

# Contrastive prompts are not labels. They let an image of an empty room
# or parked bicycle outscore a tempting person or cycling interpretation.
_BACKGROUND = ["空荡荡的房间角落和杂物", "空楼道与天花板", "室内杂物，墙壁和地板"]
_PARKED = ["共享单车停放在路边", "停放的自行车，两轮车", "停在路边的单车和电动车"]

SHOT_SCALE_PROMPTS: Dict[str, List[str]] = {
    "wide": [
        "远景全景广角镜头，画面开阔展示大环境和完整空间",
        "大远景镜头，主体较小而背景景色宽广",
        "宏大环境全景远景视角",
    ],
    "medium": [
        "中景半身镜头，展示人物上半身与周围环境",
        "标准中景构图，主体大小适中与背景均衡",
        "半身或桌面的中景日常镜头",
    ],
    "close_up": [
        "近景镜头，主体人物面部肩部或物体占据主要画面",
        "近距离拍摄人物表情或桌面食物主体的近景",
        "近景特写感较强的清晰主体镜头",
    ],
    "extreme_close_up": [
        "极近距离微距特写镜头，聚焦局部纹理食物细节或眼睛",
        "局部细节充满整个画面的超近特写镜头",
        "微距细节特写画面",
    ],
}

SHOT_SCALE_ZH: Dict[str, str] = {
    "wide": "远景",
    "medium": "中景",
    "close_up": "近景",
    "extreme_close_up": "特写",
    "unknown": "未知景别",
}

_PROMPT_CACHE_LOCK = threading.RLock()
_PROMPT_EMBEDDING_CACHE: Dict[str, Dict[str, Tuple[List[str], np.ndarray]]] = {}


def _clamp(val: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, float(val)))


def _calibrate_category_scores(
    sims: np.ndarray,
    temperature: float = 0.018,
    margin_scale: float = 0.035,
) -> Tuple[np.ndarray, np.ndarray, float]:
    """
    Calibrate raw CLIP cosine similarities into honest confidence values in [0.15, 0.95].
    Formula:
        softmax_probs = softmax(sims / temperature)
        margin_factor = clamp(0, 1, (top1 - top2) / margin_scale)
        calibrated_conf = clamp(0.15, 0.95, softmax_prob * (0.6 + 0.4 * margin_factor))
    Returns (softmax_probs, calibrated_confs, margin_factor).
    """
    arr = np.asarray(sims, dtype=np.float64)
    if arr.size == 0:
        return np.array([], dtype=np.float64), np.array([], dtype=np.float64), 0.0
    logits = (arr - float(np.max(arr))) / max(1e-4, float(temperature))
    exp_l = np.exp(np.clip(logits, -40.0, 0.0))
    probs = exp_l / max(1e-12, float(np.sum(exp_l)))

    if arr.size >= 2:
        sorted_s = np.sort(arr)[::-1]
        top_margin = float(sorted_s[0] - sorted_s[1])
    else:
        top_margin = margin_scale * 0.5
    margin_factor = _clamp(top_margin / max(1e-4, margin_scale), 0.0, 1.0)

    # For each class i, scale softmax_prob with top1-vs-top2 margin factor (or local margin for runner-ups)
    calibrated = np.empty_like(probs)
    top_idx = int(np.argmax(arr))
    median_sim = float(np.median(arr))
    for i in range(arr.size):
        if i == top_idx:
            mf = margin_factor
        else:
            rel_margin = max(0.0, float(arr[i]) - median_sim)
            mf = _clamp(rel_margin / max(1e-4, margin_scale), 0.0, 1.0)
        calibrated[i] = _clamp(float(probs[i]) * (0.6 + 0.4 * mf), 0.15, 0.95)
    return probs, calibrated, margin_factor


def _estimate_composition(rgb: np.ndarray, person_info: Optional[Dict[str, Any]] = None) -> str:
    """Estimate concise composition hint from person centroid or visual gradient saliency."""
    h, w, _ = rgb.shape
    cx, cy = 0.5, 0.5
    used_person = False
    if person_info and float(person_info.get("area_ratio", 0.0)) >= 0.04:
        cx = float(person_info.get("center_x", 0.5))
        cy = float(person_info.get("center_y", 0.5))
        used_person = True
    else:
        gray = 0.2126 * rgb[:, :, 0] + 0.7152 * rgb[:, :, 1] + 0.0722 * rgb[:, :, 2]
        gx = np.abs(np.diff(gray, axis=1, prepend=gray[:, :1]))
        gy = np.abs(np.diff(gray, axis=0, prepend=gray[:1, :]))
        mag = gx + gy + 1e-5
        xs = np.linspace(0.0, 1.0, w, dtype=np.float32)[None, :]
        ys = np.linspace(0.0, 1.0, h, dtype=np.float32)[:, None]
        total = float(np.sum(mag))
        cx = float(np.sum(mag * xs) / total)
        cy = float(np.sum(mag * ys) / total)

    if h > w * 1.15:
        return "竖屏主体构图" if used_person else "竖屏纵深构图"
    if abs(cx - 0.5) <= 0.11 and abs(cy - 0.5) <= 0.14:
        return "居中构图"
    if (0.24 <= cx <= 0.42 or 0.58 <= cx <= 0.76) and (0.24 <= cy <= 0.76):
        return "三分法构图"
    if cy > 0.62:
        return "低重心开阔构图"
    return "平衡自然构图"


class LocalChineseClipVisionProvider:
    """
    100% local offline vision analyzer backed by OFA-Sys/chinese-clip-vit-base-patch16
    (with strict offline guard and honest heuristic fallback if model weights are missing).
    """

    def __init__(self, use_matting: bool = True, batch_size: int = 16) -> None:
        self._use_matting = use_matting
        self._batch_size = max(1, int(batch_size))
        self._lock = threading.RLock()
        self._clip_checked = False
        self._clip_available = False
        self._clip_error: Optional[str] = None
        self._ort_rvm_session: Any = None
        self._rvm_checked = False
        self.model_version: str = "local_cn_clip_v1"

    @property
    def clip_available(self) -> bool:
        self._ensure_clip_loaded()
        return self._clip_available

    def _ensure_clip_loaded(self) -> Optional[Tuple[Any, Any, str]]:
        """
        Attempt to load local cached Chinese-CLIP strictly offline.
        Temporarily sets HF_HUB_OFFLINE=1 so `services.vision_ai._load_cn_clip` NEVER downloads.
        """
        with self._lock:
            if self._clip_checked and not self._clip_available:
                return None

            prev_offline = os.environ.get("HF_HUB_OFFLINE")
            os.environ["HF_HUB_OFFLINE"] = "1"
            try:
                from services.vision_ai import _load_cn_clip

                proc, mdl, device = _load_cn_clip()
                self._clip_checked = True
                self._clip_available = True
                self._clip_error = None
                self.model_version = "local_cn_clip_v1"
                return proc, mdl, device
            except Exception as exc:
                self._clip_checked = True
                self._clip_available = False
                self._clip_error = str(exc)
                self.model_version = "heuristic_fallback_v1"
                return None
            finally:
                if prev_offline is None:
                    os.environ.pop("HF_HUB_OFFLINE", None)
                else:
                    os.environ["HF_HUB_OFFLINE"] = prev_offline

    def encode_images(self, pil_images: List[Image.Image]) -> Optional[np.ndarray]:
        """Encode PIL images into L2-normalized float32 embeddings of shape (N, D), or None if unavailable."""
        if not pil_images:
            return None
        loaded = self._ensure_clip_loaded()
        if loaded is None:
            return None
        proc, mdl, device = loaded

        import torch

        rgb_images = [img.convert("RGB") if img.mode != "RGB" else img for img in pil_images]
        chunks: List[np.ndarray] = []
        with torch.no_grad():
            for i in range(0, len(rgb_images), self._batch_size):
                batch = rgb_images[i : i + self._batch_size]
                inputs = proc(images=batch, return_tensors="pt")
                inputs = {k: v.to(device) for k, v in inputs.items()}
                feats = mdl.get_image_features(**inputs)
                if not isinstance(feats, torch.Tensor):
                    feats = getattr(feats, "pooler_output", feats[0])
                feats = feats / feats.norm(dim=-1, keepdim=True).clamp(min=1e-6)
                chunks.append(feats.float().cpu().numpy())
        if not chunks:
            return None
        return np.concatenate(chunks, axis=0).astype(np.float32)

    def encode_texts(self, texts: List[str]) -> Optional[np.ndarray]:
        """Encode a batch of Chinese/English strings into L2-normalized float32 embeddings (N, D)."""
        clean = [str(t or "").strip() for t in texts]
        if not clean or all(not t for t in clean):
            return None
        loaded = self._ensure_clip_loaded()
        if loaded is None:
            return None
        proc, mdl, device = loaded

        import torch

        chunks: List[np.ndarray] = []
        with torch.no_grad():
            for i in range(0, len(clean), 32):
                batch = clean[i : i + 32]
                inputs = proc(
                    text=batch,
                    return_tensors="pt",
                    padding=True,
                    truncation=True,
                    max_length=52,
                )
                inputs = {k: v.to(device) for k, v in inputs.items()}
                # Match vision_ai.py's verified text projection pathway for ChineseCLIPModel
                text_out = mdl.text_model(
                    input_ids=inputs["input_ids"],
                    attention_mask=inputs.get("attention_mask"),
                    token_type_ids=inputs.get("token_type_ids"),
                    return_dict=True,
                )
                cls_hidden = (
                    text_out.pooler_output
                    if getattr(text_out, "pooler_output", None) is not None
                    else text_out.last_hidden_state[:, 0, :]
                )
                t_feat = mdl.text_projection(cls_hidden)
                t_feat = t_feat / t_feat.norm(dim=-1, keepdim=True).clamp(min=1e-6)
                chunks.append(t_feat.float().cpu().numpy())
        if not chunks:
            return None
        return np.concatenate(chunks, axis=0).astype(np.float32)

    def encode_text(self, text: str) -> Optional[np.ndarray]:
        """Encode a single query string into a 1D L2-normalized float32 embedding (D,), or None."""
        q = (text or "").strip()
        if not q:
            return None
        mat = self.encode_texts([q])
        if mat is None or mat.shape[0] == 0:
            return None
        return mat[0]

    def _get_prompt_bank(self) -> Optional[Dict[str, Tuple[List[str], np.ndarray]]]:
        """Encode all zero-shot prompt taxonomies ONCE and cache in memory."""
        loaded = self._ensure_clip_loaded()
        if loaded is None:
            return None
        _, _, device = loaded
        cache_key = f"cn_clip_v1::{device}"

        with _PROMPT_CACHE_LOCK:
            if cache_key in _PROMPT_EMBEDDING_CACHE:
                return _PROMPT_EMBEDDING_CACHE[cache_key]

            bank: Dict[str, Tuple[List[str], np.ndarray]] = {}
            taxonomies = {
                "scene_type": SCENE_TYPE_PROMPTS,
                "subjects": SUBJECT_PROMPTS,
                "foreground": {"人物": SUBJECT_PROMPTS["人物"], "_background": _BACKGROUND},
                "actions": {**ACTION_PROMPTS, "_parked": _PARKED},
                "shot_scale": SHOT_SCALE_PROMPTS,
                "lighting": LIGHT_PROMPTS,
            }
            for cat, label_map in taxonomies.items():
                labels = list(label_map.keys())
                all_prompts: List[str] = []
                spans: List[Tuple[int, int]] = []
                for lbl in labels:
                    start = len(all_prompts)
                    all_prompts.extend(label_map[lbl])
                    spans.append((start, len(all_prompts)))
                embs = self.encode_texts(all_prompts)
                if embs is None:
                    return None
                proto_rows: List[np.ndarray] = []
                for s, e in spans:
                    avg = np.mean(embs[s:e], axis=0)
                    norm = float(np.linalg.norm(avg)) + 1e-6
                    proto_rows.append((avg / norm).astype(np.float32))
                bank[cat] = (labels, np.stack(proto_rows, axis=0))

            _PROMPT_EMBEDDING_CACHE[cache_key] = bank
            return bank

    def _estimate_person_area_optional(
        self,
        pil_images: List[Image.Image],
        allow_cuda_evict: bool = False,
    ) -> Optional[List[Dict[str, Any]]]:
        """
        Optionally estimate person mask area ratio & centroid using local cached RVM weights.
        - Strictly offline: checks file existence before touching matting engine; NEVER downloads.
        - Prefers local cached ONNX CPU session when Chinese-CLIP is active on CUDA to avoid VRAM ping-pong.
        - Gracefully returns None if RVM weights or runtime are unavailable.
        """
        if not self._use_matting or not pil_images:
            return None
        try:
            from services import matting as matting_mod
        except Exception:
            return None

        has_onnx = matting_mod.RVM_ONNX_PATH.exists() and matting_mod.RVM_ONNX_PATH.stat().st_size > 10_000_000
        has_ts = matting_mod.RVM_TS_PATH.exists() and matting_mod.RVM_TS_PATH.stat().st_size > 10_000_000
        if not has_onnx and not has_ts:
            return None

        # Path 1: Use non-evicting cached ONNX CPU session if ONNX file exists (avoids evicting CUDA CLIP!)
        if has_onnx and not allow_cuda_evict:
            try:
                if self._ort_rvm_session is None:
                    if matting_mod._ort_session is not None:
                        self._ort_rvm_session = matting_mod._ort_session
                    else:
                        import onnxruntime as ort

                        opts = ort.SessionOptions()
                        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
                        self._ort_rvm_session = ort.InferenceSession(
                            str(matting_mod.RVM_ONNX_PATH),
                            sess_options=opts,
                            providers=["CPUExecutionProvider"],
                        )
                return self._run_rvm_onnx(self._ort_rvm_session, pil_images)
            except Exception:
                pass

        # Path 2: Reuse services.matting._get_matting_engine strictly offline (only if already loaded or permitted)
        if matting_mod._ts_model is not None or matting_mod._ort_session is not None or allow_cuda_evict:
            prev_offline = os.environ.get("HF_HUB_OFFLINE")
            os.environ["HF_HUB_OFFLINE"] = "1"
            try:
                backend_kind, engine = matting_mod._get_matting_engine()
                if backend_kind == "onnx_cpu":
                    return self._run_rvm_onnx(engine, pil_images)
                if backend_kind == "torch_cuda":
                    return self._run_rvm_torch_cuda(engine, pil_images)
            except Exception:
                return None
            finally:
                if prev_offline is None:
                    os.environ.pop("HF_HUB_OFFLINE", None)
                else:
                    os.environ["HF_HUB_OFFLINE"] = prev_offline
        return None

    @staticmethod
    def _alpha_to_person_dict(alpha: np.ndarray) -> Dict[str, Any]:
        h, w = alpha.shape
        mask = alpha > 0.35
        area = float(np.mean(mask))
        if area < 0.015:
            return {"count_estimate": 0, "area_ratio": round(area, 4), "center_x": 0.5, "center_y": 0.5}
        ys, xs = np.where(mask)
        weights = alpha[ys, xs]
        cx = float(np.average(xs, weights=weights)) / max(1.0, float(w))
        cy = float(np.average(ys, weights=weights)) / max(1.0, float(h))
        # Rough horizontal projection peak check for 1 vs 2+ people
        col_prof = np.mean(mask, axis=0)
        active_cols = col_prof > 0.08
        transitions = int(np.sum(np.diff(active_cols.astype(np.int8)) == 1))
        if active_cols.size > 0 and active_cols[0]:
            transitions += 1
        count_est = max(1, min(4, transitions))
        return {
            "count_estimate": count_est,
            "area_ratio": round(area, 4),
            "center_x": round(cx, 3),
            "center_y": round(cy, 3),
        }

    def _run_rvm_onnx(self, session: Any, pil_images: List[Image.Image]) -> List[Dict[str, Any]]:
        in_names = [inp.name for inp in session.get_inputs()]
        out_names = [o.name for o in session.get_outputs()]
        ds_arr = np.array([0.5], dtype=np.float32)
        results: List[Dict[str, Any]] = []
        for img in pil_images:
            # Independent keyframes -> reset recurrent states per frame
            small = img.convert("RGB")
            small.thumbnail((224, 224), Image.Resampling.BILINEAR)
            arr = np.asarray(small, dtype=np.float32) / 255.0
            src_t = np.transpose(arr, (2, 0, 1))[None, ...]
            rec = [np.zeros((1, 1, 1, 1), dtype=np.float32) for _ in range(4)]
            outs = session.run(
                out_names,
                {
                    in_names[0]: src_t,
                    in_names[1]: rec[0],
                    in_names[2]: rec[1],
                    in_names[3]: rec[2],
                    in_names[4]: rec[3],
                    in_names[5]: ds_arr,
                },
            )
            alpha = np.clip(outs[1][0, 0], 0.0, 1.0)
            results.append(self._alpha_to_person_dict(alpha))
        return results

    def _run_rvm_torch_cuda(self, model: Any, pil_images: List[Image.Image]) -> List[Dict[str, Any]]:
        import torch

        results: List[Dict[str, Any]] = []
        with torch.no_grad():
            for img in pil_images:
                small = img.convert("RGB")
                small.thumbnail((256, 256), Image.Resampling.BILINEAR)
                arr = np.asarray(small, dtype=np.uint8)
                t = (
                    torch.from_numpy(arr)
                    .to("cuda", non_blocking=True)
                    .permute(2, 0, 1)
                    .unsqueeze(0)
                    .float()
                    / 255.0
                )
                _, pha, _, _, _, _ = model(t, None, None, None, None, 0.5)
                alpha = pha[0, 0].clamp(0.0, 1.0).cpu().numpy()
                results.append(self._alpha_to_person_dict(alpha))
        return results

    def analyze_frames(
        self,
        pil_images: List[Image.Image],
        asset_orientation: str = "landscape",
        motion_stats: Optional[Dict[str, Any]] = None,
        precomputed_embeddings: Optional[np.ndarray] = None,
    ) -> Dict[str, Any]:
        """Classify frames independently. A label needs support across the shot to describe it."""
        # Camera shake/panning cannot establish what a person is doing. Camera motion
        # is reported separately by scene_tagger from the measured motion series.
        bank = self._get_prompt_bank() if pil_images else None
        embeddings = precomputed_embeddings
        if bank and (embeddings is None or len(embeddings) != len(pil_images)):
            embeddings = self.encode_images(pil_images)
        use_clip = bool(bank) and embeddings is not None and len(embeddings) == len(pil_images)
        version = self.model_version if use_clip or not pil_images else "heuristic_fallback_v1"

        frames: List[Dict[str, Any]] = []
        for i, img in enumerate(pil_images):
            small = img.convert("RGB")
            small.thumbnail((192, 192), Image.Resampling.BILINEAR)
            rgb = np.asarray(small, dtype=np.float32) / 255.0
            flat = float(np.max(rgb.std(axis=(0, 1)))) < 0.015
            cues = _basic_cues(rgb, flat)
            scores = {}
            person = None
            if use_clip and not flat and np.isfinite(embeddings[i]).all():
                scores = {key: dict(zip(labels, matrix @ embeddings[i])) for key, (labels, matrix) in bank.items()}
                subjects = scores["subjects"]
                if subjects.get("人物", -1) >= max(0.32, max(subjects.values()) - 0.012):
                    masks = self._estimate_person_area_optional([img], allow_cuda_evict=False)
                    person = masks[0] if masks else None
            result = _classify_frame(scores, person, cues)
            result["composition"] = _estimate_composition(rgb, result["persons"])
            frames.append(result)

        return _summarize_frames(frames, version, asset_orientation)


_EMPTY_PERSON = {"count_estimate": 0, "area_ratio": 0.0, "center_x": 0.5, "center_y": 0.5}
_ROAD_SCENES = {"街道", "道路", "路口", "住宅区"}
_INDOOR_SCENES = {"室内", "楼道", "居家", "办公室", "餐厅", "商店"}
# Compare action prompts against both human actions and neutral distractors.
# A parked bike, a camera pan or a plate of food alone cannot establish an action.
_ACTION_SUBJECT = {"骑行": "自行车", "查看手机": "手机"}


def _basic_cues(rgb: np.ndarray, flat: bool) -> List[str]:
    """Only report directly measurable properties when no semantic label is reliable."""
    mean = rgb.mean(axis=(0, 1))
    brightness = float(mean @ [0.2126, 0.7152, 0.0722])
    if flat:
        return ["暗场" if brightness < 0.07 else "近纯色画面"]
    if brightness < 0.2:
        return ["画面偏暗"]
    if brightness > 0.82:
        return ["画面偏亮"]
    if abs(mean[0] - mean[2]) > 0.12:
        return ["暖色调" if mean[0] > mean[2] else "冷色调"]
    return ["竖屏画面" if rgb.shape[0] > rgb.shape[1] else "横屏画面"]


def _winner(scores: Dict[str, float], min_gap: float = 0.01) -> Tuple[str, float]:
    """Reject ambiguous prompts even when the entire category has high cosine similarity."""
    if len(scores) < 2:
        return "unknown", 0.15
    order = sorted(scores, key=scores.get, reverse=True)
    best = order[0]
    values = np.array([scores[k] for k in order])
    # Blank and unrelated inputs can score ~0.4 against *every* text prototype.
    # Require both a lead over the runner-up and separation from the common baseline.
    if values[0] < 0.30 or values[0] - values[1] < min_gap:
        return "unknown", 0.15
    if len(order) >= 5 and values[0] - np.median(values) < 0.026:
        return "unknown", 0.15
    _, conf, _ = _calibrate_category_scores(values, temperature=0.012)
    return best, round(float(conf[0]), 3)


def _classify_frame(scores: Dict[str, Dict[str, float]], mask: Optional[dict], cues: List[str]) -> dict:
    scene_scores = scores.get("scene_type", {})
    scene, scene_conf = _winner(scene_scores)
    if scene == "unknown" and len(scene_scores) > 2:
        # Confusable subclasses may still agree about their parent category.
        a, b, c = sorted(scene_scores, key=scene_scores.get, reverse=True)[:3]
        if scene_scores[b] >= 0.30 and scene_scores[b] - scene_scores[c] > 0.01:
            if {a, b} <= _ROAD_SCENES:
                scene, scene_conf = "街道", 0.4
            elif {a, b} <= _INDOOR_SCENES:
                scene, scene_conf = "室内", 0.4

    lighting, light_conf = _winner(scores.get("lighting", {}), 0.012)
    night = lighting == "夜景" and scene not in _INDOOR_SCENES
    if night and scene == "unknown":
        scene, scene_conf = lighting, light_conf

    objects = scores.get("subjects", {})
    subject, subject_conf = _winner(objects, 0.008)
    subjects = {subject: subject_conf} if subject in SUBJECT_PROMPTS else {}
    # RVM measures foreground, not identity. Confirm it using the person prompt.
    # In particular, hands on a handlebar do not imply a full person is visible.
    area = float(mask["area_ratio"]) if mask else 0.0
    foreground = scores.get("foreground", {})
    if foreground.get("_background", 0) > foreground.get("人物", 0) + 0.012:
        subjects.pop("人物", None)
    elif subject == "人物" and area < 0.025:
        if _winner(objects, 0.024)[0] != "人物":
            subjects.clear()
    elif area >= 0.035 and "人物" in objects and objects["人物"] >= max(objects.values()) - 0.006:
        subjects["人物"] = max(subjects.get("人物", 0), round(min(0.75, 0.4 + area), 3))

    actions = {}
    action, action_conf = _winner(scores.get("actions", {}), 0.015)
    if action in _ACTION_SUBJECT:
        required = _ACTION_SUBJECT[action]
        if required in objects and objects[required] >= max(0.32, max(objects.values()) - 0.018):
            subjects.setdefault(required, min(0.55, action_conf))
            actions[action] = action_conf
    elif action in ACTION_PROMPTS and action not in ("静止观赏", "移动") and "人物" in subjects:
        actions[action] = action_conf

    scale, scale_conf = _winner(scores.get("shot_scale", {}), 0.009)
    tags = {}
    if scene != "unknown":
        tags[scene] = scene_conf
    if night:
        tags[lighting] = light_conf
    tags.update(subjects)
    tags.update(actions)
    if scale != "unknown":
        tags[SHOT_SCALE_ZH[scale]] = scale_conf
    if not tags:
        tags = dict.fromkeys(cues, 0.15)
    return {
        "scene": scene, "objects": list(subjects), "actions": list(actions),
        "shot_scale": scale, "tag_scores": tags,
        "persons": dict(mask) if mask and "人物" in subjects else dict(_EMPTY_PERSON),
        "confidence": round(float(np.mean(list(tags.values()))), 3),
        "caption": "推测为" + "、".join(tags),
    }


def _summarize_frames(frames: List[dict], version: str, orientation: str) -> dict:
    """Vote on supported frame labels rather than classifying a synthetic average image."""
    count = len(frames)
    votes: Dict[str, List[float]] = {}
    for frame in frames:
        for label, value in frame["tag_scores"].items():
            votes.setdefault(label, []).append(value)
    # Require a majority to avoid transferring a glimpse of one object to the
    # entire shot. A tied pair of different scenes must not become a confident tag.
    tags = {
        label: round(sum(values) / count, 3)
        for label, values in votes.items() if len(values) * 2 > count
    }
    scene = next((f["scene"] for f in frames if f["scene"] in tags and f["scene"] != "夜景"), "unknown")
    # A shot moving from a road to an intersection can still be called a street
    # scene even if no single subtype has a majority.
    if scene == "unknown":
        for group, broad in ((_ROAD_SCENES, "街道"), (_INDOOR_SCENES, "室内")):
            support = sum(f["scene"] in group for f in frames)
            if support * 2 > count:
                scene = broad
                tags[broad] = round(0.4 * support / count, 3)
                break
    if scene == "unknown" and "夜景" in tags:
        scene = "夜景"
    subjects = [k for k in tags if k in SUBJECT_PROMPTS]
    actions = [k for k in tags if k in ACTION_PROMPTS]
    scale = next((k for k, name in SHOT_SCALE_ZH.items() if name in tags), "unknown")
    if not tags and count:
        tags["待确认"] = 0.15
    people = [f["persons"] for f in frames if f["persons"]["area_ratio"] > 0 and "人物" in subjects]
    person = dict(_EMPTY_PERSON)
    if people:
        person["count_estimate"] = max(p["count_estimate"] for p in people)
        person["area_ratio"] = round(sum(p["area_ratio"] for p in people) / count, 4)
        for coord in ("center_x", "center_y"):
            person[coord] = round(float(np.mean([p[coord] for p in people])), 3)
    return {
        "model_version": version,
        "scene_type": scene,
        "scene_type_confidence": tags.get(scene, 0.15),
        "subjects": subjects,
        "actions": actions,
        "shot_scale": scale,
        "shot_scale_zh": SHOT_SCALE_ZH[scale],
        "composition": frames[0]["composition"] if frames else "",
        "orientation": orientation,
        "persons": person,
        "tags": list(tags),
        "tag_confidences": tags,
        "confidence": max(0.15, round(sum(tags.values()) / max(1, len(tags)), 3)),
        "frame_results": [{k: v for k, v in fr.items() if k not in ("scene", "tag_scores")} for fr in frames],
    }
