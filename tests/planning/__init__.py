from pathlib import Path

_backend_pkg = str(Path(__file__).resolve().parents[2] / "backend" / Path(__file__).resolve().parent.name)
if _backend_pkg not in __path__:
    __path__.append(_backend_pkg)
