@echo off
setlocal DisableDelayedExpansion
set "AWB_ROOT=%~dp0.."
set "AWB_CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if not exist "%AWB_CSC%" (
  echo Windows .NET Framework C# compiler was not found. 1>&2
  exit /b 1
)
if not exist "%AWB_ROOT%\desktop\AssistantBackup.cs" (
  echo Keep this script inside the complete project directory. 1>&2
  exit /b 1
)
"%AWB_CSC%" /nologo /target:winexe /platform:anycpu /out:"%AWB_ROOT%\desktop\AssistantBackup.exe" /win32manifest:"%AWB_ROOT%\desktop\AssistantBackup.exe.manifest" /reference:System.dll /reference:System.Core.dll /reference:System.Drawing.dll /reference:System.Windows.Forms.dll /reference:System.Web.Extensions.dll /codepage:65001 "%AWB_ROOT%\desktop\AssistantBackup.cs"
if errorlevel 1 exit /b 1
echo Built: "%AWB_ROOT%\desktop\AssistantBackup.exe"
