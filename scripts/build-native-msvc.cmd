@echo off
REM Rust MSVC target needs link.exe — run from repo root after VS Build Tools install.
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if exist "%VSWHERE%" (
  for /f "usebackq delims=" %%i in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do (
    call "%%i\VC\Auxiliary\Build\vcvars64.bat"
  )
) else (
  call "%ProgramFiles(x86)%\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat"
)
REM rustup installs cargo here; VS / cmd sessions often do not have it on PATH
if exist "%USERPROFILE%\.cargo\bin\cargo.exe" (
  set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"
)
where cargo >nul 2>nul
if errorlevel 1 (
  echo.
  echo ERROR: cargo was not found. The native addon is built with Rust.
  echo Install Rust from https://rustup.rs/ ^(choose "x86_64-pc-windows-msvc"^).
  echo Then open a NEW terminal and run: pnpm run build:native:win
  echo If cargo is already installed, add this folder to your user PATH:
  echo   %USERPROFILE%\.cargo\bin
  echo.
  exit /b 1
)
cd /d "%~dp0.."
pnpm run build:native
