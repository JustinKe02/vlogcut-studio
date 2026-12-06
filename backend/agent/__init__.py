"""
VlogCut Studio Unified ProjectCommand & Local Offline Agent Runtime (`backend/agent`).
"""
from agent.command_adapter import (
    RevisionConflictError,
    StoreBridge,
    execute_project_command,
    list_command_logs,
)
from agent.context import build_inspection_agent_context
from agent.runtime import handle_natural_intent
from agent.tool_registry import (
    AGENT_INSPECTION_TOOLS,
    FORBIDDEN_AGENT_CAPABILITIES,
    dispatch_agent_tool,
    get_agent_tool_registry,
)

__all__ = [
    "RevisionConflictError",
    "StoreBridge",
    "execute_project_command",
    "list_command_logs",
    "build_inspection_agent_context",
    "handle_natural_intent",
    "AGENT_INSPECTION_TOOLS",
    "FORBIDDEN_AGENT_CAPABILITIES",
    "get_agent_tool_registry",
    "dispatch_agent_tool",
]
