import asyncio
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


class TaskManager:
    def __init__(self) -> None:
        self._tasks: Dict[str, TaskInfo] = {}
        self._cancel_events: Dict[str, threading.Event] = {}
        self._procs: Dict[str, List[subprocess.Popen]] = {}
        self._lock = threading.Lock()
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._subscribers: Set[asyncio.Queue] = set()

    def bind_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    def subscribe(self) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=128)
        self._subscribers.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue) -> None:
        self._subscribers.discard(q)

    def _broadcast(self, info: TaskInfo) -> None:
        payload = asdict(info)
        loop = self._loop
        if not loop or loop.is_closed():
            return

        def _push() -> None:
            for q in list(self._subscribers):
                try:
                    q.put_nowait(payload)
                except asyncio.QueueFull:
                    pass

        loop.call_soon_threadsafe(_push)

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

    def submit(
        self,
        kind: str,
        project_id: str,
        title: str,
        fn: Callable[..., Any],
    ) -> Dict[str, Any]:
        task_id = uuid.uuid4().hex[:12]
        info = TaskInfo(id=task_id, kind=kind, project_id=project_id, title=title)
        ev = threading.Event()
        with self._lock:
            self._tasks[task_id] = info
            self._cancel_events[task_id] = ev
            self._procs[task_id] = []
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
            if ev.is_set():
                return
            with self._lock:
                info.status = "running"
                info.progress = 1.0
                info.updated_at = time.time()
            self._broadcast(info)
            try:
                # Pass task_id as keyword if supported, else classic fn(progress_cb)
                import inspect

                sig = inspect.signature(fn)
                if len(sig.parameters) >= 2:
                    res = fn(progress_cb, task_id)
                else:
                    res = fn(progress_cb)
                if ev.is_set():
                    raise TaskCancelledError("任务已取消")
                with self._lock:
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
                with self._lock:
                    self._procs.pop(task_id, None)
            self._broadcast(info)

        t = threading.Thread(target=runner, daemon=True)
        t.start()
        return asdict(info)


task_manager = TaskManager()
