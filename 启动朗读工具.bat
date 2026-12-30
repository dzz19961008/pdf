@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在启动 PDF 语音朗读工具...
start "" /b cmd /c "timeout /t 1 /nobreak >nul & start http://localhost:3456"
node server.js
pause
