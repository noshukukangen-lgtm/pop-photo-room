@echo off
rem Drag and drop video files onto this file.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0cut_clip.ps1" %*
pause
