import { useState, useEffect, useRef, useCallback, useMemo, useContext, createContext } from "react";
import { createPortal } from "react-dom";
import { secondsUntilEnd, secondsUntilStart } from "../data/schedules";
import { registerPausable } from "../data/pauseKey";
import { loadStopwatchKeys, saveStopwatchKeys, DEFAULT_STOPWATCH_KEYS, keyOf, keyLabel } from "../data/stopwatchKeys";
import FontSizeAdjuster from "./FontSizeAdjuster";
import { usePeriodFontScale } from "../data/fontScale";
import "./ClockWidget.css";

const MODES = ["Period", "Timer"]; // a pane's default (Teacher View's)

const CLOCK_SETTINGS_KEY = "classboard_clock_settings";

// Each mode's digits are this base size times its own scale, nudged with
// the font size control in its settings panel. The base follows the pane's
// size (container units — .clock-body is the container), whichever of width
// or height runs out first, so the digits grow and shrink as it's resized.
const BASE_FONT_SIZE = "max(1.25rem, min(19cqw, 30cqh))";
// A+ goes well past the size that fits: in a short pane the fitted base is
// small, and the usual 4× limit would barely clear the pane's edges.
const CLOCK_FONT_SCALE_MAX = 12;
// The scales the old fixed S/M/L/XL sizes came to, for carrying a saved
// pick over — and back again for the camera overlay, which still sizes its
// copy of the clock in those buckets.
const LEGACY_FONT_SCALES = { sm: 0.6, md: 1, lg: 1.35, xl: 2 };
function fontSizeKeyForScale(scale) {
  return scale < 0.8 ? "sm" : scale < 1.17 ? "md" : scale < 1.65 ? "lg" : "xl";
}

const DEFAULT_SHOW_SECS = { Period: true, Timer: true, Stopwatch: true };

function loadClockSettings() {
  const defaults = { use24h: true, timerSound: false, showSecsByMode: DEFAULT_SHOW_SECS, showSmallClock: true };
  try {
    const s = JSON.parse(localStorage.getItem(CLOCK_SETTINGS_KEY) || "null");
    if (s) {
      const legacy = LEGACY_FONT_SCALES[s.fontSize] ?? 1;
      return {
        ...defaults, ...s,
        fontScaleByMode: { Period: legacy, Timer: legacy, Stopwatch: legacy, ...s.fontScaleByMode },
      };
    }
  } catch (_) {}
  return { ...defaults, fontScaleByMode: { Period: 1, Timer: 1, Stopwatch: 1 } };
}

function formatStopwatch(ms) {
  return { ...splitSecs(Math.floor(ms / 1000)), hund: pad(Math.floor(ms / 10) % 100) };
}

function saveClockSettings(settings) {
  try { localStorage.setItem(CLOCK_SETTINGS_KEY, JSON.stringify(settings)); } catch (_) {}
}

// The stopwatch's time, kept under a classboard_ key so Export/Import (and
// auto-save) carry it, and a reload picks it back up. A running stopwatch is
// saved by its start time, so it keeps counting across a reload.
const STOPWATCH_KEY = "classboard_stopwatch";

function loadStopwatch() {
  try {
    const s = JSON.parse(localStorage.getItem(STOPWATCH_KEY) || "null");
    if (s && Number.isFinite(s.banked)) {
      const running = !!s.running && Number.isFinite(s.startedAt);
      return { banked: Math.max(0, s.banked), running, startedAt: running ? s.startedAt : 0, dir: s.dir === -1 ? -1 : 1 };
    }
  } catch {
    // Unreadable — start from zero.
  }
  return { banked: 0, running: false, startedAt: 0, dir: 1 };
}

function saveStopwatch(state) {
  try { localStorage.setItem(STOPWATCH_KEY, JSON.stringify(state)); } catch { /* storage full/blocked */ }
}

// The stopwatch's once-a-second tick: short and quiet, on one shared
// AudioContext (browsers cap how many a page may open, and this plays a lot).
let tickCtx = null;
function playTick() {
  try {
    tickCtx ??= new AudioContext();
    if (tickCtx.state === "suspended") tickCtx.resume();
    const t = tickCtx.currentTime;
    const osc  = tickCtx.createOscillator();
    const gain = tickCtx.createGain();
    osc.connect(gain);
    gain.connect(tickCtx.destination);
    osc.frequency.value = 1000;
    gain.gain.setValueAtTime(0.3, t);
    gain.gain.exponentialRampToValueAtTime(0.001, t + 0.08);
    osc.start(t);
    osc.stop(t + 0.08);
  } catch {
    // No audio available — stay silent.
  }
}

