"""FastAPI modular routers for VlogCut Studio AI Inspection, Selection Package & Commands."""

from routers.commands import router as commands_router
from routers.inspection import router as inspection_router
from routers.selection import router as selection_router

__all__ = [
    "commands_router",
    "inspection_router",
    "selection_router",
]
