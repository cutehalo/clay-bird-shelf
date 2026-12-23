@echo off
cd /d "%~dp0"
set "PY_EXE=C:\Users\cuteh\.gemini\antigravity\scratch\bird-gallery-engine\.venv\Scripts\python.exe"
if not exist "%PY_EXE%" set "PY_EXE=python"
echo ======================================================
echo  Clay Bird Shelf Web - Updating models_manifest.json
echo ======================================================
echo.
"%PY_EXE%" -X utf8 "%~dp0scripts\build_manifest.py"
if errorlevel 1 (
    echo.
    echo [ERROR] Update failed. Please check Python / Pillow / numpy.
) else (
    echo.
    echo [OK] models_manifest.json updated successfully!
)
echo.
pause
