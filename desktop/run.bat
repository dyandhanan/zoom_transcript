@echo off
setlocal
cd /d "%~dp0"
if exist "..\backend\.venv\Scripts\python.exe" (
    "..\backend\.venv\Scripts\python.exe" app.py
) else (
    python app.py
)
endlocal
