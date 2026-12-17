Unicode true

####
## Please note: Template replacements don't work in this file. They are provided with default defines like
## mentioned underneath.
## If the keyword is not defined, "wails_tools.nsh" will populate them with the values from ProjectInfo.
## If they are defined here, "wails_tools.nsh" will not touch them. This allows to use this project.nsi manually
## from outside of Wails for debugging and development of the installer.
##
## For development first make a wails nsis build to populate the "wails_tools.nsh":
## > wails build --target windows/amd64 --nsis
## Then you can call makensis on this file with specifying the path to your binary:
## For a AMD64 only installer:
## > makensis -DARG_WAILS_AMD64_BINARY=..\..\bin\app.exe
## For a ARM64 only installer:
## > makensis -DARG_WAILS_ARM64_BINARY=..\..\bin\app.exe
## For a installer with both architectures:
## > makensis -DARG_WAILS_AMD64_BINARY=..\..\bin\app-amd64.exe -DARG_WAILS_ARM64_BINARY=..\..\bin\app-arm64.exe
####
## The following information is taken from the ProjectInfo file, but they can be overwritten here.
####
## !define INFO_PROJECTNAME    "MyProject" # Default "{{.Name}}"
## !define INFO_COMPANYNAME    "MyCompany" # Default "{{.Info.CompanyName}}"
## !define INFO_PRODUCTNAME    "MyProduct" # Default "{{.Info.ProductName}}"
## !define INFO_PRODUCTVERSION "1.0.0"     # Default "{{.Info.ProductVersion}}"
## !define INFO_COPYRIGHT      "Copyright" # Default "{{.Info.Copyright}}"
###
## !define PRODUCT_EXECUTABLE  "Application.exe"      # Default "${INFO_PROJECTNAME}.exe"
## !define UNINST_KEY_NAME     "UninstKeyInRegistry"  # Default "${INFO_COMPANYNAME}${INFO_PRODUCTNAME}"
####
## !define REQUEST_EXECUTION_LEVEL "admin"            # Default "admin"  see also https://nsis.sourceforge.io/Docs/Chapter4.html
####
## Include the wails tools
####
!ifndef WAILS_INSTALL_SCOPE
    !define WAILS_INSTALL_SCOPE "user"
!endif
!ifndef REQUEST_EXECUTION_LEVEL
    !define REQUEST_EXECUTION_LEVEL "user"
!endif
!if "${WAILS_INSTALL_SCOPE}" != "user"
    !error "安装范围必须为当前用户"
!endif
!if "${REQUEST_EXECUTION_LEVEL}" != "user"
    !error "安装程序必须以当前用户权限运行"
!endif
!include "wails_tools.nsh"

; 清单只在编译时生成，卸载器不执行安装目录中的外部脚本。
!tempfile ResourceList
!system 'go run manifest.go "${ResourceList}"' = 0
!include "${ResourceList}"
!delfile "${ResourceList}"

!macro CheckDirectory DIR
    System::Call 'kernel32::GetFileAttributesW(w "${DIR}") i .r0'
    ${If} $0 != -1
        ; 只允许普通目录，拒绝符号链接和目录联接。
        IntOp $0 $0 & 0x410
        ${If} $0 != 16
            MessageBox MB_ICONSTOP|MB_OK "路径不是普通目录，请检查后重试。$\r$\n${DIR}" /SD IDOK
            Abort
        ${EndIf}
    ${EndIf}
!macroend

!macro CheckPaths
    !insertmacro CheckDirectory "$INSTDIR"
    !insertmacro CheckDirectory "$INSTDIR\b50_data"
    !insertmacro CheckResourceDirs
!macroend

# The version information for this two must consist of 4 parts
VIProductVersion "${INFO_PRODUCTVERSION}.0"
VIFileVersion    "${INFO_PRODUCTVERSION}.0"

VIAddVersionKey "CompanyName"     "${INFO_COMPANYNAME}"
VIAddVersionKey "FileDescription" "${INFO_PRODUCTNAME} Installer"
VIAddVersionKey "ProductVersion"  "${INFO_PRODUCTVERSION}"
VIAddVersionKey "FileVersion"     "${INFO_PRODUCTVERSION}"
VIAddVersionKey "LegalCopyright"  "${INFO_COPYRIGHT}"
VIAddVersionKey "ProductName"     "${INFO_PRODUCTNAME}"

# Enable HiDPI support. https://nsis.sourceforge.io/Reference/ManifestDPIAware
ManifestDPIAware true

!include "MUI.nsh"

!define MUI_ICON "..\icon.ico"
!define MUI_UNICON "..\icon.ico"
!define MUI_WELCOMEPAGE_TEXT "此程序将引导你完成 $(^NameDA) 的安装。$\r$\n$\r$\n点击“下一步”继续。"
# !define MUI_WELCOMEFINISHPAGE_BITMAP "resources\leftimage.bmp" #Include this to add a bitmap on the left side of the Welcome Page. Must be a size of 164x314
!define MUI_FINISHPAGE_NOAUTOCLOSE # Wait on the INSTFILES page so the user can take a look into the details of the installation steps
!define MUI_ABORTWARNING # This will warn the user if they exit from the installer.

!insertmacro MUI_PAGE_WELCOME # Welcome to the installer page.
# !insertmacro MUI_PAGE_LICENSE "resources\eula.txt" # Adds a EULA page to the installer
!insertmacro MUI_PAGE_DIRECTORY # In which folder install page.
!insertmacro MUI_PAGE_INSTFILES # Installing page.
!insertmacro MUI_PAGE_FINISH # Finished installation page.

