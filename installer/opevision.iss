; Installer script for OpeVision 0.0.1
; All paths are relative to this script in installer\

#define MyAppName "OpeVision"
#define MyAppVersion "0.0.1"
#define MyAppPublisher "OpeVision"
#define MyAppExeName "OpeVision.exe"

[Setup]
AppId={{8F3A2B6C-4D1E-4F5A-9E7B-0C3D6A8F1E4D}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
DefaultDirName=C:\OpeVision
DefaultGroupName={#MyAppName}
OutputDir=output
OutputBaseFilename=OpeVision-0.0.1-Setup
Compression=lzma
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64
ArchitecturesInstallIn64BitMode=x64
UninstallDisplayIcon={app}\{#MyAppExeName}
UninstallDisplayName={#MyAppName}

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Create a &desktop icon"; GroupDescription: "Additional icons:"; Flags: unchecked

[Files]
; Entire PyInstaller onedir bundle
Source: "..\dist\OpeVision\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

; Embedded PostgreSQL binaries
Source: "..\node_modules\@embedded-postgres\windows-x64\*"; DestDir: "{app}\node_modules\@embedded-postgres\windows-x64"; Flags: ignoreversion recursesubdirs createallsubdirs

; Start/Stop and portable environment helpers
Source: "..\Start.cmd"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\Stop.cmd"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\backend\portable-env.cmd"; DestDir: "{app}\backend"; Flags: ignoreversion
Source: "..\backend\refresh_shortcut.vbs"; DestDir: "{app}\backend"; Flags: ignoreversion

; Documentation and version notes
Source: "..\LICENSE"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\README.md"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\VERSION-NOTE.md"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{group}\OpeVision"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"
Name: "{group}\Uninstall OpeVision"; Filename: "{uninstallexe}"
Name: "{autodesktop}\OpeVision"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"; Description: "Run OpeVision"; Flags: nowait postinstall skipifsilent
