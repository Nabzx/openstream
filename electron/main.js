const {
  app,
  Tray,
  Menu,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  nativeImage,
  screen,
  session,
  shell,
  systemPreferences,
} = require("electron");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { performance } = require("node:perf_hooks");
const { computeOverlayPosition } = require("./overlayPosition");
const { LANGUAGE_NAMES } = require("./languages");
const transcriptionHelper = require("./transcriptionHelper");
const rewriteModelServer = require("./rewriteModelServer");
const { ensureModels, modelsMissing } = require("./modelStore");
const hotkeyHelper = require("./hotkeyHelper");
const accessibilityHelper = require("./accessibilityHelper");
const { createSettingsStore } = require("./settingsStore");
const { createRecordingHistoryStore } = require("./recordingHistoryStore");
const { createPostProcessHook } = require("./postProcessHook");
const { createCrashLogStore } = require("./crashLogStore");
const { createIdleUnloader } = require("./idleUnloader");
const { createMediaPause } = require("./mediaPause");
const { createSoundCues } = require("./soundCues");
const { setBreakSafeApplications, DEFAULT_BREAK_SAFE_BUNDLE_IDS } = require("./breakSafety");
const { createBundleIdReader } = require("./appBundleId");
const { createBreakPlacementHttpAdapter } = require("./breakPlacementHttpAdapter");
const { createDictationIntake } = require("./dictationCoordinator");
const { createVoiceEditIntake } = require("./voiceEditCoordinator");
const { createFileTranscriptionQueue } = require("./fileTranscriptionQueue");
const { createVocabularyCache } = require("./vocabularyCache");
const { createHeldResultController } = require("./heldResultController");
const { createPushToTalkCoordinator } = require("./pushToTalkCoordinator");
const { createPushToTalkShortcutController } = require("./pushToTalkShortcutController");
const { createFnShortcutCapture } = require("./shortcutCaptureController");
const { sanitizeWindowBounds, WINDOW_STATE_DEFAULTS } = require("./windowState");
const { evaluatePermissions, SETTINGS_URLS } = require("./permissions");

// Without this, nothing stops a second `npm start` (or a launch someone
// forgot was already running) from spawning a whole second app: its own
// tray icon, its own push-to-talk overlay stacked on top of the first
// one's, its own hotkey helper racing the first for the same global
// combo, its own model servers. Must be requested before any of that setup
// below ever runs.
if (!app.requestSingleInstanceLock()) {
  console.error("[startup] another OpenStream instance is already running - quitting this one");
  app.quit();
  process.exit(0);
}

// An uncaught exception in the main process pops Electron's default error
// dialog - which, on window close or app teardown, reads to a user as "the
// app crashed" even when nothing important broke. Log the full stack to the
// terminal instead, and only re-raise the dialog for an error that isn't
// part of shutdown. See #294/#295 for the class of teardown race this
// catches; the log line is what a repro needs to pin the next one.
let quitting = false;
app.on("before-quit", () => {
  quitting = true;
});
// Launched from an editor's integrated terminal, closing that editor sends
// the app a signal rather than going through before-quit. Treat it as a
// quit so teardown races don't surface as a crash dialog.
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => {
    quitting = true;
    app.quit();
  });
}
// #138: the same two handlers above already catch everything worth
// recording - a local, capped log (never sent anywhere) so a crash is
// diagnosable from a bug report instead of just a scrollback that's long
// gone. Lazily constructed on first crash rather than at module load, so
// app.getPath("userData") is never called before it's needed.
let crashLogStore = null;
function getCrashLogStore() {
  if (!crashLogStore) {
    crashLogStore = createCrashLogStore({
      filePath: path.join(app.getPath("userData"), "crash-log.json"),
    });
  }
  return crashLogStore;
}

process.on("uncaughtException", (error) => {
  const stack = error && error.stack ? error.stack : String(error);
  console.error(`[main] uncaught exception${quitting ? " during shutdown" : ""}:\n${stack}`);
  try {
    getCrashLogStore().record({ type: "uncaughtException", message: error && error.message, stack });
  } catch (logError) {
    console.error(`[main] failed to write the crash log: ${logError}`);
  }
  if (!quitting) {
    dialog.showErrorBox("OpenStream hit an unexpected error", stack);
  }
});
process.on("unhandledRejection", (reason) => {
  const stack = reason && reason.stack ? reason.stack : String(reason);
  console.error(`[main] unhandled promise rejection${quitting ? " during shutdown" : ""}:\n${stack}`);
  try {
    getCrashLogStore().record({
      type: "unhandledRejection",
      message: reason && reason.message ? reason.message : String(reason),
      stack,
    });
  } catch (logError) {
    console.error(`[main] failed to write the crash log: ${logError}`);
  }
});

const isDev = process.env.NODE_ENV === "development";

// Defense-in-depth. The renderer only ever reaches the main process over the
// contextBridge (preload.js) and makes no network requests of its own, so a
// packaged build can lock every resource to 'self'. Dev additionally needs
// Vite's HMR websocket and the inline client it injects.
function installContentSecurityPolicy() {
  const policy = isDev
    ? "default-src 'self' 'unsafe-inline' 'unsafe-eval' http://localhost:5173 ws://localhost:5173 data:"
    : [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data:",
        "font-src 'self'",
        "connect-src 'self'",
        "media-src 'self'",
        "object-src 'none'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
      ].join("; ");
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        "Content-Security-Policy": [policy],
      },
    });
  });
}

// No window in this app ever navigates away from its bundled page or opens a
// child window. Anything attempting either is a bug or a compromised
// renderer - block both. External links (there are none in the UI today) go
// through shell.openExternal explicitly, never window.open.
function hardenWindow(contents) {
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (event, url) => {
    const current = contents.getURL();
    if (current && new URL(url).origin !== new URL(current).origin) {
      event.preventDefault();
      console.error(`[security] blocked navigation to ${url}`);
    }
  });
}

const TRAY_ICON_FILES = {
  idle: "iconTemplate.png",
  recording: "icon-recording.png",
  transcribing: "icon-transcribing.png",
};

let tray = null;
let win = null;
let trayIcons = null;
let trayState = "idle";
let captureWin = null;
let overlayWin = null;
let hotkeyStarted = false;
// #249: the hotkey only arms once the capture window is up AND the model
// weights are in place (a packaged first run downloads them).
let captureReady = false;
let modelsReady = false;
let retryModelDownload = () => {};
let settingsStore = null;
// #257: set up once the settings store exists (in the startup block).
let idleUnloader = null;
// #136: set up once, in the startup block, same as settingsStore.
let recordingHistoryStore = null;
let pushToTalkShortcut = null;
let shortcutCaptureSender = null;
// Chromium does not reliably deliver a standalone Fn keydown. A one-shot
// native helper listens for its flagsChanged transition only while Settings
// is waiting for a new shortcut.
const fnShortcutCapture = createFnShortcutCapture({
  onCaptured: (shortcut) => {
    const sender = shortcutCaptureSender;
    shortcutCaptureSender = null;
    if (!sender || sender.isDestroyed()) return;
    try {
      sender.send("settings:shortcut-captured", shortcut);
    } catch (error) {
      console.error(`[hotkey-helper] Fn shortcut capture could not notify settings: ${error.message}`);
    }
  },
  onDiagnostic: (message) => console.error(`[hotkey-helper] ${message}`),
});
// #204: the Swift transcription helper is itself the adapter - it exposes
// transcribe(wavBuffer, prompt) over its stdio protocol.
const transcription = transcriptionHelper;
const breakPlacement = createBreakPlacementHttpAdapter({
  chatCompletionsUrl: rewriteModelServer.chatCompletionsUrl,
});
const vocabulary = createVocabularyCache();
// #256: short sounds at the edges of a dictation. Each call is gated on the
// setting at its call site and is a no-op otherwise.
const soundCues = createSoundCues();

