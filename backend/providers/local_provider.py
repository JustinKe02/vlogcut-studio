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

import math
import os
import threading
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from PIL import Image

from inspection_schemas import ShotScaleType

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
        "汽车车内高铁飞机地铁等交通工具场景",
        "开车驾驶视角或乘坐公共交通车窗外",
        "车厢内部方向盘或交通出行画面",
    ],
    "居家": [
        "温馨家里的客厅卧室书桌居家生活场景",
        "家中厨房沙发日常家居室内环境",
        "在家里拍摄的日常居家生活画面",
    ],
    "夜景": [
        "夜晚城市灯光霓虹灯与璀璨夜景",
        "夜间街道建筑灯光暗光夜景画面",
        "夜色下的城市路灯和夜晚景色",
    ],
}

SUBJECT_PROMPTS: Dict[str, List[str]] = {
    "人物": [
        "画面中有清晰出镜的人物或人像",
        "人类主角行人自拍或人物活动画面",
        "正在出镜的男生女生或人群",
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
        "汽车轿车SUV摩托车自行车或列车车辆",
        "马路上行驶或停放的交通车辆",
        "汽车车身车头或车内驾驶画面",
    ],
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
                "actions": ACTION_PROMPTS,
                "shot_scale": SHOT_SCALE_PROMPTS,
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
            small = img.convert("RGB").resize((224, 128), Image.Resampling.BILINEAR)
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
                small = img.convert("RGB").resize((256, 144), Image.Resampling.BILINEAR)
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

    def _analyze_heuristic_fallback(
        self,
        pil_images: List[Image.Image],
        asset_orientation: str,
        motion_stats: Optional[Dict[str, Any]],
    ) -> Dict[str, Any]:
        """Honest lightweight color/edge/aspect heuristic descriptor when local CLIP weights are missing."""
        motion_stats = motion_stats or {}
        pan_speed = float(motion_stats.get("pan_speed", 0.0) or 0.0)
        shake = float(motion_stats.get("shake_intensity", 0.0) or 0.0)

        frame_results: List[Dict[str, Any]] = []
        scene_votes: Dict[str, float] = {}
        subj_votes: Dict[str, float] = {}
        scale_votes: Dict[str, float] = {}

        for img in pil_images:
            small = img.convert("RGB").resize((192, 108), Image.Resampling.BILINEAR)
            rgb = np.asarray(small, dtype=np.float32) / 255.0
            r, g, b = rgb[:, :, 0], rgb[:, :, 1], rgb[:, :, 2]
            luma = 0.2126 * r + 0.7152 * g + 0.0722 * b
            mean_y = float(np.mean(luma))
            maxc = np.max(rgb, axis=2)
            minc = np.min(rgb, axis=2)
            sat = np.where(maxc > 1e-4, (maxc - minc) / (maxc + 1e-4), 0.0)

            top_half = rgb[: rgb.shape[0] // 2]
            blue_top = float(np.mean((top_half[:, :, 2] > top_half[:, :, 0] + 0.08) & (top_half[:, :, 2] > 0.42)))
            blue_all = float(np.mean((b > r + 0.07) & (b > g + 0.02) & (b > 0.35)))
            green_ratio = float(np.mean((g > r + 0.05) & (g > b + 0.05) & (g > 0.22)))
            warm_ratio = float(np.mean((r > b + 0.12) & (r > 0.42) & (sat > 0.25)))
            skin_ratio = float(np.mean((r > 0.37) & (g > 0.20) & (b > 0.12) & (r > g) & (g > b) & ((r - g) > 0.05)))
            dark_ratio = float(np.mean(luma < 0.18))
            bright_points = float(np.mean(luma > 0.85))

            gx = np.abs(np.diff(luma, axis=1, prepend=luma[:, :1]))
            gy = np.abs(np.diff(luma, axis=0, prepend=luma[:1, :]))
            edges = gx + gy
            h, w = luma.shape
            center_edge = float(np.mean(edges[h // 4 : 3 * h // 4, w // 4 : 3 * w // 4]))
            border_edge = float(np.mean(edges)) + 1e-5
            center_ratio = center_edge / border_edge

            # Infer scene heuristically
            if mean_y < 0.24 and dark_ratio > 0.55:
                scene = "夜景" if bright_points > 0.015 else "室内"
                s_conf = 0.46 if scene == "夜景" else 0.36
            elif blue_all > 0.26 and blue_top > 0.28:
                scene = "海边"
                s_conf = 0.45
            elif green_ratio > 0.24:
                scene = "山林" if green_ratio > 0.36 else "自然风景"
                s_conf = 0.44
            elif blue_top > 0.22:
                scene = "自然风景" if warm_ratio < 0.2 else "室外"
                s_conf = 0.40
            elif warm_ratio > 0.30 and center_ratio > 1.05:
                scene = "餐厅"
                s_conf = 0.35
            else:
                scene = "室内" if mean_y < 0.50 else "室外"
                s_conf = 0.32

            subjects: List[str] = []
            if skin_ratio > 0.07:
                subjects.append("人物")
            if green_ratio > 0.18 or blue_top > 0.22:
                subjects.append("自然景物")
            if warm_ratio > 0.28 and center_ratio > 1.12:
                subjects.append("食物")
            if not subjects:
                subjects.append("自然景物" if scene in ("自然风景", "海边", "山林", "室外") else "建筑")

            if center_ratio > 1.38 or skin_ratio > 0.25:
                scale: ShotScaleType = "close_up"
            elif blue_top > 0.25 or float(np.mean(edges)) > 0.095:
                scale = "wide"
            else:
                scale = "medium"

            action = "移动" if max(pan_speed, shake) > 0.22 else "静止观赏"
            comp = _estimate_composition(rgb, None)
            person_dict = {
                "count_estimate": 1 if skin_ratio > 0.07 else 0,
                "area_ratio": round(min(0.65, skin_ratio * 1.8), 4),
                "center_x": 0.5,
                "center_y": 0.45,
            }

            scene_votes[scene] = scene_votes.get(scene, 0.0) + s_conf
            for sb in subjects:
                subj_votes[sb] = subj_votes.get(sb, 0.0) + 0.35
            scale_votes[scale] = scale_votes.get(scale, 0.0) + 0.4

            scale_zh = SHOT_SCALE_ZH.get(scale, "中景")
            frame_results.append(
                {
                    "caption": f"推测为{scene}{scale_zh}画面（离线基础特征估计）",
                    "objects": list(subjects),
                    "actions": [action],
                    "shot_scale": scale,
                    "composition": comp,
                    "persons": person_dict,
                    "confidence": round(s_conf, 3),
                }
            )

        best_scene = max(scene_votes.items(), key=lambda kv: kv[1])[0] if scene_votes else "unknown"
        best_scale = max(scale_votes.items(), key=lambda kv: kv[1])[0] if scale_votes else "unknown"
        ranked_subjs = [k for k, _ in sorted(subj_votes.items(), key=lambda kv: -kv[1])[:3]]
        best_action = "移动" if max(pan_speed, shake) > 0.22 else "静止观赏"
        seg_conf = round(_clamp((scene_votes.get(best_scene, 0.32) / max(1, len(pil_images))), 0.20, 0.48), 3)

        tags: List[str] = []
        tag_confs: Dict[str, float] = {}
        if best_scene != "unknown":
            tags.append(best_scene)
            tag_confs[best_scene] = seg_conf
        for sb in ranked_subjs:
            if sb not in tags:
                tags.append(sb)
                tag_confs[sb] = round(max(0.20, seg_conf - 0.04), 3)
        if best_action not in tags:
            tags.append(best_action)
            tag_confs[best_action] = round(max(0.20, seg_conf - 0.06), 3)

        avg_person = {
            "count_estimate": max((fr["persons"]["count_estimate"] for fr in frame_results), default=0),
            "area_ratio": round(
                float(np.mean([fr["persons"]["area_ratio"] for fr in frame_results])) if frame_results else 0.0,
                4,
            ),
            "center_x": round(
                float(np.mean([fr["persons"]["center_x"] for fr in frame_results])) if frame_results else 0.5,
                3,
            ),
            "center_y": round(
                float(np.mean([fr["persons"]["center_y"] for fr in frame_results])) if frame_results else 0.5,
                3,
            ),
        }

        return {
            "model_version": "heuristic_fallback_v1",
            "scene_type": best_scene,
            "scene_type_confidence": seg_conf,
            "subjects": ranked_subjs,
            "actions": [best_action],
            "shot_scale": best_scale,
            "shot_scale_zh": SHOT_SCALE_ZH.get(best_scale, "未知景别"),
            "composition": frame_results[0]["composition"] if frame_results else "平衡自然构图",
            "orientation": asset_orientation,
            "persons": avg_person,
            "tags": tags,
            "tag_confidences": tag_confs,
            "confidence": seg_conf,
            "frame_results": frame_results,
        }

    def analyze_frames(
        self,
        pil_images: List[Image.Image],
        asset_orientation: str = "landscape",
        motion_stats: Optional[Dict[str, Any]] = None,
        precomputed_embeddings: Optional[np.ndarray] = None,
    ) -> Dict[str, Any]:
        """
        Analyze segment keyframes using offline Chinese-CLIP zero-shot taxonomies + calibrated confidence.
        Falls back honestly to heuristic descriptors (`heuristic_fallback_v1`) if local CLIP cache is absent.
        """
        if not pil_images:
            return {
                "model_version": self.model_version,
                "scene_type": "unknown",
                "scene_type_confidence": 0.15,
                "subjects": [],
                "actions": [],
                "shot_scale": "unknown",
                "shot_scale_zh": SHOT_SCALE_ZH["unknown"],
                "composition": "",
                "orientation": asset_orientation,
                "persons": {"count_estimate": 0, "area_ratio": 0.0, "center_x": 0.5, "center_y": 0.5},
                "tags": [],
                "tag_confidences": {},
                "confidence": 0.15,
                "frame_results": [],
            }

        bank = self._get_prompt_bank()
        if bank is None:
            return self._analyze_heuristic_fallback(pil_images, asset_orientation, motion_stats)

        img_embs = precomputed_embeddings
        if img_embs is None or img_embs.shape[0] != len(pil_images):
            img_embs = self.encode_images(pil_images)
        if img_embs is None or img_embs.shape[0] == 0:
            return self._analyze_heuristic_fallback(pil_images, asset_orientation, motion_stats)

        # Average & L2-normalize segment embedding across keyframes
        mean_emb = np.mean(img_embs, axis=0)
        mean_emb = (mean_emb / (float(np.linalg.norm(mean_emb)) + 1e-6)).astype(np.float32)

        scene_labels, scene_mat = bank["scene_type"]
        subj_labels, subj_mat = bank["subjects"]
        act_labels, act_mat = bank["actions"]
        scale_labels, scale_mat = bank["shot_scale"]

        # Segment-level zero-shot similarities & calibrated confidences
        # Chinese-CLIP native logit_scale.exp() ≈ 100 (T=0.01); softened T=0.018..0.020 avoids overconfidence.
        scene_sims = scene_mat @ mean_emb
        _, scene_confs, _ = _calibrate_category_scores(scene_sims, temperature=0.018, margin_scale=0.035)
        best_scene_idx = int(np.argmax(scene_sims))
        best_scene = scene_labels[best_scene_idx]
        best_scene_conf = float(scene_confs[best_scene_idx])
        if float(scene_sims[best_scene_idx]) < 0.17:
            best_scene = "unknown"
            best_scene_conf = 0.18

        subj_sims = subj_mat @ mean_emb
        _, subj_confs, _ = _calibrate_category_scores(subj_sims, temperature=0.020, margin_scale=0.035)
        subj_order = np.argsort(-subj_sims)
        selected_subjects: List[str] = []
        subject_conf_map: Dict[str, float] = {}
        top_subj_sim = float(subj_sims[int(subj_order[0])])
        for rank, idx_i in enumerate(subj_order[:3]):
            idx = int(idx_i)
            sim_v = float(subj_sims[idx])
            conf_v = float(subj_confs[idx])
            if rank == 0 and sim_v >= 0.18:
                selected_subjects.append(subj_labels[idx])
                subject_conf_map[subj_labels[idx]] = round(conf_v, 3)
            elif rank > 0 and sim_v >= max(0.21, top_subj_sim - 0.035) and conf_v >= 0.22:
                selected_subjects.append(subj_labels[idx])
                subject_conf_map[subj_labels[idx]] = round(conf_v, 3)

        act_sims = act_mat @ mean_emb
        motion_stats = motion_stats or {}
        pan_speed = float(motion_stats.get("pan_speed", 0.0) or 0.0)
        shake = float(motion_stats.get("shake_intensity", 0.0) or 0.0)
        # Mildly reconcile motion cues with static/moving action logits without overriding strong visual signal
        act_sims_adj = act_sims.copy()
        if max(pan_speed, shake) > 0.28 and "移动" in act_labels:
            act_sims_adj[act_labels.index("移动")] += 0.015
        elif max(pan_speed, shake) < 0.06 and "静止观赏" in act_labels:
            act_sims_adj[act_labels.index("静止观赏")] += 0.012
        _, act_confs, _ = _calibrate_category_scores(act_sims_adj, temperature=0.020, margin_scale=0.035)
        act_order = np.argsort(-act_sims_adj)
        selected_actions: List[str] = []
        action_conf_map: Dict[str, float] = {}
        top_act_sim = float(act_sims_adj[int(act_order[0])])
        for rank, idx_i in enumerate(act_order[:2]):
            idx = int(idx_i)
            sim_v = float(act_sims_adj[idx])
            conf_v = float(act_confs[idx])
            if rank == 0 and sim_v >= 0.18:
                selected_actions.append(act_labels[idx])
                action_conf_map[act_labels[idx]] = round(conf_v, 3)
            elif rank > 0 and sim_v >= max(0.21, top_act_sim - 0.030) and conf_v >= 0.24:
                selected_actions.append(act_labels[idx])
                action_conf_map[act_labels[idx]] = round(conf_v, 3)

        # Optional local RVM person area ratio when "人物" is detected (or close runner-up)
        person_idx = subj_labels.index("人物")
        person_likely = ("人物" in selected_subjects) or (float(subj_sims[person_idx]) >= top_subj_sim - 0.035)
        rvm_persons: Optional[List[Dict[str, Any]]] = None
        if person_likely:
            rvm_persons = self._estimate_person_area_optional(pil_images, allow_cuda_evict=False)
            if rvm_persons is not None:
                max_area = max((p["area_ratio"] for p in rvm_persons), default=0.0)
                if max_area >= 0.04 and "人物" not in selected_subjects:
                    selected_subjects.insert(0, "人物")
                    subject_conf_map["人物"] = round(_clamp(0.45 + max_area * 0.6, 0.35, 0.85), 3)

        # Shot scale classification (refined gently with RVM person area ratio when available)
        scale_sims = scale_mat @ mean_emb
        scale_sims_adj = scale_sims.copy()
        avg_person_area = 0.0
        if rvm_persons:
            avg_person_area = float(np.mean([p["area_ratio"] for p in rvm_persons]))
            if avg_person_area >= 0.52:
                scale_sims_adj[scale_labels.index("close_up")] += 0.018
                scale_sims_adj[scale_labels.index("extreme_close_up")] += 0.015
            elif 0.16 <= avg_person_area < 0.52:
                scale_sims_adj[scale_labels.index("medium")] += 0.015
            elif 0.02 <= avg_person_area < 0.10:
                scale_sims_adj[scale_labels.index("wide")] += 0.014
        _, scale_confs, _ = _calibrate_category_scores(scale_sims_adj, temperature=0.018, margin_scale=0.032)
        best_scale_idx = int(np.argmax(scale_sims_adj))
        best_scale: ShotScaleType = scale_labels[best_scale_idx]  # type: ignore[assignment]
        best_scale_conf = float(scale_confs[best_scale_idx])
        if float(scale_sims[best_scale_idx]) < 0.16:
            best_scale = "unknown"
            best_scale_conf = 0.18

        # Per-frame predictions
        frame_results: List[Dict[str, Any]] = []
        for fi, img in enumerate(pil_images):
            f_emb = img_embs[fi]
            f_scene_sims = scene_mat @ f_emb
            _, f_scene_confs, _ = _calibrate_category_scores(f_scene_sims, temperature=0.018, margin_scale=0.035)
            f_si = int(np.argmax(f_scene_sims))
            f_scene = scene_labels[f_si] if float(f_scene_sims[f_si]) >= 0.17 else best_scene
            f_sconf = float(f_scene_confs[f_si])

            f_subj_sims = subj_mat @ f_emb
            f_subj_ord = np.argsort(-f_subj_sims)
            f_objs = [subj_labels[int(idx)] for idx in f_subj_ord[:2] if float(f_subj_sims[int(idx)]) >= 0.18]
            if not f_objs and selected_subjects:
                f_objs = list(selected_subjects[:2])

            f_act_sims = act_mat @ f_emb
            f_ai = int(np.argmax(f_act_sims))
            f_acts = [act_labels[f_ai]] if float(f_act_sims[f_ai]) >= 0.18 else list(selected_actions[:1])

            f_scale_sims = scale_mat @ f_emb
            f_sci = int(np.argmax(f_scale_sims))
            f_scale = scale_labels[f_sci] if float(f_scale_sims[f_sci]) >= 0.16 else best_scale

            p_info = (
                rvm_persons[fi]
                if (rvm_persons is not None and fi < len(rvm_persons))
                else {
                    "count_estimate": 1 if "人物" in f_objs else 0,
                    "area_ratio": 0.18 if "人物" in f_objs else 0.0,
                    "center_x": 0.5,
                    "center_y": 0.45,
                }
            )
            small_rgb = np.asarray(img.convert("RGB").resize((160, 90), Image.Resampling.BILINEAR), dtype=np.float32) / 255.0
            comp = _estimate_composition(small_rgb, p_info)
            f_scale_zh = SHOT_SCALE_ZH.get(f_scale, "中景")
            obj_part = "、".join(f_objs[:2]) if f_objs else "主体"
            caption = f"推测为{f_scene}{f_scale_zh}，画面包含{obj_part}"

            frame_results.append(
                {
                    "caption": caption,
                    "objects": f_objs,
                    "actions": f_acts,
                    "shot_scale": f_scale,
                    "composition": comp,
                    "persons": p_info,
                    "confidence": round(_clamp(f_sconf, 0.15, 0.95), 3),
                }
            )

        # Build deduplicated tag list & calibrated tag_confidences
        tags: List[str] = []
        tag_confidences: Dict[str, float] = {}
        if best_scene != "unknown":
            tags.append(best_scene)
            tag_confidences[best_scene] = round(best_scene_conf, 3)
        for sb in selected_subjects:
            if sb not in tags:
                tags.append(sb)
            tag_confidences[sb] = round(subject_conf_map.get(sb, best_scene_conf), 3)
        for ac in selected_actions:
            if ac not in tags:
                tags.append(ac)
            tag_confidences[ac] = round(action_conf_map.get(ac, best_scene_conf), 3)
        if best_scale != "unknown":
            szh = SHOT_SCALE_ZH[best_scale]
            if szh not in tags:
                tags.append(szh)
            tag_confidences[szh] = round(best_scale_conf, 3)

        top_subj_conf = max(subject_conf_map.values()) if subject_conf_map else best_scene_conf
        seg_conf = round(
            _clamp(0.45 * best_scene_conf + 0.35 * top_subj_conf + 0.20 * best_scale_conf, 0.15, 0.95),
            3,
        )

        avg_person = {
            "count_estimate": max((fr["persons"]["count_estimate"] for fr in frame_results), default=0),
            "area_ratio": round(
                float(np.mean([fr["persons"]["area_ratio"] for fr in frame_results])) if frame_results else 0.0,
                4,
            ),
            "center_x": round(
                float(np.mean([fr["persons"]["center_x"] for fr in frame_results])) if frame_results else 0.5,
                3,
            ),
            "center_y": round(
                float(np.mean([fr["persons"]["center_y"] for fr in frame_results])) if frame_results else 0.5,
                3,
            ),
        }

        return {
            "model_version": self.model_version,
            "scene_type": best_scene,
            "scene_type_confidence": round(best_scene_conf, 3),
            "subjects": selected_subjects,
            "actions": selected_actions,
            "shot_scale": best_scale,
            "shot_scale_zh": SHOT_SCALE_ZH.get(best_scale, "未知景别"),
            "composition": frame_results[0]["composition"] if frame_results else "平衡自然构图",
            "orientation": asset_orientation,
            "persons": avg_person,
            "tags": tags,
            "tag_confidences": tag_confidences,
            "confidence": seg_conf,
            "frame_results": frame_results,
        }
