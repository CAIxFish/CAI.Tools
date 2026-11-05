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

## Ordered replay

The source lock fixes eleven standard unified diffs in order:

1. `0001-cai-defaults.patch`: built-in display name and initial desktop surface.
2. `0002-isolated-home.patch`: host-owned isolated data directory.
3. `0003-os-file-drop.patch`: guarded delivery of real OS File paths.
4. `0004-automatic-generation-gate.patch`: queued whisper, sleep-talk and every model retry consult the host generation epoch. Explicit chat/manual requests stay independent; stale autonomous results are discarded.
5. `0005-unified-storage.patch`: configuration and memory each use one host queue and atomic writer; legacy settings retain their draft ETag and send If-Match, stale writes return 412. Existing unknown instance fields survive only from the same prior ID, while known clearing semantics remain unchanged.

6. `0006-safe-todo-storage.patch`: reject corrupt, lossy or unsupported todo records without overwriting them; serialize reads and writes, reject invalid UTF-8, publish through an exclusive atomic temporary file, and drain accepted transactions at shutdown.

7. `0007-private-todo-read.patch`: require the existing session token for todo reads as well as writes; authenticated CAI and compatibility views retain access.

8. `0008-safe-memory-read.patch`: use CAI's strict memory reader so malformed or unreadable history cannot be silently replaced by an empty conversation.

9. `0009-todo-change-broadcast.patch`: after a todo transaction is atomically persisted, publish the sorted complete snapshot to subscribers; failed writes and reminder bookkeeping stay silent. The compatibility todo panel subscribes through the CAI preload bridge (`petBridge.onTodosChanged`) and refreshes without discarding its draft input, while browser halves without the bridge keep the original behavior.

10. `0010-conditional-todo-update.patch`: optionally compare the exact text and dueAt baseline inside the todo transaction queue. A stale baseline returns `todo-conflict` without writing or notifying; callers without a baseline retain the original behavior.

11. `0011-auto-sleep-ownership.patch`: track automatic sleep ownership in the authoritative SleepStore and expose a CAI-only synchronous adapter. Manual sleep takes ownership without replaying, manual wake and lock clear prior tokens, conditional wake cannot cancel a later manual sleep, and the host can check whether its token still owns sleep.

The optional host capabilities preserve original DSH behavior when absent. Raw vendor bytes remain unchanged. Both original and final patched digests are checked; applying a patch alone is not compatibility evidence. Tests are under `tests/scripts/desktopPetUpstream.test.ts`, `tests/main/desktopPetStorage*.test.ts` and source Electron E2E.