// #136: the frontmost app for the dictation currently being processed, so a
// history entry can say where the text was headed. Read via the
// "context.bundleId" diagnostic rather than threaded through the coordinator's
// return value, since the coordinator's job is delivery, not recall. Cleared
// at the start of each dictation (see transcribeAndPrint) so a context-detect
// failure never leaves a previous dictation's app on a new entry.
let lastDictationBundleId = null;

function recordDictationDiagnostic(name, value) {
  console.log(`[dictation] ${name}: ${JSON.stringify(value)}`);
  if (name === "context.bundleId") lastDictationBundleId = value;
}

// #265: pause Music / Spotify for the duration of a recording. Gated on the
// setting at each call site; a no-op when the setting is off.
const mediaPause = createMediaPause({ onDiagnostic: recordDictationDiagnostic });

// #256: true when the user has turned sound cues on.
function soundCuesEnabled() {
  return Boolean(settingsStore && settingsStore.get().soundCues);
}

// #259: reads the configured script path fresh on every dictation, same
// reasoning as corrections/language below - a change in Settings applies
// to the very next utterance, no restart needed.
const postProcessHook = createPostProcessHook({
  getScriptPath: () => (settingsStore ? settingsStore.get().postProcessScriptPath : null),
});

const dictationIntake = createDictationIntake({
  transcription,
  // #375: a spoken "paste" reads from here.
  clipboard: { readText: () => clipboard.readText() },
  contextDetection: accessibilityHelper,
  breakPlacement,
  delivery: accessibilityHelper,
  vocabulary,
  // #321: the user's term-correction table, read fresh from settings on every
  // dictation so an edit takes effect on the next utterance.
  corrections: { getEntries: () => (settingsStore ? settingsStore.get().termCorrections : []) },
  // #252: the transcription input language, same fresh read.
  language: { get: () => (settingsStore ? settingsStore.get().inputLanguage : "en") },
  postProcess: postProcessHook,
  onDiagnostic: recordDictationDiagnostic,
});

// #17: voice editing shares the push-to-talk hotkey. If text is selected
// when the key goes down, the recording is an editing command rather than
// dictation, and goes here instead of dictationIntake.
const voiceEditIntake = createVoiceEditIntake({
  transcription,
  delivery: accessibilityHelper,
  // #374: "copy that" writes the selection here instead of injecting.
  // #378: "paste over this" reads from here and delivers it over the selection.
  clipboard: {
    writeText: (text) => clipboard.writeText(text),
    readText: () => clipboard.readText(),
  },
  onDiagnostic: (name, value) => console.log(`[voice-edit] ${name}: ${JSON.stringify(value)}`),
});

// #253: drop-a-file transcription, a second entry point onto the same
// resident transcription-helper. See fileTranscriptionQueue.js for why a
// long file job can transiently delay a concurrent live dictation - a
// known tradeoff, not something worked around here.
const fileTranscriptionQueue = createFileTranscriptionQueue({
  transcription,
  language: { get: () => (settingsStore ? settingsStore.get().inputLanguage : "en") },
  onChange: (jobs) => {
    if (win && !win.isDestroyed()) win.webContents.send("file-transcription:queue", jobs);
  },
});

// A selection longer than this is almost never a deliberate edit target,
// and reading a huge AX value at key-down is exactly the case the
// injection engine's own max-chars guard exists to avoid.
const VOICE_EDIT_MAX_CHARS = 5000;

// Set at key-down (the async selection read), consumed at recording-complete.
let pendingSelectionRead = null;
// #355: which app was frontmost when the key went down, read the same way
// (async, never delays recording). dictationIntake compares this against
// the app it finds frontmost once the transcript is ready, and holds
// rather than deliver into a different app than the one dictation started
// in - a keystroke or paste can be destructive there even when the words
// themselves are innocent.
let pendingFrontmostAtRecordStart = null;

