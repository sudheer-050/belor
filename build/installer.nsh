; Extra uninstall step: on a real uninstall (not an update), take Belor's hooks back out of
; Claude Code's settings.json and Codex's config.toml, restore any Codex notify program Belor
; had chained, and delete the hook script. Runs before the program files are removed.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    ${if} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      ExecWait '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --remove-agent-hooks'
    ${endIf}
  ${endIf}
!macroend
