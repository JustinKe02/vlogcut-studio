"""
Vision Provider abstraction & singleton factory (`vision/provider.py`).
- `VisionProvider`: Runtime-checkable Protocol defining local/extensible vision backends.
- `LocalVLMProvider`: Clean placeholder stub for future local VLM runtimes (e.g. Ollama/llama.cpp).
- `get_default_vision_provider()`: Returns the default 100% offline `LocalChineseClipVisionProvider`.
"""
from __future__ import annotations

import threading
from typing import Any, Dict, List, Optional, Protocol, runtime_checkable

import numpy as np
from PIL import Image

from providers.local_provider import LocalChineseClipVisionProvider


@runtime_checkable
class VisionProvider(Protocol):
    model_version: str

    def encode_images(self, pil_images: List[Image.Image]) -> Optional[np.ndarray]:
        """Encode PIL images into L2-normalized float32 embeddings (N, D), or None."""
        ...

    def encode_text(self, text: str) -> Optional[np.ndarray]:
        """Encode query text into a 1D L2-normalized float32 embedding (D,), or None."""
        ...

    def analyze_frames(
        self,
        pil_images: List[Image.Image],
        asset_orientation: str = "landscape",
        motion_stats: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """Return structured scene/subject/action/shot_scale analysis with calibrated confidences."""
        ...


class LocalVLMProvider:
    """
    Placeholder stub for a future local multimodal VLM (e.g. Qwen2.5-VL / MiniCPM-V via local server).
    Not enabled by default; raises clear NotImplementedError unless explicitly attached/implemented.
    """

    def __init__(
        self,
        endpoint: Optional[str] = None,
        model_name: str = "",
        client: Any = None,
    ) -> None:
        self.endpoint = (endpoint or "").strip()
        self.model_name = (model_name or "").strip()
        self._client = client
        self.model_version = f"local_vlm:{self.model_name}" if self.model_name else "local_vlm_unconfigured"

    def is_configured(self) -> bool:
        return bool(self._client is not None or (self.endpoint and self.model_name))

    def _raise_unconfigured(self, method: str) -> None:
        if not self.is_configured():
            raise NotImplementedError(
                f"LocalVLMProvider.{method} 未配置本地 VLM 服务（请先接入本地 VLM 后端，或使用默认离线 Chinese-CLIP 引擎）。"
            )
        raise NotImplementedError(
            f"LocalVLMProvider.{method} 尚未绑定推理适配器（endpoint={self.endpoint!r}, model={self.model_name!r}）。"
        )

    def encode_images(self, pil_images: List[Image.Image]) -> Optional[np.ndarray]:
        self._raise_unconfigured("encode_images")
        return None

    def encode_text(self, text: str) -> Optional[np.ndarray]:
        self._raise_unconfigured("encode_text")
        return None

    def analyze_frames(
        self,
        pil_images: List[Image.Image],
        asset_orientation: str = "landscape",
        motion_stats: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        self._raise_unconfigured("analyze_frames")
        return {}


_provider_lock = threading.RLock()
_default_provider: Optional[LocalChineseClipVisionProvider] = None


def get_default_vision_provider() -> LocalChineseClipVisionProvider:
    """Return process-wide cached default offline LocalChineseClipVisionProvider."""
    global _default_provider
    with _provider_lock:
        if _default_provider is None:
            _default_provider = LocalChineseClipVisionProvider()
        return _default_provider
