# Manual check: window reopens after a destroyed, not-nulled `win` (#461)

The bug needs a destroyed-but-non-null `win` to reproduce, which normally
only happens via a renderer crash (#423) - not easy to trigger on demand.
The checklist below proves the fix doesn't regress the normal paths, plus
one way to force the actual failure condition.

## Regression checks (the normal paths, unchanged)

1. Launch OpenStream, close the window (red traffic light, not Cmd+Q).
   Click the tray's "Open Window" - it should reopen normally.
2. With the window closed, click the Dock icon - it should reopen
   (issue #209's `activate` handler).
3. With the window closed, run `npm run start` again (or relaunch the
   packaged app) while the first instance is still running in the
   background - the existing instance's window should come forward
   (`second-instance`), not a second app instance.
4. With the window open, click "Open Window" again - it should just
   focus the existing window, not recreate it.

## Forcing the actual bug (what #461 fixes)

5. Open the window, then open DevTools (the app enables them in dev
   builds) and crash the renderer deliberately - navigate DevTools'
   console to `chrome://crash` (an internal Electron/Chromium URL, not
   something OpenStream exposes) **or** trigger a renderer OOM/crash
   some other way. Confirm first whether "closed" still fires - if the
   window disappears cleanly, this doesn't reproduce the bug and that's
   fine, it just means this particular crash path isn't the trigger.
6. If the window is gone but the app's tray icon is still present
   (crash without a clean "closed"), click "Open Window" - before this
   fix, nothing would happen and the terminal/Console.app would show
   an uncaught "Object has been destroyed" error. After the fix, it
   should reopen a fresh window normally.
