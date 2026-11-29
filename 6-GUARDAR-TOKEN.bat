@echo off
setlocal
cd /d "%~dp0"
title Guardar token de Cloudflare
set "F=%USERPROFILE%\.electrobot-cf.txt"
echo.
echo   GUARDAR TOKEN DE CLOUDFLARE   (se hace UNA sola vez)
echo   ----------------------------------------------------
echo   Pega el token y da Enter. Se guarda en tu usuario de
echo   esta PC, fuera del repo. No se sube a ningun lado.
echo.
set "T="
set /p "T=  Token: "
if "%T%"=="" (
    echo.
    echo   No pegaste nada. Vuelve a correrlo.
    pause
    exit /b 1
)
(echo %T%)>"%F%"
set "CLOUDFLARE_API_TOKEN=%T%"
echo.
echo   Probando el token (puede tardar unos segundos)...
set "DIAG=%~dp0.git\electrobot-auto\token-test.txt"
set "OK="
for %%I in (1 2 3) do if not defined OK (
    curl -s --max-time 25 -H "Authorization: Bearer %T%" https://api.cloudflare.com/client/v4/user/tokens/verify > "%TEMP%\chk_tok.txt" 2>&1
    findstr /C:"\"status\":\"active\"" "%TEMP%\chk_tok.txt" >nul 2>&1
    if not errorlevel 1 set "OK=1"
)
(echo largo del token: & node -e "console.log(process.argv[1].length)" "%T%" & type "%TEMP%\chk_tok.txt")>"%DIAG%" 2>&1
if not defined OK (
    echo   El token no funciono. Cloudflare contesto:
    echo.
    type "%TEMP%\chk_tok.txt"
    echo.
    echo   Avisale a Claude: el detalle quedo guardado solo, no lo copies.
    pause
    exit /b 1
)
echo   LISTO. Cloudflare ya no volvera a pedir Allow.
timeout /t 15 >nul