// The desktop window is only ever opened from an explicit user action -
// the tray item, a Dock-icon click (the `activate` handler), a second
// launch attempt, or first run. NOTHING in the dictation pipeline
// (dictationCoordinator, transcribeAndPrint, any capture/hotkey callback)
// may call this, win.show(), win.focus() or app.focus(): raising or
// focusing the window mid-dictation would steal focus from the app the
// user is dictating into. See issue #208 and AGENTS.md.
function createWindow() {
  if (win && !win.isDestroyed()) {
    win.show();
    win.focus();
    return;
  }
  // A destroyed-but-not-yet-nulled win (e.g. a renderer crash that doesn't
  // go through the normal "closed" event - see #423) would otherwise make
  // win.show() throw here, silently swallowing every future tray click,
  // Dock click, or second-launch attempt until the app is restarted.
  win = null;

  const display = screen.getPrimaryDisplay();
  const saved = settingsStore ? settingsStore.get().windowBounds : null;
  const bounds = sanitizeWindowBounds(saved, display.workArea);

  win = new BrowserWindow({
    ...bounds,
    minWidth: WINDOW_STATE_DEFAULTS.minWidth,
    minHeight: WINDOW_STATE_DEFAULTS.minHeight,
    show: false,
    // Traffic lights inset into a full-height content view - the shell
    // paints its own toolbar strip behind them (issue #211).
    titleBarStyle: "hiddenInset",
    title: "OpenStream",
    // #350 (Liquid): the window sits on a native vibrancy material so the
    // desktop shows through the near-clear panels. "under-window" is the
    // dark, desaturated background material and reads as flat blue-grey
    // under the Liquid film; "hud" is more translucent and picks up more
    // colour, closer to the clear look. The window background MUST be
    // transparent or the opaque fill paints over the material. Reduce
    // Transparency flattens it; the index.css media query is the fallback.
    vibrancy: "hud",
    visualEffectState: "active",
    backgroundColor: "#00000000",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  hardenWindow(win.webContents);

  if (isDev) {
    win.loadURL("http://localhost:5173");
  } else {
    win.loadFile(path.join(__dirname, "..", "dist", "index.html"));
  }

  win.once("ready-to-show", () => win.show());

  // Remember size and position, debounced so a drag doesn't hammer the
  // settings file. Not saved while maximised/minimised - getBounds()
  // would record the wrong rectangle.
  const persistBounds = () => {
    if (!win || win.isDestroyed() || win.isMinimized() || win.isMaximized()) return;
    if (settingsStore) settingsStore.setWindowBounds(win.getBounds());
  };
  let boundsTimer = null;
  const scheduleBoundsPersist = () => {
    clearTimeout(boundsTimer);
    boundsTimer = setTimeout(persistBounds, 400);
  };
  win.on("resize", scheduleBoundsPersist);
  win.on("move", scheduleBoundsPersist);

  win.on("close", () => {
    clearTimeout(boundsTimer);
    persistBounds();
  });
  const windowContents = win.webContents;
  win.on("closed", () => {
    if (shortcutCaptureSender === windowContents) {
      shortcutCaptureSender = null;
      fnShortcutCapture.stop();
    }
    // Reading win.webContents here throws "Object has been destroyed" - the
    // window is already gone by "closed". createWindow() only ever has one
    // win at a time and nothing else reassigns it, so just clear it.
    win = null;
  });
}

// Opens the window and asks the renderer to show a particular page. The
// navigate message is sent once the page is loaded, and the shell also
// re-reads it on mount, so this works whether the window already existed
// or was just created.
function openWindowTo(page) {
  const wasOpen = Boolean(win);
  createWindow();
  if (!win) return;
  if (wasOpen && win.webContents) {
    win.webContents.send("navigate", page);
  } else {
    win.webContents.once("did-finish-load", () => win.webContents.send("navigate", page));
  }
}

// #249: model-download progress for the Setup screen. Latched so the
// window can re-read the last value when it (or the page) mounts mid-run.
let lastSetupProgress = null;
function sendSetupProgress(progress) {
  lastSetupProgress = progress;
  if (win && !win.isDestroyed()) {
    if (win.webContents.isLoading()) {
      win.webContents.once("did-finish-load", () => win.webContents.send("setup-progress", progress));
    } else {
      win.webContents.send("setup-progress", progress);
    }
  }
}

// The hotkey arms only once both the capture window is ready and the model
// weights are in place.
function maybeStartHotkey() {
  if (hotkeyStarted || !captureReady || !modelsReady || !pushToTalkShortcut) return;
  hotkeyStarted = true;
  void pushToTalkShortcut.start().catch((error) => {
    console.error("[hotkey-helper] active shortcut could not start:", error.message);
  });
}

// A regular Dock app has a menu bar (issue #209). It's also what makes
// Cmd-C / Cmd-V / Cmd-A work in the window's text fields - those only
// fire on macOS when the application menu carries the matching roles.
// App + Edit + Window, no File menu (there are no documents).
function createApplicationMenu() {
  app.setAboutPanelOptions({
    applicationName: "OpenStream",
    applicationVersion: app.getVersion(),
    // #288: "Beta release" sits on the copyright line, right under the
    // version - the version metadata itself is left untouched.
    copyright: "Beta release. Local-first voice dictation. MIT (app) / Apache-2.0 (models). No telemetry.",
  });

  const template = [
    {
      label: "OpenStream",
      submenu: [
        { role: "about" },
        { type: "separator" },
        { label: "Settings…", accelerator: "CmdOrCtrl+,", click: () => openWindowTo("settings") },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: "Window",
      submenu: [{ role: "minimize" }, { role: "zoom" }, { role: "close" }],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// #137: capture.js waits for this before it opens the microphone at all -
// see its onSetDevice comment. Pushed once right after load (the renderer's
// deterministic start signal), then again on every settings change so a
// device picked mid-session takes effect without an app restart.
function pushMicrophoneDevice() {
  if (!captureWin || captureWin.isDestroyed()) return;
  captureWin.webContents.send("set-device", settingsStore ? settingsStore.get().microphoneDeviceId : null);
}

function createCaptureWindow() {
  captureWin = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "capture", "capturePreload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  hardenWindow(captureWin.webContents);
  captureWin.webContents.once("did-finish-load", pushMicrophoneDevice);
  captureWin.loadFile(path.join(__dirname, "capture", "captureWindow.html"));
  if (settingsStore) settingsStore.onChange(pushMicrophoneDevice);
}

// The resting size for the recording/idle waveform - named so
// hideHeldResult() below can't drift from createOverlayWindow's initial
// size the way it did once already (merge artifact: it briefly resized
// back to the pre-redesign 180x52 instead of this).
const OVERLAY_RESTING_SIZE = [244, 50];

function createOverlayWindow() {
  overlayWin = new BrowserWindow({
    width: OVERLAY_RESTING_SIZE[0],
    height: OVERLAY_RESTING_SIZE[1],
    show: false,
    frame: false,
    transparent: true,
    // #300: the blue-glass overlay sits on a native macOS vibrancy
    // material. "hud" is the floating-panel material; visualEffectState
    // "active" keeps it bright even though the window is only ever shown
    // via showInactive(). Rounded corners + a native shadow so it reads as
    // a real glass panel; overlay.css matches the panel radius.
    vibrancy: "hud",
    visualEffectState: "active",
    roundedCorners: true,
    hasShadow: true,
    resizable: false,
    focusable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    webPreferences: {
      preload: path.join(__dirname, "overlay", "overlayPreload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  overlayWin.setIgnoreMouseEvents(true);
  overlayWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  // Reapplied after the native window exists - on a frameless + transparent
  // window the constructor pairing has been unreliable on some
  // Electron/macOS combinations.
  overlayWin.setVibrancy("hud");
  hardenWindow(overlayWin.webContents);
  overlayWin.loadFile(path.join(__dirname, "overlay", "overlay.html"));
}

function showHeldResult(text) {
  if (!overlayWin || overlayWin.isDestroyed()) return;
  overlayWin.setFocusable(true);
  overlayWin.setIgnoreMouseEvents(false);
  overlayWin.setSize(432, 264, true);
  overlayWin.webContents.send("held-result", text);
  overlayWin.showInactive();
}

function hideHeldResult() {
  if (!overlayWin || overlayWin.isDestroyed()) return;
  overlayWin.hide();
  overlayWin.setIgnoreMouseEvents(true);
  overlayWin.setFocusable(false);
  overlayWin.setSize(...OVERLAY_RESTING_SIZE, false);
}

const heldResultController = createHeldResultController({
  showHeldResult,
  hideHeldResult,
  writeClipboard: (text) => clipboard.writeText(text),
});

// #17: fired on push-to-talk key-down. Kicks off the async selection read
// so recording-complete can tell a voice edit from a dictation - a slow or
// failed read just means "ordinary dictation" and must never delay
// recording, so this is deliberately not awaited here.
function beginPushToTalk() {
  // #257: a key-down means the user is back. Reload the servers first if
  // they were parked, then restart the idle countdown.
  if (idleUnloader) idleUnloader.noteActivity();
  pendingSelectionRead = accessibilityHelper.getSelection().catch(() => null);
  // #355: same treatment as the selection read - async, never delays
  // recording, and just gives dictation a "before" snapshot to compare
  // against once the transcript is ready.
  pendingFrontmostAtRecordStart = accessibilityHelper
    .getFocusContext()
    .then((context) => context.bundleId)
    .catch(() => null);
  pushToTalkCoordinator.keyDown();
}

async function handleCompletedRecording(wavBuffer, timing) {
  const selectionRead = pendingSelectionRead;
  pendingSelectionRead = null;
  const selection = selectionRead ? await selectionRead : null;

  const frontmostRead = pendingFrontmostAtRecordStart;
  pendingFrontmostAtRecordStart = null;
  const recordStartBundleId = frontmostRead ? await frontmostRead : null;

  try {
    if (selection && selection.text.length > 0 && selection.text.length <= VOICE_EDIT_MAX_CHARS) {
      showVoiceEditWorking();
      return await applyVoiceEdit(wavBuffer, selection, timing);
    }
    return await transcribeAndPrint(wavBuffer, timing, recordStartBundleId);
  } finally {
    // #257: dictation is done - restart the idle countdown from now, not
    // from when the key went down.
    if (idleUnloader) idleUnloader.noteActivity();
  }
}

function showVoiceEditWorking() {
  setTrayState("transcribing");
  notifyWindowState("editing");
  if (!overlayWin || overlayWin.isDestroyed()) return;
  positionOverlay();
  overlayWin.webContents.send("dictation-state", "editing");
  overlayWin.showInactive();
}

function showVoiceEditMessage(text) {
  setTrayState("idle");
  if (!overlayWin || overlayWin.isDestroyed()) return;
  overlayWin.webContents.send("voice-edit-message", text);
  overlayWin.showInactive();
  setTimeout(() => setUserVisibleState("idle"), 2000);
}

async function applyVoiceEdit(wavBuffer, selection, timing) {
  let result;
  try {
    result = await voiceEditIntake.complete(wavBuffer, {
      selection: selection.text,
      focusContext: selection.focusContext,
    });
  } catch (error) {
    console.error("[voice-edit] unexpected intake failure:", error);
    setUserVisibleState("idle");
    return;
  }

  if (result.status === "delivered") {
    console.log(`[voice-edit] ${result.commandId}: ${JSON.stringify(result.text)}`);
    if (Number.isFinite(timing?.releasedAtMs)) {
      console.log(`[voice-edit] release-to-insertion: ${(performance.now() - timing.releasedAtMs).toFixed(1)}ms`);
    }
    if (soundCuesEnabled()) soundCues.textDelivered();
    setUserVisibleState("idle");
  } else if (result.status === "copied") {
    console.log(`[voice-edit] copied ${result.text.length} characters to the clipboard`);
    showVoiceEditMessage("Copied");
  } else if (result.status === "info") {
    // #378: nothing to paste over the selection, or the clipboard was too big.
    console.log(`[voice-edit] ${result.message}`);
    showVoiceEditMessage(result.message);
  } else if (result.status === "held") {
    console.log(`[voice-edit] held: ${result.reason}`);
    if (soundCuesEnabled()) soundCues.dictationHeld();
    setUserVisibleState("held", { text: result.text, reason: result.reason });
  } else if (result.status === "unrecognised") {
    console.log(`[voice-edit] command not recognised: ${JSON.stringify(result.command)}`);
    showVoiceEditMessage("Command not recognised");
  } else if (result.status === "declined") {
    console.log(`[voice-edit] ${result.commandId} declined: ${result.reason}`);
    showVoiceEditMessage(result.reason);
  } else if (result.status === "failed") {
    console.error(`[voice-edit] ${result.stage} failed: ${result.reason}`);
    setUserVisibleState("idle");
  } else {
    console.log("[voice-edit] no command captured, skipping");
    setUserVisibleState("idle");
  }
}

// #255: when the option is on, every finished dictation also goes on the
// clipboard, so a paste that doesn't land is still recoverable with Cmd+V.
// Runs after delivery, so it deliberately overwrites the clipboard the
// injection engine may have borrowed and restored.
function maybeCopyTranscript(text) {
  if (!text || !settingsStore || !settingsStore.get().copyTranscriptToClipboard) return;
  try {
    clipboard.writeText(text);
    console.log("[dictation] transcript copied to the clipboard");
  } catch (error) {
    console.error("[dictation] could not copy the transcript:", error);
  }
}

async function transcribeAndPrint(wavBuffer, timing, recordStartBundleId) {
  lastDictationBundleId = null;
  let result;
  try {
    result = await dictationIntake.complete(wavBuffer, recordStartBundleId);
  } catch (error) {
    console.error("[dictation] unexpected intake failure:", error);
    setUserVisibleState("idle");
    return;
  }

  // #227: one greppable line per dictation, so a single failed attempt on a
  // real Mac names the stage that failed without piecing the diagnostics
  // together by hand.
  const summary = [`[dictation] outcome: ${result.status}`];
  if (result.stage) summary.push(`stage=${result.stage}`);
  if (result.reason) summary.push(`reason=${JSON.stringify(result.reason)}`);
  console.log(summary.join(" "));

  if (result.status === "delivered") {
    // #433: a dictation into a role-confirmed AXSecureTextField (a password
    // field) never gets its words logged, copied, or written to the
    // recording-history file - only the fact that it happened. Delivery
    // itself is unaffected; this is purely about what gets persisted.
    if (result.isSecure) {
      console.log("[dictation] delivered into a secure field - not logged, not copied, not recorded to history");
    } else {
      console.log(`[dictation] ${result.text}`);
      maybeCopyTranscript(result.text);
      recordingHistoryStore?.record({ text: result.text, delivered: true, bundleId: lastDictationBundleId });
    }
    console.log("[dictation] inserted through accessibility");
    if (soundCuesEnabled()) soundCues.textDelivered();
    if (Number.isFinite(timing?.releasedAtMs)) {
      const latencyMs = performance.now() - timing.releasedAtMs;
      const budgetResult = latencyMs < 1000 ? "within" : "over";
      console.log(`[dictation] release-to-insertion: ${latencyMs.toFixed(1)}ms (${budgetResult} 1000ms budget)`);
    }
    setUserVisibleState("idle");
  } else if (result.status === "pasted") {
    // #375: a spoken "paste" - the clipboard is now at the cursor.
    console.log(`[dictation] pasted ${result.text.length} characters from the clipboard`);
    showVoiceEditMessage("Pasted");
  } else if (result.status === "info") {
    // #375: nothing to paste, or the clipboard was too large.
    console.log(`[dictation] ${result.message}`);
    showVoiceEditMessage(result.message);
  } else if (result.status === "held") {
    console.log(`[dictation] injection held: ${result.reason}`);
    // #433: same secure-field carve-out as the delivered branch above - the
    // overlay still shows the held text so the user can recover it manually
    // (that's the whole point of a Held result), but it's not additionally
    // copied to the clipboard or written to the history file.
    if (!result.isSecure) {
      maybeCopyTranscript(result.text);
      recordingHistoryStore?.record({
        text: result.text,
        delivered: false,
        bundleId: lastDictationBundleId,
        reason: result.reason,
      });
    }
    if (soundCuesEnabled()) soundCues.dictationHeld();
    setUserVisibleState("held", { text: result.text, reason: result.reason });
  } else if (result.status === "failed") {
    console.error(`[dictation] ${result.stage} failed: ${result.reason}`);
    // #254: don't drop to idle in silence - a failed transcription looks
    // exactly like a dead hotkey otherwise. Say which stage broke.
    // #421: the one transcription failure with a genuinely different,
    // actionable cause - a file transcription tying up the resident model -
    // gets its own message rather than the generic one.
    const busyWithFile = typeof result.reason === "string" && result.reason.includes("busy transcribing a file");
    showVoiceEditMessage(
      busyWithFile
        ? "A file’s still transcribing — try again in a moment"
        : result.stage === "transcription"
          ? "Couldn’t transcribe that"
          : "That didn’t go through",
    );
  } else if (result.status === "no-speech") {
    console.log("[dictation] (no speech detected)");
    setUserVisibleState("idle");
  } else if (result.status === "empty") {
    console.log("[dictation] no audio captured, skipping");
    setUserVisibleState("idle");
  }
}

// #134: Escape aborts a recording in progress. Registered only while
// recording (a few seconds), so it isn't hijacking Escape from the app
// the user is dictating into the rest of the time - and during a
// dictation, an Escape press means "cancel this", not something in that
// app the user is deliberately not touching.
function armCancelShortcut() {
  const registered = globalShortcut.register("Escape", () => pushToTalkCoordinator.cancel());
  if (!registered) console.error("[dictation] couldn't register Escape to cancel - Escape won't abort a recording");
}
function disarmCancelShortcut() {
  globalShortcut.unregister("Escape");
}

const pushToTalkCoordinator = createPushToTalkCoordinator({
  startCapture() {
    if (!captureWin) return;
    captureWin.webContents.send("start-recording");
    armCancelShortcut();
    // #265: fire-and-forget - the osascript round-trip must not delay the
    // recording, and a slow pause just means the first fraction of a second
    // still has music in it.
    if (settingsStore && settingsStore.get().pauseMediaWhileRecording) {
      void mediaPause.pauseForRecording();
    }
    if (soundCuesEnabled()) soundCues.recordingStarted();
    console.log("[dictation] recording - release the hotkey to stop, Escape to cancel");
  },
  stopCapture(timing) {
    disarmCancelShortcut();
    void mediaPause.resumeAfterRecording();
    if (!captureWin) return;
    captureWin.webContents.send("stop-recording", timing);
  },
  cancelCapture() {
    disarmCancelShortcut();
    void mediaPause.resumeAfterRecording();
    if (captureWin) captureWin.webContents.send("cancel-recording");
    console.log("[dictation] cancelled");
  },
  setUserVisibleState,
  onStuckRecording() {
    // See #140/pushToTalkCoordinator.js: this fires only when keyUp never
    // arrived for a whole recording. Previously that left `recording` stuck
    // true forever with no signal at all - every press after it silently
    // did nothing. Logging it is the diagnostic #140 needs to confirm
    // whether this is what's actually happening in the field.
    console.error("[dictation] keyUp never arrived - force-stopped after the safety timeout (see #140)");
  },
});

function loadTrayIcons() {
  trayIcons = {};
  for (const [state, file] of Object.entries(TRAY_ICON_FILES)) {
    trayIcons[state] = nativeImage.createFromPath(path.join(__dirname, "icons", file));
  }
}

let permissionsBlocked = false;
// #254: the roles (transcription / rewrite) whose server is crash-looping.
const failedModels = new Set();

function setTrayState(state) {
  if (!trayIcons[state]) {
    throw new Error(`Unknown tray state: ${state}`);
  }
  trayState = state;
  tray.setImage(trayIcons[state]);
  const base = state === "idle" ? "OpenStream" : `OpenStream — ${state}`;
  const note = permissionsBlocked
    ? " (permissions needed)"
    : failedModels.size > 0
      ? " (model not running)"
      : "";
  tray.setToolTip(`${base}${note}`);
}

// #47: reflected in the tray tooltip so a degraded app is visible without
// the window open. No separate warning icon yet.
function updateTrayForPermissions(verdict) {
  permissionsBlocked = !verdict.ok;
  if (tray) setTrayState(trayState);
}

// #254: a model server entering / leaving its crash-looped state. Update the
// tray, and push a health refresh to the window so the System panel reacts
// immediately rather than on its next poll.
function reflectModelStatus(role, status) {
  if (status === "failed") failedModels.add(role);
  else failedModels.delete(role);
  console.error(`[${role} model] status: ${status}`);
  if (tray) setTrayState(trayState);
  if (win && !win.isDestroyed()) win.webContents.send("health-changed");
  if (status === "failed") openWindowTo("home");
}

// Positioned fresh on every show, not once at creation, so it follows
// whichever display the user is actually on - #116. Bottom-centre by
// default (where macOS's own dictation HUD sits), or the edge / corner the
// user picked in Settings (#256).
function positionOverlay() {
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const [width, height] = overlayWin.getSize();
  const position = settingsStore ? settingsStore.get().overlayPosition : undefined;
  const { x, y } = computeOverlayPosition(display.workArea, width, height, position);
  overlayWin.setPosition(x, y);
}

// The desktop window's Home page reflects live dictation activity. It only
// needs the coarse state - recording / transcribing / idle - not the
// overlay's fuller vocabulary ("editing", "held").
function notifyWindowState(rawState) {
  if (!win || win.isDestroyed()) return;
  const state =
    rawState === "recording"
      ? "recording"
      : rawState === "transcribing" || rawState === "editing"
        ? "transcribing"
        : "idle";
  win.webContents.send("dictation-state", state);
}

function setUserVisibleState(state, details) {
  notifyWindowState(state);
  if (state === "held") {
    setTrayState("idle");
    heldResultController.hold(details.text);
    return;
  }

  setTrayState(state);
  if (!overlayWin || overlayWin.isDestroyed()) return;

  if (state === "recording") {
    heldResultController.dismiss();
    positionOverlay();
  }
  overlayWin.webContents.send("dictation-state", state);
  if (state === "recording") {
    overlayWin.showInactive();
  } else {
    overlayWin.hide();
  }
}

// #403: a short curated list for the tray, not all 28 - this is a quick
// switch for someone who changes language mid-session more often than
// they'd open Settings for, not a replacement for the full picker there.
const TRAY_QUICK_LANGUAGES = ["auto", "en", "es", "fr", "de"];

function buildTrayMenuTemplate() {
  const currentLanguage = settingsStore ? settingsStore.get().inputLanguage : "en";
  const languageSubmenu = [
    ...TRAY_QUICK_LANGUAGES.map((code) => ({
      label: code === "auto" ? "Auto" : LANGUAGE_NAMES[code],
      type: "radio",
      checked: currentLanguage === code,
      click: () => {
        if (settingsStore) settingsStore.setInputLanguage(code);
      },
    })),
    { type: "separator" },
    { label: "More…", click: () => openWindowTo("settings") },
  ];

  const menuTemplate = [
    { label: "Open Window", click: createWindow },
    { label: "Dictation Language", submenu: languageSubmenu },
    { type: "separator" },
  ];

  if (isDev) {
    menuTemplate.push(
      {
        label: "Debug: tray state",
        submenu: Object.keys(TRAY_ICON_FILES).map((state) => ({
          label: state,
          click: () => setTrayState(state),
        })),
      },
      { type: "separator" }
    );
  }

  menuTemplate.push({ label: "Quit OpenStream", click: () => app.quit() });
  return menuTemplate;
}

// Rebuilt (not just re-shown) on every settings change, not only a language
// switch from the tray itself - the radio item has to track a change made
// from the Settings window too, and rebuilding the whole menu is the only
// way Electron offers to update it.
function updateTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate(buildTrayMenuTemplate()));
}

function createTray() {
  loadTrayIcons();
  tray = new Tray(trayIcons.idle);
  setTrayState("idle");
  updateTrayMenu();
  if (settingsStore) settingsStore.onChange(updateTrayMenu);
}

function isCaptureSender(event) {
  return captureWin && !captureWin.isDestroyed() && event.sender === captureWin.webContents;
}

ipcMain.on("capture-ready", (event) => {
  if (!isCaptureSender(event)) return;
  captureReady = true;
  maybeStartHotkey();
});

ipcMain.on("recording-complete", (event, arrayBuffer, timing) => {
  if (!isCaptureSender(event)) return;
  void handleCompletedRecording(Buffer.from(arrayBuffer), timing);
});

ipcMain.on("sound-level", (event, level) => {
  if (!isCaptureSender(event) || !overlayWin || overlayWin.isDestroyed()) return;
  const normalizedLevel = Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : 0;
  overlayWin.webContents.send("sound-level", normalizedLevel);
});

function isOverlaySender(event) {
  return overlayWin && !overlayWin.isDestroyed() && event.sender === overlayWin.webContents;
}

ipcMain.on("copy-held-result", (event) => {
  if (!isOverlaySender(event) || !heldResultController.copy()) return;
  overlayWin.webContents.send("held-result-copied");
});

ipcMain.on("dismiss-held-result", (event) => {
  if (!isOverlaySender(event)) return;
  heldResultController.dismiss();
});

ipcMain.on("recording-error", (event, message) => {
  if (!isCaptureSender(event)) return;
  console.error("[dictation] capture failed:", message);
  setUserVisibleState("idle");
});

ipcMain.handle("settings:get", () => settingsStore.get());

// Is an HTTP server answering on this URL at all? Any response - even a
// 404 - means the process is up and listening; a connection error or
// timeout means it's still loading its shaders (cold start is 15-20s -
// see docs/progress). Used only for the Home page's status section.
function probeHttp(url, timeoutMs = 800) {
  return new Promise((resolve) => {
    const request = http.get(url, (response) => {
      response.resume();
      resolve(true);
    });
    request.setTimeout(timeoutMs, () => request.destroy());
    request.on("error", () => resolve(false));
  });
}

// Just the launch-at-login toggle. The broader startup behaviour (issue
// #135) - whether the window shows, notifications - is out of scope here.
ipcMain.handle("app:get-login-item", () => app.getLoginItemSettings().openAtLogin);
ipcMain.handle("app:set-login-item", (event, enabled) => {
  // openAsHidden: a login launch should start silently in the tray, not
  // throw the window up - it's a background dictation tool (#135).
  app.setLoginItemSettings({ openAtLogin: Boolean(enabled), openAsHidden: Boolean(enabled) });
  return app.getLoginItemSettings().openAtLogin;
});

// #47: the permission verdict. Accessibility + Input Monitoring come from
// the accessibility helper (which sees the grant as the Electron host that
// owns it does); Microphone from Electron. A helper that can't answer
// leaves those two "unknown", which `evaluatePermissions` treats as
// blocking - we can't confirm push-to-talk will work.
async function checkPermissions() {
  const fromHelper = await accessibilityHelper.getPermissions();
  return evaluatePermissions({
    accessibility: fromHelper ? fromHelper.accessibility : false,
    inputMonitoring: fromHelper ? fromHelper.inputMonitoring : "unknown",
    microphone: systemPreferences.getMediaAccessStatus("microphone"),
  });
}

ipcMain.handle("app:check-permissions", checkPermissions);

ipcMain.handle("app:open-privacy-settings", (event, key) => {
  const url = SETTINGS_URLS[key];
  if (url) shell.openExternal(url);
});

// #254: a crash-looping server is "failed", not perpetually "starting" -
// readiness (is it up?) and supervisor status (is it giving up?) together
// decide what the user is told.
function modelHealth(ready, status) {
  if (ready) return "ready";
  return status === "failed" ? "failed" : "starting";
}

ipcMain.handle("app:get-health", async () => {
  const [transcription, rewrite, permissions] = await Promise.all([
    transcriptionHelper.isReady(),
    probeHttp(rewriteModelServer.healthUrl()),
    checkPermissions(),
  ]);
  // #257: parked servers aren't "starting" - they won't start until the
  // next dictation, and saying so avoids a panel stuck on "Starting…".
  const asleep = Boolean(idleUnloader && idleUnloader.isUnloaded());
  return {
    permissions: permissions.grants,
    transcriptionModel: asleep ? "asleep" : modelHealth(transcription, transcriptionHelper.status()),
    rewriteModel: asleep ? "asleep" : modelHealth(rewrite, rewriteModelServer.status()),
  };
});

// #138: raw data for the Settings "Copy diagnostics" action - formatting
// into pasteable text happens in the renderer (DiagnosticsSection.tsx),
// same split as History's own retentionSummary().
ipcMain.handle("app:get-diagnostics", () => ({
  appVersion: app.getVersion(),
  platform: process.platform,
  arch: process.arch,
  osRelease: os.release(),
  electronVersion: process.versions.electron,
  nodeVersion: process.versions.node,
  crashLog: getCrashLogStore().list(),
}));

ipcMain.handle("app:copy-diagnostics", (event, text) => {
  if (typeof text !== "string" || !text) return false;
  clipboard.writeText(text);
  return true;
});

ipcMain.handle("app:clear-crash-log", () => getCrashLogStore().clear());

ipcMain.handle("app:restart-model", (event, role) => {
  // #254: the "Restart" affordance on the Home System panel.
  if (role === "transcription") transcriptionHelper.restart();
  else if (role === "rewrite") rewriteModelServer.restart();
  else return { ok: false };
  console.log(`[${role} model] restart requested by the user`);
  return { ok: true };
});

ipcMain.handle("settings:start-shortcut-capture", (event) => {
  if (!win || win.isDestroyed() || event.sender !== win.webContents) return false;
  shortcutCaptureSender = event.sender;
  void fnShortcutCapture.start();
  return true;
});

ipcMain.handle("settings:stop-shortcut-capture", (event) => {
  if (shortcutCaptureSender !== event.sender) return false;
  shortcutCaptureSender = null;
  fnShortcutCapture.stop();
  return true;
});

ipcMain.handle("settings:set-shortcut", (event, shortcut) => {
  if (!pushToTalkShortcut) {
    return {
      ok: false,
      kind: "internal-failure",
      message: "Unable to change the Push-to-talk shortcut.",
    };
  }
  return pushToTalkShortcut.replace(shortcut);
});

ipcMain.handle("settings:set-break-safe-apps", (event, apps) => {
  // Same shape as settings:set-shortcut: setBreakSafeApps validates and
  // throws on anything malformed, so a bad renderer-side edit can't corrupt
  // the deny-by-default allow-list breakSafety.js enforces.
  const settings = settingsStore.setBreakSafeApps(apps);
  setBreakSafeApplications(settings.breakSafeApps);
  return settings;
});

ipcMain.handle("app:get-setup-progress", () => lastSetupProgress);
ipcMain.handle("app:retry-model-download", () => {
  retryModelDownload();
});

ipcMain.handle("settings:set-term-corrections", (event, entries) => {
  // #321: setTermCorrections validates and throws on anything malformed, the
  // same shape as settings:set-break-safe-apps, so a bad renderer edit can't
  // write a corrupt table that cleanup() would then choke on.
  return settingsStore.setTermCorrections(entries);
});

ipcMain.handle("settings:reset-break-safe-apps", () => {
  const settings = settingsStore.setBreakSafeApps([...DEFAULT_BREAK_SAFE_BUNDLE_IDS]);
  setBreakSafeApplications(settings.breakSafeApps);
  return settings;
});

ipcMain.handle("settings:set-copy-transcript", (event, enabled) => {
  // #255: validated in the store, same as the other setters.
  return settingsStore.setCopyTranscriptToClipboard(enabled);
});

ipcMain.handle("settings:set-idle-unload-minutes", (event, minutes) => {
  // #257: the store validates; the unloader re-arms with the new timeout.
  const settings = settingsStore.setIdleUnloadMinutes(minutes);
  if (idleUnloader) idleUnloader.setIdleMs(settings.idleUnloadMinutes * 60_000);
  return settings;
});

ipcMain.handle("settings:set-pause-media", (event, enabled) => {
  // #265: validated in the store, same as the other toggles.
  return settingsStore.setPauseMediaWhileRecording(enabled);
});

ipcMain.handle("settings:set-sound-cues", (event, enabled) => {
  // #256: validated in the store, same as the other toggles.
  return settingsStore.setSoundCues(enabled);
});

ipcMain.handle("settings:set-overlay-position", (event, position) => {
  // #256: the store validates against OVERLAY_POSITIONS.
  const settings = settingsStore.setOverlayPosition(position);
  // Move it now if it happens to be on screen, so the choice is visible
  // without waiting for the next recording.
  if (overlayWin && !overlayWin.isDestroyed() && overlayWin.isVisible()) positionOverlay();
  return settings;
});

ipcMain.handle("settings:set-input-language", (event, language) => {
  // #252: the store validates against the supported code list.
  return settingsStore.setInputLanguage(language);
});

ipcMain.handle("settings:set-microphone-device", (event, deviceId) => {
  // #137: the store validates; pushMicrophoneDevice (subscribed to
  // settingsStore.onChange in createCaptureWindow) picks the change up and
  // tells the capture window.
  return settingsStore.setMicrophoneDeviceId(deviceId);
});

ipcMain.handle("settings:set-history-retention-days", (event, days) => {
  // #264: the store validates; recordingHistoryStore reads this fresh on
  // its next write or read, no extra wiring needed here.
  return settingsStore.setHistoryRetentionDays(days);
});

ipcMain.handle("settings:set-history-max-entries", (event, count) => {
  return settingsStore.setHistoryMaxEntries(count);
});

// #259: clears the hook when passed null; picking a new script goes through
// settings:pick-post-process-script instead, which sets it in one round trip.
ipcMain.handle("settings:set-post-process-script", (event, scriptPath) => {
  return settingsStore.setPostProcessScriptPath(scriptPath);
});

ipcMain.handle("settings:pick-post-process-script", async () => {
  if (!win) return null;
  const result = await dialog.showOpenDialog(win, {
    properties: ["openFile"],
    message: "Choose a script to run the finished text through before it's delivered",
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return settingsStore.setPostProcessScriptPath(result.filePaths[0]);
});

// #253: drop-a-file transcription. addFiles is idempotent-safe to call with
// whatever the renderer resolved from a drop or the file picker below - a
// non-string/empty entry is silently skipped by the queue, not an error.
ipcMain.handle("file-transcription:add", (event, filePaths) => {
  return fileTranscriptionQueue.addFiles(Array.isArray(filePaths) ? filePaths : []);
});

ipcMain.handle("file-transcription:choose-files", async () => {
  if (!win) return [];
  const result = await dialog.showOpenDialog(win, {
    properties: ["openFile", "multiSelections"],
    filters: [
      { name: "Audio", extensions: ["wav", "aiff", "aif", "caf", "m4a", "mp4", "mp3", "aac", "flac"] },
      { name: "All Files", extensions: ["*"] },
    ],
  });
  if (result.canceled) return [];
  return fileTranscriptionQueue.addFiles(result.filePaths);
});

ipcMain.handle("file-transcription:get-queue", () => fileTranscriptionQueue.getJobs());
ipcMain.handle("file-transcription:retry", (event, id) => fileTranscriptionQueue.retry(id));
ipcMain.handle("file-transcription:remove", (event, id) => fileTranscriptionQueue.remove(id));
ipcMain.handle("file-transcription:clear-finished", () => fileTranscriptionQueue.clearFinished());

ipcMain.handle("file-transcription:copy", (event, id) => {
  const job = fileTranscriptionQueue.getJobs().find((candidate) => candidate.id === id);
  if (!job || typeof job.text !== "string") return { ok: false, reason: "no transcript to copy" };
  clipboard.writeText(job.text);
  return { ok: true };
});

// #253: "save alongside the file" - same directory, same name, .txt
// extension. An explicit user action (they clicked Save), so a repeat
// click overwriting its own earlier save is expected, not guarded against.
ipcMain.handle("file-transcription:save", (event, id) => {
  const job = fileTranscriptionQueue.getJobs().find((candidate) => candidate.id === id);
  if (!job || typeof job.text !== "string") return { ok: false, reason: "no transcript to save" };
  const outPath = path.join(path.dirname(job.path), `${path.basename(job.path, path.extname(job.path))}.txt`);
  try {
    fs.writeFileSync(outPath, job.text, "utf8");
    return { ok: true, path: outPath };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
});

// #19: pick an app from disk instead of hunting down its bundle id by
// hand. Returns { bundleId, name } for the renderer to add, or null if the
// dialog was cancelled; a bundle with no readable identifier rejects.
const bundleIdReader = createBundleIdReader();
ipcMain.handle("settings:pick-break-safe-app", async () => {
  if (!win) return null;
  const result = await dialog.showOpenDialog(win, {
    defaultPath: "/Applications",
    properties: ["openFile"],
    filters: [{ name: "Applications", extensions: ["app"] }],
    message: "Choose an app where a spoken line break should insert a real newline",
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return bundleIdReader.readBundleId(result.filePaths[0]);
});

// #16: setting the path persists it and triggers a rescan in the same
// round trip, so the settings window can show the resulting status (or
// error) without a second call. A failed scan (bad path, not a git repo)
// rejects the promise and leaves both the persisted path and the previous
// cache as they were - see vocabularyCache.js.
ipcMain.handle("settings:set-vocabulary-path", async (event, projectPath) => {
  const settings = settingsStore.setVocabularyProjectPath(projectPath);
  await vocabulary.rescan(settings.vocabularyProjectPath);
  return { settings, status: vocabulary.getStatus() };
});

ipcMain.handle("vocabulary:rescan", async () => {
  await vocabulary.rescan(settingsStore.get().vocabularyProjectPath);
  return vocabulary.getStatus();
});

ipcMain.handle("vocabulary:get-status", () => vocabulary.getStatus());

ipcMain.handle("vocabulary:choose-folder", async () => {
  if (!win) return null;
  const result = await dialog.showOpenDialog(win, { properties: ["openDirectory"] });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

// #136: a lightweight recall log of recent dictations - see
// recordingHistoryStore.js. The renderer gets the initial snapshot via
// get(), then live updates via the "recording-history:changed" push
// (wired in the startup block above, next to where the store is created).
ipcMain.handle("recording-history:get", () => (recordingHistoryStore ? recordingHistoryStore.list() : []));

ipcMain.handle("recording-history:remove", (event, id) => {
  if (!recordingHistoryStore) return [];
  return recordingHistoryStore.remove(id);
});

ipcMain.handle("recording-history:clear", () => {
  if (!recordingHistoryStore) return [];
  return recordingHistoryStore.clear();
});

ipcMain.handle("recording-history:copy", (event, text) => {
  if (typeof text !== "string" || !text) return false;
  clipboard.writeText(text);
  return true;
});

// A second launch attempt hits this instead of silently doing nothing (or
// worse, silently doing everything twice) - bring the settings window
// forward so there's visible proof this instance is the one that's running.
app.on("second-instance", () => {
  createWindow();
});

// Regular Dock app (issue #209): clicking the Dock icon with no window
// open re-creates it. Without this the icon would be inert after the
// user closes the window.
app.on("activate", () => {
  createWindow();
});

app.whenReady().then(() => {
  installContentSecurityPolicy();
  const settingsPath = path.join(app.getPath("userData"), "settings.json");
  // First ever launch (no settings file yet) opens the window so a new
  // user sees the app came up and what the shortcut is. Later launches
  // stay silent in the tray - it's a background tool, not something that
  // should throw a window up every login. See issue #209.
  const isFirstLaunch = !fs.existsSync(settingsPath);
  // #135: a launch triggered by the login item never opens the Home
  // window, even on a first run - the user asked for it to start quietly.
  // A missing permission still surfaces (below) because that's actionable.
  const launchedAtLogin = process.platform === "darwin" && app.getLoginItemSettings().wasOpenedAtLogin;
  // Regular Dock app (issue #209) - no app.dock.hide().
  settingsStore = createSettingsStore({ filePath: settingsPath });
  // #136: same userData directory as settings, its own file. #264: the
  // retention policy is read fresh from settings on every write/read, so a
  // change in Settings takes effect immediately - see recordingHistoryStore.js.
  recordingHistoryStore = createRecordingHistoryStore({
    filePath: path.join(app.getPath("userData"), "recording-history.json"),
    getRetentionPolicy: () => ({
      maxEntries: settingsStore.get().historyMaxEntries,
      retentionDays: settingsStore.get().historyRetentionDays,
    }),
  });
  recordingHistoryStore.onChange((entries) => {
    if (win && !win.isDestroyed()) win.webContents.send("recording-history:changed", entries);
  });
  createApplicationMenu();
  pushToTalkShortcut = createPushToTalkShortcutController({
    settingsStore,
    createHelper: hotkeyHelper.createHotkeyHelper,
    onKeyDown: beginPushToTalk,
    onKeyUp: pushToTalkCoordinator.keyUp,
    onDiagnostic: (message) => console.error(`[hotkey-helper] ${message}`),
  });
  setBreakSafeApplications(settingsStore.get().breakSafeApps);
  // Fire-and-forget: a scan failing here (bad/moved path since last run)
  // must not block startup. It just means vocabulary biasing stays off
  // until the user opens Settings and fixes or re-picks the path.
  const configuredProjectPath = settingsStore.get().vocabularyProjectPath;
  if (configuredProjectPath) {
    vocabulary.rescan(configuredProjectPath).catch((error) => {
      console.error("[vocabulary] initial scan failed:", error.message);
    });
  }
  createTray();
  createCaptureWindow();
  createOverlayWindow();
  accessibilityHelper.start();

  // #47: if a hard grant is missing, the app silently does nothing on every
  // push-to-talk - so open the window on the Permissions view and say so.
  const checkPermissionsAndSurface = () =>
    checkPermissions()
      .then((verdict) => {
        updateTrayForPermissions(verdict);
        if (!verdict.ok) openWindowTo("permissions");
        else if (isFirstLaunch && !launchedAtLogin) createWindow();
      })
      .catch((error) => {
        console.error("[permissions] startup check failed:", error);
        if (isFirstLaunch && !launchedAtLogin) createWindow();
      });

  // #135: the two model servers stay resident for the app's life (#29), so
  // they start here rather than per-dictation. At login, hold them back a
  // few seconds so the ~15-20s Metal warm-up isn't competing with
  // everything else macOS is starting.
  const startModelServers = () => {
    transcriptionHelper.start();
    rewriteModelServer.start();
    // #254: a crash-looping server updates the tray tooltip and nudges the
    // window open, the same way a missing permission does - a dictation tool
    // that silently does nothing is indistinguishable from a broken hotkey.
    transcriptionHelper.onStatusChange((status) => reflectModelStatus("transcription", status));
    rewriteModelServer.onStatusChange((status) => reflectModelStatus("rewrite", status));
  };

  // #257: park the model servers after a long idle, reload on the next
  // dictation. Off unless the user sets a timeout in Settings.
  idleUnloader = createIdleUnloader({
    idleMs: settingsStore.get().idleUnloadMinutes * 60_000,
    onUnload: () => {
      console.log("[models] idle - unloading the model servers to free memory");
      transcriptionHelper.stop();
      rewriteModelServer.stop();
    },
    onReload: () => {
      console.log("[models] reloading the model servers after idle");
      transcriptionHelper.start();
      rewriteModelServer.start();
    },
  });

  // #249: a packaged app ships without the model weights and fetches them
  // on first run. Gate the servers - and the hotkey - on the weights being
  // in place, and show the download on a Setup screen.
  const bringUpModels = async () => {
    try {
      await ensureModels({ onProgress: sendSetupProgress });
      modelsReady = true;
      sendSetupProgress({ phase: "ready" });
      startModelServers();
      maybeStartHotkey();
    } catch (error) {
      console.error("[setup] model download failed:", error.message);
      sendSetupProgress({ phase: "error", message: error.message });
    }
  };
  retryModelDownload = bringUpModels;

  if (modelsMissing()) {
    createWindow();
    openWindowTo("setup");
    bringUpModels().then(checkPermissionsAndSurface);
  } else {
    if (launchedAtLogin) setTimeout(bringUpModels, 3000);
    else bringUpModels();
    checkPermissionsAndSurface();
  }
});

app.on("will-quit", () => {
  globalShortcut.unregisterAll();
  fnShortcutCapture.stop();
  shortcutCaptureSender = null;
  pushToTalkShortcut?.stop();
  idleUnloader?.stop();
  accessibilityHelper.stop();
  transcriptionHelper.stop();
  rewriteModelServer.stop();
});

// Closing the desktop window backgrounds the app - the tray icon, the
// global hotkey and the resident model servers all stay alive. Quit is
// always explicit: Cmd-Q, the App menu, or the tray's "Quit OpenStream".
// See issue #209.
app.on("window-all-closed", (event) => {
  event.preventDefault();
});