function playBeep() {
  try {
    const ctx = new AudioContext();
    const osc  = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.5, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 1.5);
    osc.start();
    osc.stop(ctx.currentTime + 1.5);
  } catch (_) {}
}

function pad(n) { return String(n).padStart(2, "0"); }

function formatSeconds(s) {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${pad(h)}:${pad(m)}:${pad(sec)}`;
  return `${pad(m)}:${pad(sec)}`;
}

// Split total seconds into { main: "M" or "MM" or "HH:MM", sec: "SS" }
// No leading zero on minutes when there are no hours (e.g. 9:45 not 09:45)
// When `round` is set (seconds hidden), round UP to the next whole minute
// (ceiling), so a countdown never reads "0" while time remains — e.g. 61s
// reads as "2" and 30s reads as "1".
function splitSecs(total, round = false) {
  if (round) total = Math.ceil(total / 60) * 60;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return { main: h > 0 ? `${pad(h)}:${pad(m)}` : `${m}`, sec: pad(s) };
}

// Seconds span — only rendered when shown; click to hide
function SecSpan({ sec, show, onToggle }) {
  if (!show) return null;
  return (
    <span
      className="clock-secs"
      onClick={e => { e.stopPropagation(); onToggle(); }}
      title="Click to hide seconds"
    >:{sec}</span>
  );
}

const ClockCtx = createContext(null);

// The Period, Timer and Stopwatch panes can sit in separate tiles or share
// one (see COMBINABLE_IDS in data/layout), and get split apart or combined
// at will — so the timer, stopwatch, settings, and keyboard shortcuts live
// here, once per board, rather than in each pane, where combining or
// splitting would remount the pane and lose a running timer (or double up
// the shortcuts).
//
// `mode` is whichever mode was used last: what a combined pane shows, and
// what the camera overlay mirrors (via onDisplayChange).
//
// `persistStopwatch` saves the stopwatch's time (see STOPWATCH_KEY): only
// the main board sets it, so Teacher View's own stopwatch can't overwrite it.
export function ClockProvider({ currentPeriod, nextPeriod, onDisplayChange, onModeChange, onSettingsChange, onTimerTriggered, persistStopwatch = false, children }) {
  // Lets the board show a hidden Timer pane when a shortcut sets one going.
  const onTimerTriggeredRef = useRef(onTimerTriggered);
  onTimerTriggeredRef.current = onTimerTriggered;
  const [mode, setMode] = useState("Period");
  const [now, setNow] = useState(new Date());

  const initSettings = useMemo(loadClockSettings, []);
  // Font sizes are each period's own (see usePeriodFontScale); the saved
  // settings' fontScaleByMode is only what a period starts from.
  const [periodScale,    setPeriodScale]    = usePeriodFontScale("clock:Period", initSettings.fontScaleByMode.Period);
  const [timerScale,     setTimerScale]     = usePeriodFontScale("clock:Timer", initSettings.fontScaleByMode.Timer);
  const [stopwatchScale, setStopwatchScale] = usePeriodFontScale("clock:Stopwatch", initSettings.fontScaleByMode.Stopwatch);
  const fontScaleByMode = useMemo(
    () => ({ Period: periodScale, Timer: timerScale, Stopwatch: stopwatchScale }),
    [periodScale, timerScale, stopwatchScale],
  );
  const [use24h,          setUse24h]          = useState(initSettings.use24h);
  const [timerSound,      setTimerSound]      = useState(initSettings.timerSound);
  const [showSmallClock]                      = useState(initSettings.showSmallClock ?? true);
  const [showSecsByMode,  setShowSecsByMode]  = useState({
    ...DEFAULT_SHOW_SECS,
    ...initSettings.showSecsByMode,
  });

  const toggleSecs = useCallback((modeName) => {
    setShowSecsByMode(prev => ({ ...prev, [modeName]: !prev[modeName] }));
  }, []);

  // Timer state
  const [timerSecs,    setTimerSecs]    = useState(10 * 60);
  const [timerInput,   setTimerInput]   = useState("10:00");
  const [timerRunning, setTimerRunning] = useState(false);
  const [timerDone,    setTimerDone]    = useState(false);
  const timerRef       = useRef(null);
  const lastDurationRef = useRef(10 * 60);
  // Stopped partway through, as opposed to set and waiting to start: only
  // this is what "." resumes.
  const timerPausedRef = useRef(false);
  const startOnBlurRef = useRef(false);

  const setFontScale = (modeName, scale) => {
    ({ Period: setPeriodScale, Timer: setTimerScale, Stopwatch: setStopwatchScale })[modeName]?.(scale);
  };

  // Stopwatch: timed from timestamps rather than counted ticks, so it stays
  // exact however the interval below drifts.
  const initStopwatch = useMemo(() => (persistStopwatch ? loadStopwatch() : null), []); // eslint-disable-line react-hooks/exhaustive-deps
  const [swRunning, setSwRunning] = useState(initStopwatch?.running ?? false);
  const [swStartedAt, setSwStartedAt] = useState(initStopwatch?.startedAt ?? 0);
  const [swBanked, setSwBanked] = useState(initStopwatch?.banked ?? 0); // ms from earlier runs
  // 1 counts up, -1 counts back down toward zero (where it stops).
  const [swDir, setSwDir] = useState(initStopwatch?.dir ?? 1);
  const [swNow, setSwNow] = useState(() => Date.now());
  useEffect(() => {
    if (persistStopwatch) saveStopwatch({ banked: swBanked, running: swRunning, startedAt: swStartedAt, dir: swDir });
  }, [persistStopwatch, swBanked, swRunning, swStartedAt, swDir]);
  const [swKeys, setSwKeys] = useState(loadStopwatchKeys);
  useEffect(() => { saveStopwatchKeys(swKeys); }, [swKeys]);
  const swKeysRef = useRef(swKeys);
  swKeysRef.current = swKeys;
  const [swShowHundredths, setSwShowHundredths] = useState(initSettings.swShowHundredths ?? true);
  // Hundredths need a much faster refresh than whole seconds do — only
  // while they're actually on screen.
  const [swBeep, setSwBeep] = useState(initSettings.swBeep ?? false);
  // The fast refresh also keeps the once-a-second beep close to on time.
  const swFast = (swShowHundredths && showSecsByMode.Stopwatch) || swBeep;
  useEffect(() => {
    if (!swRunning) return;
    const id = setInterval(() => setSwNow(Date.now()), swFast ? 30 : 200);
    return () => clearInterval(id);
  }, [swRunning, swFast]);
  const elapsedAt = (t) => Math.max(0, swBanked + (swRunning ? swDir * (t - swStartedAt) : 0));
  const swElapsed = elapsedAt(swNow);
  // Run in `dir` from wherever it stands now.
  const runStopwatch = (dir) => {
    const t = Date.now();
    setSwBanked(elapsedAt(t));
    setSwDir(dir);
    setSwStartedAt(t);
    setSwNow(t);
    setSwRunning(true);
  };
  const pauseStopwatch = () => {
    const t = Date.now();
    setSwBanked(elapsedAt(t));
    setSwNow(t);
    setSwRunning(false);
  };
  // Running backward, it stops on reaching zero.
  useEffect(() => {
    if (swRunning && swDir === -1 && swElapsed <= 0) { setSwBanked(0); setSwRunning(false); }
  }, [swRunning, swDir, swElapsed]);
  // The Start/Stop button: resumes in whichever direction it last ran
  // (forward, when there's nothing left to count back from).
  const toggleStopwatch = () => {
    setMode("Stopwatch");
    if (swRunning) pauseStopwatch();
    else runStopwatch(swDir === -1 && swElapsed > 0 ? -1 : 1);
  };
  // The forward/backward keys: run that way, or pause if already running
  // that way. Backward does nothing at zero.
  const stopwatchKey = (dir) => {
    setMode("Stopwatch");
    if (swRunning && swDir === dir) pauseStopwatch();
    else if (dir === 1 || elapsedAt(Date.now()) > 0) runStopwatch(dir);
  };
  // For the shortcut handler, which doesn't re-subscribe on every change.
  const stopwatchKeyRef = useRef(stopwatchKey);
  stopwatchKeyRef.current = stopwatchKey;
  const resetStopwatch = () => {
    const t = Date.now();
    setSwBanked(0);
    setSwStartedAt(t);
    setSwNow(t);
    if (swDir === -1) setSwRunning(false);
  };

  // Persist settings and notify parent whenever they change. `fontSize`
  // (an S/M/L/XL bucket of the shown mode's scale) is for the camera overlay.
  useEffect(() => {
    const settings = { fontScaleByMode: initSettings.fontScaleByMode, use24h, timerSound, showSecsByMode, showSmallClock, swShowHundredths, swBeep };
    saveClockSettings(settings);
    onSettingsChange?.({ ...settings, fontScaleByMode, fontSize: fontSizeKeyForScale(fontScaleByMode[mode] ?? 1) });
  }, [fontScaleByMode, use24h, timerSound, showSecsByMode, showSmallClock, swShowHundredths, swBeep, mode]); // eslint-disable-line

  // Clock tick
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(id);
  }, []);

  // Timer tick
  useEffect(() => {
    if (timerRunning) {
      timerRef.current = setInterval(() => {
        setTimerSecs(s => {
          if (s <= 1) {
            clearInterval(timerRef.current);
            setTimerRunning(false);
            setTimerDone(true);
            return 0;
          }
          return s - 1;
        });
      }, 1000);
    } else {
      clearInterval(timerRef.current);
    }
    return () => clearInterval(timerRef.current);
  }, [timerRunning]);

  // Sound on timer done
  useEffect(() => {
    if (timerDone && timerSound) playBeep();
  }, [timerDone]); // eslint-disable-line

  // Stopwatch beep: once each time the running stopwatch passes a whole
  // second, either direction. Starting, pausing or resuming mid-second
  // doesn't beep by itself.
  const swSecond = Math.floor(swElapsed / 1000);
  const lastSwSecondRef = useRef(swSecond);
  useEffect(() => {
    if (swSecond === lastSwSecondRef.current) return;
    lastSwSecondRef.current = swSecond;
    if (swBeep && swRunning) playTick();
  }, [swSecond, swBeep, swRunning]);

  const setPreset = useCallback((minutes) => {
    const secs = minutes * 60;
    lastDurationRef.current = secs;
    setMode("Timer");
    setTimerSecs(secs);
    setTimerInput(formatSeconds(secs));
    setTimerDone(false);
    setTimerRunning(false);
    timerPausedRef.current = false;
  }, []);

  // Nudge the timer by a step that depends on how much time is left: under a
  // minute, nudge by 10s; otherwise by a full minute.
  const adjustTimer = useCallback((sign) => {
    setTimerSecs(s => {
      const step = s < 60 ? 10 : 60;
      const next = Math.max(0, s + sign * step);
      if (next > 0) setTimerDone(false);
      return next;
    });
  }, []);

  const pauseTimer = () => {
    timerPausedRef.current = true;
    setTimerRunning(false);
  };

  const startTimer = () => {
    timerPausedRef.current = false;
    lastDurationRef.current = timerSecs;
    setMode("Timer");
    setTimerRunning(true);
    setTimerDone(false);
  };

  const restartTimer = () => {
    timerPausedRef.current = false;
    const secs = lastDurationRef.current;
    setMode("Timer");
    setTimerSecs(secs);
    setTimerInput(formatSeconds(secs));
    setTimerDone(false);
    setTimerRunning(true);
  };

  const resetTimer = () => {
    timerPausedRef.current = false;
    setTimerRunning(false);
    setTimerDone(false);
    const parts = timerInput.split(":").map(Number);
    const secs = parts.length === 3 ? parts[0]*3600+parts[1]*60+parts[2]
                 : parts.length === 2 ? parts[0]*60+parts[1] : parts[0]*60;
    setTimerSecs(secs);
  };

  // Reads the time through the setter: the shortcuts below don't re-subscribe
  // on every tick, so timerSecs could be out of date here.
  const startFromKey = () => {
    if (timerDone) { restartTimer(); return; }
    timerPausedRef.current = false;
    setTimerSecs(s => { lastDurationRef.current = s; return s; });
    setTimerRunning(true);
    setTimerDone(false);
  };

  useEffect(() => registerPausable("timer", {
    isRunning: () => timerRunning,
    isPaused: () => !timerRunning && timerPausedRef.current,
    pause: () => { onTimerTriggeredRef.current?.(); setMode("Timer"); pauseTimer(); },
    resume: () => { onTimerTriggeredRef.current?.(); setMode("Timer"); timerPausedRef.current = false; setTimerRunning(true); },
  }), [timerRunning]);

  // Global shortcuts, active as long as focus isn't in a text field (notes
  // pane, board, inputs, etc.) and no modal is open:
  //   1-9    set a timer of that many minutes (stops one that's running)
  //   enter  start the timer, if it isn't running
  //   +/-    add/subtract time on the timer (10s under a minute, else 1min)
  //   space  pause the timer if running, start it if paused
  //   .      pause/resume the timer and any Noise Challenge (see data/pauseKey)
  //   r      reset the timer back to its last-entered duration
  //   p/t    jump to Period / Timer mode (in a combined pane)
  //   pageup run the stopwatch forward / pageup again pauses it
  //   pagedn run the stopwatch backward / pagedown again pauses it
  //          (both keys can be changed in the stopwatch's settings)
  useEffect(() => {
    const handler = (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target;
      if (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) return;
      if (document.querySelector(".modal-overlay")) return;

      // Stopwatch keys first, so a key chosen for it wins over the rest.
      const k = keyOf(e);
      const swDirForKey = k === swKeysRef.current.forward ? 1 : k === swKeysRef.current.backward ? -1 : 0;
      if (swDirForKey) {
        e.preventDefault();
        if (!e.repeat) stopwatchKeyRef.current(swDirForKey);
        return;
      }

      // Enter on a button is that button's own click.
      if (e.key === "Enter") {
        if (e.repeat || timerRunning || ["BUTTON", "A"].includes(target.tagName)) return;
        e.preventDefault();
        onTimerTriggeredRef.current?.();
        setMode("Timer");
        startFromKey();
        return;
      }

      const timerKey = (e.key >= "1" && e.key <= "9") || ["+", "-", " ", "r", "R", "t", "T"].includes(e.key);
      if (timerKey) onTimerTriggeredRef.current?.();

      if (e.key >= "1" && e.key <= "9") {
        setPreset(Number(e.key));
        return;
      }
      if (e.key === "+" || e.key === "-") {
        setMode("Timer");
        adjustTimer(e.key === "+" ? 1 : -1);
        return;
      }
      if (e.key === " ") {
        e.preventDefault();
        setMode("Timer");
        if (timerRunning) pauseTimer();
        else startFromKey();
        return;
      }
      switch (e.key.toLowerCase()) {
        case "p": setMode("Period"); break;
        case "t": setMode("Timer"); break;
        case "r": setMode("Timer"); resetTimer(); break;
        default: break;
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [setPreset, adjustTimer, timerDone, timerRunning, timerInput]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleTimerInputBlur = () => {
    const parts = timerInput.split(":").map(Number);
    let secs = 0;
    if (parts.length === 3) secs = parts[0] * 3600 + parts[1] * 60 + parts[2];
    else if (parts.length === 2) secs = parts[0] * 60 + parts[1];
    else secs = parts[0] * 60;
    const valid = !isNaN(secs) && secs > 0;
    if (valid) { setTimerSecs(secs); setTimerInput(formatSeconds(secs)); }
    else setTimerInput(formatSeconds(timerSecs));
    // Clicking in and out of the field leaves a paused timer paused.
    if (valid && secs !== timerSecs) timerPausedRef.current = false;
    setTimerDone(false);
    if (startOnBlurRef.current) {
      startOnBlurRef.current = false;
      timerPausedRef.current = false;
      lastDurationRef.current = valid ? secs : timerSecs;
      setMode("Timer");
      setTimerRunning(true);
    } else {
      setTimerRunning(false);
    }
  };

  // Enter in the time field sets that time and starts it.
  const handleTimerInputEnter = (e) => {
    startOnBlurRef.current = true;
    e.target.blur();
  };

  const toggleTimer = () => {
    if (timerDone) { restartTimer(); }
    else if (timerRunning) { pauseTimer(); }
    else { startTimer(); }
  };

  useEffect(() => {
    if (!timerRunning) setTimerInput(formatSeconds(timerSecs));
  }, [timerSecs, timerRunning]);

  const periodRemaining = currentPeriod ? secondsUntilEnd(currentPeriod)   : null;
  const nextStarting    = nextPeriod    ? secondsUntilStart(nextPeriod)     : null;

  // Build plain string for camera overlay (respects per-mode showSecs)
  const clockHh = use24h ? pad(now.getHours()) : String(now.getHours() % 12 || 12);
  let displayStr = `${clockHh}:${pad(now.getMinutes())}`;
  if (mode === "Period") {
    if (currentPeriod && periodRemaining != null) {
      const { main, sec } = splitSecs(Math.max(0, periodRemaining), !showSecsByMode.Period);
      displayStr = main + (showSecsByMode.Period ? `:${sec}` : "");
    } else if (nextPeriod && nextStarting != null) {
      const { main, sec } = splitSecs(Math.max(0, nextStarting), !showSecsByMode.Period);
      displayStr = main + (showSecsByMode.Period ? `:${sec}` : "");
    }
  } else if (mode === "Timer") {
    const { main, sec } = splitSecs(timerSecs, !showSecsByMode.Timer);
    displayStr = main + (showSecsByMode.Timer ? `:${sec}` : "");
  } else if (mode === "Stopwatch") {
    const { main, sec } = formatStopwatch(swElapsed);
    displayStr = main + (showSecsByMode.Stopwatch ? `:${sec}` : "");
  }
  useEffect(() => { onDisplayChange?.(displayStr); }, [displayStr]); // eslint-disable-line
  useEffect(() => { onModeChange?.(mode); }, [mode]); // eslint-disable-line

  const value = {
    mode, setMode,
    currentPeriod, nextPeriod, periodRemaining, nextStarting,
    fontScaleByMode, setFontScale, timerSound, setTimerSound,
    showSecsByMode, toggleSecs,
    timerSecs, timerInput, setTimerInput, timerRunning, timerDone,
    toggleTimer, resetTimer, handleTimerInputBlur, handleTimerInputEnter,
    swElapsed, swRunning, swDir, toggleStopwatch, resetStopwatch, swShowHundredths, setSwShowHundredths,
    swKeys, setSwKeys, swBeep, setSwBeep,
  };
  return <ClockCtx.Provider value={value}>{children}</ClockCtx.Provider>;
}

// One pane showing `modes` — "Period", "Timer" or "Stopwatch" on its own,
// or several when combined, switched with the ‹ › arrows. The tile's grip
// drags the showing mode out into a pane of its own (see TileLayout).
export default function ClockWidget({ collapsed, modes = MODES }) {
  const c = useContext(ClockCtx);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const overlayMouseDown = useRef(false);

  const combined = modes.length > 1;
  const mode = modes.includes(c.mode) ? c.mode : modes[0];
  const cycleMode = (dir) => c.setMode(modes[(modes.indexOf(mode) + dir + modes.length) % modes.length]);

  // Period mode has nothing left to set here, so it shows no gear.
  const hasSettings = mode !== "Period";

  // Choosing a stopwatch key: the next keydown anywhere becomes it, caught
  // ahead of every other shortcut so it doesn't also fire. Picking the key
  // the other direction already uses swaps the two.
  const [recordingRaw, setRecordingKey] = useState(null); // "forward" | "backward" | null
  const recordingKey = settingsOpen && mode === "Stopwatch" ? recordingRaw : null;
  const { swKeys, setSwKeys } = c;
  useEffect(() => {
    if (!recordingKey) return;
    const handler = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") { setRecordingKey(null); return; }
      if (["Shift", "Control", "Alt", "Meta"].includes(e.key)) return; // wait for a real key
      const key = keyOf(e);
      const other = recordingKey === "forward" ? "backward" : "forward";
      setSwKeys({
        ...swKeys,
        [recordingKey]: key,
        ...(swKeys[other] === key ? { [other]: swKeys[recordingKey] } : {}),
      });
      setRecordingKey(null);
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [recordingKey, swKeys, setSwKeys]);

  const { currentPeriod, nextPeriod, periodRemaining, nextStarting, showSecsByMode, toggleSecs } = c;
  const fontSizeStyle = `calc(${BASE_FONT_SIZE} * ${c.fontScaleByMode[mode] ?? 1})`;

  return (
    <div className={`card clock-widget ${collapsed ? "card--collapsed" : ""}`} tabIndex={-1}>
      <div className="card-body clock-body">
        {/* Mode label (plus cycle arrows when combined) —
            top right, appears on hover */}
        <div className="clock-mode-nav">
          {combined && <button className="clock-nav-btn" onClick={() => cycleMode(-1)} onMouseDown={e => e.preventDefault()} tabIndex={-1} title="Previous mode">‹</button>}
          <span className="clock-mode-label">{mode}</span>
          {combined && <button className="clock-nav-btn" onClick={() => cycleMode(1)} onMouseDown={e => e.preventDefault()} tabIndex={-1} title="Next mode">›</button>}
        </div>

        {/* Settings — for whichever mode is showing: the sound option for
            Timer, the shortcut keys and beep for Stopwatch. (Size is the
            A−/A+ buttons at bottom left.) A window in the middle of the
            screen rather than inside the pane, which may be too small to
            hold it — portaled to <body>, since the pane's own containment
            (.clock-body is a size container) would otherwise trap even a
            fixed-position overlay inside it. */}
        {settingsOpen && hasSettings && createPortal(
          <div
            className="modal-overlay"
            onMouseDown={e => { overlayMouseDown.current = e.target === e.currentTarget; }}
            onClick={e => { if (e.target === e.currentTarget && overlayMouseDown.current) setSettingsOpen(false); }}
          >
          <div className="modal clock-settings-modal">
            <h2>{mode} settings</h2>
            {mode === "Stopwatch" && (
              <>
                {[["forward", "Forward"], ["backward", "Backward"]].map(([which, label]) => (
                  <div className="clock-settings-row" key={which}>
                    <span className="clock-settings-label">{label}</span>
                    <button
                      className={`btn btn-sm clock-key-btn ${recordingKey === which ? "btn-primary" : "btn-ghost"}`}
                      onClick={() => setRecordingKey(k => (k === which ? null : which))}
                      title={`Click, then press the key that runs the stopwatch ${which} (Esc cancels)`}
                    >
                      {recordingKey === which ? "Press a key…" : keyLabel(c.swKeys[which])}
                    </button>
                  </div>
                ))}
                <div className="clock-settings-row">
                  <span className="clock-settings-label" title="Beep every second while it runs">Beep</span>
                  <div className="clock-settings-group">
                    <button className={`btn btn-sm ${c.swBeep ? "btn-primary" : "btn-ghost"}`}  onClick={() => c.setSwBeep(true)}>On</button>
                    <button className={`btn btn-sm ${!c.swBeep ? "btn-primary" : "btn-ghost"}`} onClick={() => c.setSwBeep(false)}>Off</button>
                  </div>
                </div>
                {(c.swKeys.forward !== DEFAULT_STOPWATCH_KEYS.forward || c.swKeys.backward !== DEFAULT_STOPWATCH_KEYS.backward) && (
                  <div className="clock-settings-row">
                    <span className="clock-settings-label" />
                    <button className="btn btn-ghost btn-sm" onClick={() => { setRecordingKey(null); c.setSwKeys({ ...DEFAULT_STOPWATCH_KEYS }); }}>
                      Reset to PageUp / PageDown
                    </button>
                  </div>
                )}
              </>
            )}
            {mode === "Timer" && (
              <div className="clock-settings-row">
                <span className="clock-settings-label">Timer sound</span>
                <div className="clock-settings-group">
                  <button className={`btn btn-sm ${c.timerSound ? "btn-primary" : "btn-ghost"}`}  onClick={() => c.setTimerSound(true)}>On</button>
                  <button className={`btn btn-sm ${!c.timerSound ? "btn-primary" : "btn-ghost"}`} onClick={() => c.setTimerSound(false)}>Off</button>
                </div>
              </div>
            )}
            <div className="clock-settings-actions">
              <button className="btn btn-primary btn-sm" onClick={() => setSettingsOpen(false)}>Done</button>
            </div>
          </div>
          </div>,
          document.body,
        )}
        {mode === "Period" && (() => {
          const rem = splitSecs(Math.max(0, periodRemaining ?? 0), !showSecsByMode.Period);
          const nxt = splitSecs(Math.max(0, nextStarting ?? 0), !showSecsByMode.Period);
          return (
            <div className="clock-display">
              {currentPeriod ? (
                <>
                  <div className={`clock-time ${periodRemaining < 120 ? "clock-warn" : ""}`} style={{ fontSize: fontSizeStyle }}>
                    <span className="clock-min-toggle" onClick={() => toggleSecs("Period")} title={showSecsByMode.Period ? "Click to hide seconds" : "Click to show seconds"}>{rem.main}</span>
                    <SecSpan sec={rem.sec} show={showSecsByMode.Period} onToggle={() => toggleSecs("Period")} />
                    {!showSecsByMode.Period && <span className="clock-unit-label">min</span>}
                  </div>
                  <div className="clock-sublabel">remaining</div>
                </>
              ) : nextPeriod ? (
                <>
                  <div className="clock-label clock-between">Next: {nextPeriod.label}</div>
                  <div className="clock-time clock-next" style={{ fontSize: fontSizeStyle }}>
                    <span className="clock-min-toggle" onClick={() => toggleSecs("Period")} title={showSecsByMode.Period ? "Click to hide seconds" : "Click to show seconds"}>{nxt.main}</span>
                    <SecSpan sec={nxt.sec} show={showSecsByMode.Period} onToggle={() => toggleSecs("Period")} />
                    {!showSecsByMode.Period && <span className="clock-unit-label">min</span>}
                  </div>
                </>
              ) : (
                <div className="clock-noperiod">School day complete</div>
              )}
            </div>
          );
        })()}

        {mode === "Timer" && (() => {
          const t = splitSecs(c.timerSecs, !showSecsByMode.Timer);
          return (
            <div className="clock-display timer-display">
              <div className={`clock-time ${c.timerDone ? "clock-warn" : ""}`} style={{ fontSize: fontSizeStyle }}>
                {c.timerRunning ? (
                  <>
                    <span className="clock-min-toggle" onClick={() => toggleSecs("Timer")} title={showSecsByMode.Timer ? "Click to hide seconds" : "Click to show seconds"}>{t.main}</span>
                    <SecSpan sec={t.sec} show={showSecsByMode.Timer} onToggle={() => toggleSecs("Timer")} />
                  </>
                ) : (
                  <input className="timer-input" value={c.timerInput}
                    style={{ fontSize: fontSizeStyle }}
                    onChange={e => c.setTimerInput(e.target.value)}
                    onBlur={c.handleTimerInputBlur}
                    onKeyDown={e => e.key === "Enter" && c.handleTimerInputEnter(e)}
                    spellCheck={false} />
                )}
              </div>
              <div className="timer-controls timer-controls--top">
                <button className={`btn btn-sm ${c.timerRunning ? "btn-danger" : "btn-primary"}`} onClick={c.toggleTimer}>
                  {c.timerRunning ? "Stop" : c.timerDone ? "Restart" : "Start"}
                </button>
                <button className="btn btn-ghost btn-sm" onClick={c.resetTimer}>Reset</button>
              </div>
            </div>
          );
        })()}

        {mode === "Stopwatch" && (() => {
          const t = formatStopwatch(c.swElapsed);
          const showSecs = showSecsByMode.Stopwatch;
          const showHund = showSecs && c.swShowHundredths;
          // Clicking the minutes brings back whatever's hidden — seconds
          // first, then hundredths — and, with everything showing, hides
          // the seconds as it does elsewhere. Clicking the seconds or the
          // hundredths hides just that part.
          const onMainClick = () => {
            if (showSecs && !c.swShowHundredths) c.setSwShowHundredths(true);
            else toggleSecs("Stopwatch");
          };
          return (
            <div className="clock-display timer-display">
              <div className="clock-time" style={{ fontSize: fontSizeStyle }}>
                <span className="clock-min-toggle" onClick={onMainClick} title={!showSecs ? "Click to show seconds" : !showHund ? "Click to show hundredths" : "Click to hide seconds"}>{t.main}</span>
                <SecSpan sec={t.sec} show={showSecs} onToggle={() => toggleSecs("Stopwatch")} />
                {showHund && (
                  <span
                    className="clock-secs clock-hundredths"
                    onClick={e => { e.stopPropagation(); c.setSwShowHundredths(false); }}
                    title="Click to hide hundredths"
                  >.{t.hund}</span>
                )}
                {!showSecsByMode.Stopwatch && <span className="clock-unit-label">min</span>}
              </div>
              <div className="timer-controls timer-controls--top">
                <button className={`btn btn-sm ${c.swRunning ? "btn-danger" : "btn-primary"}`} onClick={c.toggleStopwatch}>
                  {c.swRunning ? "Stop" : c.swElapsed > 0 ? "Resume" : "Start"}
                </button>
                <button className="btn btn-ghost btn-sm" onClick={c.resetStopwatch}>Reset</button>
              </div>
            </div>
          );
        })()}

        {/* Settings gear — bottom right, appear on hover */}
        {hasSettings && <button
          className={`clock-gear-btn ${settingsOpen ? "clock-gear-btn--active" : ""}`}
          onClick={() => setSettingsOpen(o => !o)}
          onMouseDown={e => e.preventDefault()}
          tabIndex={-1}
          title={mode === "Stopwatch" ? "Stopwatch settings" : "Clock settings"}
        >⚙</button>}

        {/* A− / A+ for the mode in front — bottom left, appears on hover */}
        <FontSizeAdjuster
          className="clock-font-btns"
          scale={c.fontScaleByMode[mode] ?? 1}
          onChange={s => c.setFontScale(mode, s)}
          max={CLOCK_FONT_SCALE_MAX}
        />
      </div>
    </div>
  );
}
