from __future__ import annotations

import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

DESKTOP_DIR = Path(__file__).resolve().parent
PROJECT_DIR = DESKTOP_DIR.parent
BACKEND_DIR = PROJECT_DIR / "backend"
BACKEND_PYTHON = BACKEND_DIR / ".venv" / "Scripts" / "python.exe"
BACKEND_URL = os.getenv("BACKEND_URL", "http://127.0.0.1:8000").rstrip("/")
LOCAL_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def backend_healthy(timeout: float = 1.2) -> bool:
    try:
        with LOCAL_OPENER.open(f"{BACKEND_URL}/health", timeout=timeout) as response:
            return response.status == 200
    except Exception:
        return False


def ensure_backend_running() -> None:
    if backend_healthy():
        return

    python = BACKEND_PYTHON if BACKEND_PYTHON.is_file() else Path(sys.executable)
    if not (BACKEND_DIR / "main.py").is_file():
        return

    stdout_path = BACKEND_DIR / "server.out.log"
    stderr_path = BACKEND_DIR / "server.err.log"
    creationflags = 0
    if os.name == "nt":
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(
            subprocess, "CREATE_NEW_PROCESS_GROUP", 0
        )

    try:
        with stdout_path.open("ab", buffering=0) as stdout_file, stderr_path.open(
            "ab", buffering=0
        ) as stderr_file:
            subprocess.Popen(
                [str(python), "main.py"],
                cwd=str(BACKEND_DIR),
                stdin=subprocess.DEVNULL,
                stdout=stdout_file,
                stderr=stderr_file,
                creationflags=creationflags,
                close_fds=True,
            )
    except OSError:
        return

    for _ in range(40):
        time.sleep(0.5)
        if backend_healthy():
            return


def main() -> None:
    ensure_backend_running()
    if str(DESKTOP_DIR) not in sys.path:
        sys.path.insert(0, str(DESKTOP_DIR))
    import app

    app.main()


if __name__ == "__main__":
    main()
