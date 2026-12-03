@echo off
setlocal
cd /d "%~dp0"
if not defined PORT set "PORT=7840"
python -c "import flask" >nul 2>&1
if errorlevel 1 (
  python -m pip install -r requirements.txt
  if errorlevel 1 goto failed
)
echo Open http://127.0.0.1:%PORT%/ in your browser
python -X utf8 app.py
if errorlevel 1 goto failed
exit /b 0
:failed
echo Could not start Yangteams. See README.md for setup instructions.
pause
exit /b 1
