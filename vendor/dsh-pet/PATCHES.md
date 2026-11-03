# CAI integration patches

- `src/host/helper/electron.ts`: `dshHomeDir()` requires
  `CAI_DESKTOP_PET_HOME`. This prevents upstream `DSH_HOME` or `~/.dsh` fallback
  from crossing CAI's isolated application-data boundary.
- The executable upstream `runtime/electron-helper/main.js` is retained only
  as source, excluded from generated resources. CAI owns app identity, window
  lifetime, IPC authorization and shutdown.
- `scripts/build-full-pet.mjs` in the host repository supplies the independent
  host export entry and bundles the original standalone compatibility shims.

- CAI defaults: built-in display name is 蓝色大肥鱼; initial surface is desktop.

- CAI preload delivers only OS File paths through a guarded file-drop channel.
