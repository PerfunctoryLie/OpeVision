Option Explicit
Dim files, shell, root, target, icon, link, shortcut
Set files = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
root = files.GetParentFolderName(files.GetParentFolderName(WScript.ScriptFullName))
target = files.BuildPath(root, "Start.cmd")
icon = files.BuildPath(root, "web\brand\opevision.ico")
If Not files.FileExists(icon) Then WScript.Quit 0
link = files.BuildPath(root, "OpeVision.lnk")
Set shortcut = shell.CreateShortcut(link)
If files.FileExists(link) And StrComp(shortcut.TargetPath, target, vbTextCompare) = 0 And _
    StrComp(shortcut.WorkingDirectory, root, vbTextCompare) = 0 And _
    StrComp(Replace(shortcut.IconLocation, ", ", ","), icon & ",0", vbTextCompare) = 0 Then WScript.Quit 0
shortcut.TargetPath = target
shortcut.WorkingDirectory = root
shortcut.IconLocation = icon & ",0"
shortcut.Description = "OpeVision"
shortcut.WindowStyle = 7
shortcut.Save
