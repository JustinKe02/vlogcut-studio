"""
Unified RTX 4060 8GB VRAM Model Registry & Eviction Manager (`vram_manager.py`).
Prevents CUDA OOM when running Faster-Whisper, Demucs, RVM Matting, Chinese-CLIP,
and Transformers Seq2Seq translation sequentially in one long editing session.
"""
import gc
import threading
import time
from typing import Callable, Dict, Optional

_lock = threading.RLock()
_unload_hooks: Dict[str, Callable[[], None]] = {}
_last_used: Dict[str, float] = {}
_active_slot: Optional[str] = None


def register_vram_model(slot: str, unload_fn: Callable[[], None]) -> None:
    with _lock:
        _unload_hooks[slot] = unload_fn
        _last_used[slot] = time.time()


def acquire_vram_slot(slot: str, evict_others: bool = True) -> None:
    """Evict other resident GPU models before loading a heavy CUDA model on 8GB GPUs."""
    global _active_slot
    with _lock:
        if evict_others:
            for other_slot, fn in list(_unload_hooks.items()):
                if other_slot != slot:
                    try:
                        fn()
                    except Exception:
                        pass
            _clear_cuda_cache()
        _active_slot = slot
        _last_used[slot] = time.time()


def unload_all_vram_models() -> Dict[str, int]:
    """Explicitly evict all cached GPU models and release CUDA VRAM."""
    global _active_slot
    unloaded = 0
    with _lock:
        for slot, fn in list(_unload_hooks.items()):
            try:
                fn()
                unloaded += 1
            except Exception:
                pass
        _active_slot = None
        _clear_cuda_cache()
    return {"unloaded_slots": unloaded}


def get_vram_status() -> Dict[str, object]:
    info: Dict[str, object] = {"active_slot": _active_slot, "registered_slots": list(_unload_hooks.keys())}
    try:
        import torch

        if torch.cuda.is_available():
            alloc = torch.cuda.memory_allocated(0) / (1024 * 1024)
            reserved = torch.cuda.memory_reserved(0) / (1024 * 1024)
            total = torch.cuda.get_device_properties(0).total_memory / (1024 * 1024)
            info.update(
                {
                    "allocated_mb": round(alloc, 1),
                    "reserved_mb": round(reserved, 1),
                    "total_mb": round(total, 1),
                }
            )
    except Exception:
        pass
    return info


def _clear_cuda_cache() -> None:
    gc.collect()
    try:
        import torch

        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass
