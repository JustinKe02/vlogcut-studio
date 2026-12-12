import asyncio
import inspect
import subprocess
import threading
import time
import traceback
import uuid
from dataclasses import asdict, dataclass, field
from typing import Any, Callable, Dict, List, Optional, Set


class TaskCancelledError(RuntimeError):
    pass


@dataclass
class TaskInfo:
    id: str
    kind: str
    project_id: str
    title: str
    status: str = "queued"  # queued | running | done | error | cancelled
    progress: float = 0.0  # 0..100
    message: str = ""
    result: Any = None
    error: Optional[str] = None
    created_at: float = field(default_factory=time.time)
    updated_at: float = field(default_factory=time.time)


GPU_KINDS = {"separate", "transcribe", "matting", "vision", "translate", "ai_model", "visual_restore"}
FFMPEG_KINDS = {"proxy", "export_mp4", "export_jianying", "stabilize", "reverse", "privacy_blur"}
MAX_RETAINED_TASKS = 120


class TaskManager:
    def __init__(self) -> None:
        self._tasks: Dict[str, TaskInfo] = {}
        self._active_keys: Dict[tuple, str] = {}
        self._cancel_events: Dict[str, threading.Event] = {}
        self._procs: Dict[str, List[subprocess.Popen]] = {}
        self._lock = threading.Lock()
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._subscribers: Set[asyncio.Queue] = set()
        # Bounded concurrency semaphores:
        # - GPU AI jobs strictly serialized (1 at a time) to prevent 8GB VRAM OOM
        # - FFmpeg/NVENC jobs capped at 2 concurrent sessions to stay within consumer NVENC limit
        self._sem_gpu = threading.Semaphore(1)
        self._sem_ffmpeg = threading.Semaphore(2)
        self._sem_default = threading.Semaphore(3)

    def bind_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    def subscribe(self) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=128)
        self._subscribers.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue) -> None:
        self._subscribers.discard(q)

    def _broadcast(self, info: TaskInfo) -> None:
        self.broadcast_raw(asdict(info))

    def broadcast_raw(self, payload: Dict[str, Any]) -> None:
        loop = self._loop
        if not loop or loop.is_closed():
            return

        def _push() -> None:
            for q in list(self._subscribers):
                try:
                    if q.full():
                        try:
                            q.get_nowait()
                        except asyncio.QueueEmpty:
                            pass
                    q.put_nowait(payload)
                except Exception:
                    pass

        try:
            loop.call_soon_threadsafe(_push)
        except RuntimeError:
            pass

    def broadcast_event(self, event_type: str, data: Dict[str, Any]) -> None:
        self.broadcast_raw({"event": event_type, **data})

    def get(self, task_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            t = self._tasks.get(task_id)
            return asdict(t) if t else None

    def list_for_project(self, project_id: Optional[str] = None) -> List[Dict[str, Any]]:
        with self._lock:
            items = list(self._tasks.values())
        if project_id:
            items = [x for x in items if x.project_id == project_id]
        items.sort(key=lambda x: x.created_at, reverse=True)
        return [asdict(x) for x in items[:50]]

    def list_active(self, project_id: Optional[str] = None) -> List[Dict[str, str]]:
        """Snapshot all unfinished jobs before shutdown, without history limits or payloads."""
        with self._lock:
            return [
                dict(id=t.id, title=t.title, kind=t.kind, status=t.status, project_id=t.project_id)
                for t in self._tasks.values()
                if t.status in ("queued", "running") and (not project_id or t.project_id == project_id)
            ]

    def _prune_old_tasks_locked(self) -> None:
        if len(self._tasks) <= MAX_RETAINED_TASKS:
            return
        finished = [
            t for t in self._tasks.values() if t.status in ("done", "error", "cancelled")
        ]
        finished.sort(key=lambda x: x.updated_at)
        overflow = len(self._tasks) - MAX_RETAINED_TASKS
        for t in finished[:overflow]:
            self._tasks.pop(t.id, None)
            self._cancel_events.pop(t.id, None)
            self._procs.pop(t.id, None)

    def register_process(self, task_id: str, proc: subprocess.Popen) -> None:
        with self._lock:
            self._procs.setdefault(task_id, []).append(proc)
            ev = self._cancel_events.get(task_id)
            if ev and ev.is_set():
                try:
                    proc.terminate()
                except Exception:
                    pass

    def is_cancelled(self, task_id: str) -> bool:
        with self._lock:
            ev = self._cancel_events.get(task_id)
            return bool(ev and ev.is_set())

    def cancel(self, task_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            info = self._tasks.get(task_id)
            if not info:
                return None
            if info.status in ("done", "error", "cancelled"):
                return asdict(info)
            ev = self._cancel_events.get(task_id)
            if ev:
                ev.set()
            procs = list(self._procs.get(task_id, []))
            info.status = "cancelled"
            info.message = "已取消任务（草稿未受影响）"
            info.updated_at = time.time()
        for p in procs:
            try:
                if p.poll() is None:
                    p.terminate()
                    try:
                        p.wait(timeout=2)
                    except Exception:
                        p.kill()
            except Exception:
                pass
        self._broadcast(info)
        return asdict(info)

    def _pick_semaphore(self, kind: str) -> tuple[threading.Semaphore, str]:
        if kind in GPU_KINDS:
            return self._sem_gpu, "排队等待 GPU 资源..."
        if kind in FFMPEG_KINDS:
            return self._sem_ffmpeg, "排队等待转码/NVENC 通道..."
        return self._sem_default, "排队等待执行..."

    def submit(
        self,
        kind: str,
        project_id: str,
        title: str,
        fn: Callable[..., Any],
        *,
        dedupe_key: Optional[tuple] = None,
    ) -> Dict[str, Any]:
        task_id = uuid.uuid4().hex[:12]
        sem, queue_msg = self._pick_semaphore(kind)
        info = TaskInfo(id=task_id, kind=kind, project_id=project_id, title=title, message=queue_msg)
        ev = threading.Event()
        key = (kind, project_id, dedupe_key) if dedupe_key is not None else None
        with self._lock:
            # Check and reserve atomically: two clicks may reach different HTTP workers.
            if key is not None:
                existing = self._tasks.get(self._active_keys.get(key, ""))
                if existing and existing.status in ("queued", "running"):
                    return asdict(existing)
                self._active_keys[key] = task_id
            self._tasks[task_id] = info
            self._cancel_events[task_id] = ev
            self._procs[task_id] = []
            self._prune_old_tasks_locked()
        self._broadcast(info)

        def progress_cb(pct: float, msg: str = "") -> None:
            if ev.is_set():
                raise TaskCancelledError("任务已取消")
            with self._lock:
                if info.status == "cancelled":
                    raise TaskCancelledError("任务已取消")
                info.progress = max(0.0, min(100.0, float(pct)))
                if msg:
                    info.message = msg
                info.updated_at = time.time()
            self._broadcast(info)

        def runner() -> None:
            acquired = False
            try:
                while not acquired:
                    if ev.is_set():
                        return
                    acquired = sem.acquire(timeout=0.25)
                with self._lock:
                    if ev.is_set():
                        return
                    info.status = "running"
                    info.progress = 1.0
                    info.message = "正在启动任务..."
                    info.updated_at = time.time()
                self._broadcast(info)
                sig = inspect.signature(fn)
                if len(sig.parameters) >= 2:
                    res = fn(progress_cb, task_id)
                else:
                    res = fn(progress_cb)
                with self._lock:
                    if ev.is_set():
                        raise TaskCancelledError("任务已取消")
                    info.status = "done"
                    info.progress = 100.0
                    info.result = res
                    info.updated_at = time.time()
            except TaskCancelledError:
                with self._lock:
                    info.status = "cancelled"
                    info.message = "已取消任务（草稿未受影响）"
                    info.updated_at = time.time()
            except Exception as exc:
                if ev.is_set():
                    with self._lock:
                        info.status = "cancelled"
                        info.message = "已取消任务（草稿未受影响）"
                        info.updated_at = time.time()
                else:
                    traceback.print_exc()
                    with self._lock:
                        info.status = "error"
                        info.error = str(exc)
                        info.message = f"失败: {exc}"
                        info.updated_at = time.time()
            finally:
                if acquired:
                    sem.release()
                with self._lock:
                    if key is not None and self._active_keys.get(key) == task_id:
                        del self._active_keys[key]
                    self._procs.pop(task_id, None)
            self._broadcast(info)

        t = threading.Thread(target=runner, daemon=True)
        t.start()
        return asdict(info)


task_manager = TaskManager()
