@echo off
setlocal

rem ===========================================================
rem  eraTW incremental update script
rem  Put this file in the eraTW repo root (same level as .git)
rem  and double-click it. It downloads only the delta.
rem ===========================================================

rem Upstream active development branch (project convention).
rem hardcode-ok: branch name is a fixed project convention
set BRANCH=develop

cd /d "%~dp0"

if not exist ".git" (
    echo [x] Not a git repository: %~dp0
    echo     Put this script inside the folder created by "git clone".
    pause
    exit /b 1
)

echo [1/4] Fetching from origin ...
git fetch origin %BRANCH%
if errorlevel 1 goto fetch_fail

echo.
echo [2/4] Commits you are behind:
git log --oneline HEAD..origin/%BRANCH%
echo.

echo [3/4] Stashing local changes if any ...
git stash push -m "auto-stash-before-pull"
echo.

echo [4/4] Fast-forward merge ...
git pull --ff-only origin %BRANCH%
if errorlevel 1 goto pull_fail

echo.
echo Restoring local changes ...
git stash pop
if errorlevel 1 echo     ^(nothing to restore^)

echo.
echo ===== UPDATE DONE =====
git log -1 --date=iso --format="HEAD: %%h  %%ad  %%s"
echo.
echo Launch the Emuera exe to play.
pause
exit /b 0

:fetch_fail
echo.
echo [x] fetch failed: check network or proxy.
pause
exit /b 1

:pull_fail
echo.
echo [x] pull failed, restoring your local changes ...
git stash pop
echo.
echo Common causes:
echo   1. You edited tracked files such as setting.json / emuera.config.
echo      Fix: git update-index --skip-worktree setting.json emuera.config
echo   2. Network interrupted. Just run this script again.
pause
exit /b 1
