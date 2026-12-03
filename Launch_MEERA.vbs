' MEERA Silent Zero-Terminal Launcher
' Opens a setup terminal ONLY if dependencies or build artifacts are missing/outdated.
Option Explicit

Dim fso, shell, appDir, startupArg, checkOnly, needsSetup, arg
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

appDir = fso.GetParentFolderName(WScript.ScriptFullName)
startupArg = ""
checkOnly = False

For Each arg In WScript.Arguments
  If LCase(arg) = "--startup" Then
    startupArg = " --startup"
  ElseIf LCase(arg) = "--check" Then
    checkOnly = True
  End If
Next

Function NeedsDependencySetup(rootDir)
  Dim requiredPaths, p, pkgFile, stampFile
  requiredPaths = Array( _
    rootDir & "\node_modules\electron\dist\electron.exe", _
    rootDir & "\node_modules\puppeteer\package.json", _
    rootDir & "\node_modules\whatsapp-web.js\package.json", _
    rootDir & "\node_modules\sql.js\package.json", _
    rootDir & "\node_modules\@google\genai\package.json", _
    rootDir & "\dist\server.cjs" _
  )

  For Each p In requiredPaths
    If Not fso.FileExists(p) Then
      NeedsDependencySetup = True
      Exit Function
    End If
  Next

  stampFile = rootDir & "\node_modules\.meera_deps.sha256"
  pkgFile = rootDir & "\package.json"
  If Not fso.FileExists(stampFile) Then
    NeedsDependencySetup = True
    Exit Function
  End If

  If fso.GetFile(pkgFile).DateLastModified > fso.GetFile(stampFile).DateLastModified Then
    NeedsDependencySetup = True
    Exit Function
  End If

  NeedsDependencySetup = False
End Function

needsSetup = NeedsDependencySetup(appDir)

If checkOnly Then
  If needsSetup Then
    WScript.Quit 1
  Else
    WScript.Quit 0
  End If
End If

If needsSetup Then
  ' Dependencies missing or updated: show visible setup window so user sees auto-install progress
  shell.Run """" & appDir & "\Start_MEERA.bat""" & startupArg, 1, False
Else
  ' Dependencies verified: zero-terminal launch directly to Meera avatar
  If startupArg <> "" Then
    WScript.Sleep 8000
  End If
  shell.CurrentDirectory = appDir
  On Error Resume Next
  shell.Environment("Process").Remove "ELECTRON_RUN_AS_NODE"
  On Error GoTo 0
  shell.Run """" & appDir & "\node_modules\electron\dist\electron.exe"" """ & appDir & "\electron\main.cjs""", 1, False
End If