!define MUI_UNCONFIRMPAGE_TEXT_TOP "卸载会删除本应用及 b50_data 中的分表存档。若要保留作品，请先备份存档。"
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "SimpChinese" # Set the Language of the installer

## The following two statements can be used to sign the installer and the uninstaller. The path to the binaries are provided in %1
#!uninstfinalize 'signtool --file "%1"'
#!finalize 'signtool --file "%1"'

Name "${INFO_PRODUCTNAME}"
OutFile "..\..\bin\${INFO_PROJECTNAME}-${ARCH}-installer.exe" # Name of the installer's file.
InstallDir "$LOCALAPPDATA\Programs\${INFO_PRODUCTNAME}"
InstallDirRegKey HKCU "${UNINST_KEY}" "InstallLocation"
ShowInstDetails show # This will always show the installation details.

Function .onInit
   !insertmacro wails.checkArchitecture
   SetRegView 64
FunctionEnd

Section
    !insertmacro wails.setShellContext
    !insertmacro CheckPaths
    ; 自选目录可能已有其他程序的卸载器，只允许覆盖本产品。
    ReadRegStr $0 HKCU "${UNINST_KEY}" "DisplayIcon"
    ReadRegStr $1 HKLM "${UNINST_KEY}" "DisplayIcon"
    ${If} $0 != "$INSTDIR\${PRODUCT_EXECUTABLE}"
    ${AndIf} $1 != "$INSTDIR\${PRODUCT_EXECUTABLE}"
        IfFileExists "$INSTDIR\uninstall.exe" occupied
        IfFileExists "$INSTDIR\${PRODUCT_EXECUTABLE}" occupied
        !insertmacro CheckNewResources
        Goto available
        occupied:
        MessageBox MB_ICONSTOP|MB_OK "该目录已有同名文件，请另选目录。$\r$\n$INSTDIR" /SD IDOK
        Abort
        available:
    ${EndIf}

    ClearErrors
    CreateDirectory "$INSTDIR"
    GetTempFileName $0 "$INSTDIR"
    IfErrors 0 +3
        MessageBox MB_ICONSTOP|MB_OK "无法写入安装目录，请选择当前用户可写的位置。$\r$\n$INSTDIR" /SD IDOK
        Abort
    Delete "$0"

    !insertmacro wails.webview2runtime

    SetOutPath $INSTDIR

    !insertmacro wails.files

    !insertmacro InstallResources

    SetOutPath $INSTDIR

    CreateShortcut "$SMPROGRAMS\${INFO_PRODUCTNAME}.lnk" "$INSTDIR\${PRODUCT_EXECUTABLE}"
    CreateShortCut "$DESKTOP\${INFO_PRODUCTNAME}.lnk" "$INSTDIR\${PRODUCT_EXECUTABLE}"

    !insertmacro wails.associateFiles
    !insertmacro wails.associateCustomProtocols

    !insertmacro wails.writeUninstaller
    WriteRegStr HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
SectionEnd

Function un.RemoveSaves
    FindFirst $0 $1 "$INSTDIR\b50_data\????????_??????_???*.json"
    ${DoWhile} $1 != ""
        System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR\b50_data\$1") i .r2'
        IntOp $2 $2 & 0x410
        ${If} $2 == 0
            StrCpy $3 $1 -5
            StrCpy $4 '{"format":"arcaea-best-video/project-v1","id":"$3",'
            StrLen $5 $4
            ClearErrors
            FileOpen $2 "$INSTDIR\b50_data\$1" r
            IfErrors saveError
            StrCpy $6 ""
            FileRead $2 $6
            FileClose $2
            StrCpy $6 $6 $5
            ${If} $6 S== $4
                ClearErrors
                Delete "$INSTDIR\b50_data\$1"
                IfErrors saveError
            ${EndIf}
        ${EndIf}
        FindNext $0 $1
    ${Loop}
    FindClose $0
    RMDir "$INSTDIR\b50_data"
    Return
    saveError:
    FindClose $0
    MessageBox MB_ICONSTOP|MB_OK "无法读取或删除存档 $1，请关闭应用并检查权限后重试。" /SD IDOK
    Abort
FunctionEnd

Section "uninstall"
    !insertmacro wails.setShellContext
    SetRegView 64
    ReadRegStr $0 HKCU "${UNINST_KEY}" "InstallLocation"
    ${If} $0 != "$INSTDIR"
        MessageBox MB_ICONSTOP|MB_OK "安装目录与当前用户的安装记录不一致，取消卸载。" /SD IDOK
        Abort
    ${EndIf}
    !insertmacro CheckPaths
    ClearErrors
    Delete "$INSTDIR\${PRODUCT_EXECUTABLE}"
    ${If} ${Errors}
        MessageBox MB_ICONSTOP|MB_OK "请关闭应用并检查安装目录权限后重试卸载。" /SD IDOK
        Abort
    ${EndIf}
    Call un.RemoveSaves
    !insertmacro UninstallResources

    Delete "$SMPROGRAMS\${INFO_PRODUCTNAME}.lnk"
    Delete "$DESKTOP\${INFO_PRODUCTNAME}.lnk"

    !insertmacro wails.unassociateFiles
    !insertmacro wails.unassociateCustomProtocols

    !insertmacro wails.deleteUninstaller
    RMDir "$INSTDIR"
SectionEnd
