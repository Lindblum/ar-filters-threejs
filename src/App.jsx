import { Fragment, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Canvas } from '@react-three/fiber';
import { XR, createXRStore, useXRSessionModeSupported } from '@react-three/xr';
import Scene from './Scene.jsx';
import { sideBySideEvents } from './SideBySide.jsx';
import Icon from './Icon.jsx';
import { getLastInput, subscribeLastInput, watchXRInput } from './controlsGuide.js';
import { PHONE_AR_SESSION_INIT } from './PhoneStereo.jsx';
import { CardboardOverlay, canUseCardboard, enterCardboard, exitCardboard } from './Cardboard.jsx';
import { MODELS } from './depth/ml.js';
import { useDepthStatus } from './depth/store.js';
import { FILTERS, setFilter } from './filters.js';
import { loadSettings, saveSettings } from './settings.js';
import { initSound, playTick, setVolume, wakeSoundInXR } from './sound.js';
import { XR_RESOLUTION, setXRViewportScale } from './xrResolution.js';
import { VSync } from './VSync.jsx';
import {
  DEPTH_MODE_LABELS,
  DROPDOWNS,
  TOGGLES,
  XR_VIEWS,
  MENU_TOGGLE,
  VIEW_TOGGLE,
  availableViews,
  SECTION_PREFIX,
  SET_PREFIX,
  SLIDERS,
  STEREO_CONVERGENCE,
  STEREO_DEPTH,
  VOLUME,
  PICK_PREFIX,
  cycle,
  panelModels,
  viewPanelTarget,
  dropdownChoices,
  possibleLabels,
  possibleSliderLabels,
  unavailableReason,
  splitLabel,
} from './menu.js';

// View Mode: Normal and 3D: SBS (Half, for 3D TVs and projectors; Full, for
// phone viewers like Cardboard) are windowed; Display → 3D Depth and 3D
// Convergence set their eyes.
// The XR views start a session, only from a tap, as browsers require, as in
// the 4D viewer:
//   XR: Headset (headsets) starts an AR session where supported (so every
//   background, passthrough included, can be switched live), otherwise VR.
//   XR: Phone AR / Phone Viewer start one AR session (tracked by ARCore) that
//   the app draws as one view, or two lens-corrected eyes for a phone viewer;
//   switching between the two is live. The session asks for the camera
//   image and ARCore's depth, which the depth passthrough turns into a
//   surface each eye sees from its own side, and a DOM overlay: Phone AR
//   shows the windowed panel over the view, Phone Viewer the panel in the
//   scene (a flat panel can't sit in front of both eyes). Phones without AR get a view
//   steered by the motion sensors instead, with the rear camera, flat, for
//   passthrough.

// kept as a reference: the store reads it whenever a session starts
const xrOptions = {
  // controllers and hands get ray / touch pointers by default, for the panel and the probe
  frameRate: 'high',
  // headset emulator on localhost during development only
  emulate: import.meta.env.DEV ? 'metaQuest3' : false,
  foveation: 0.5,
};
const store = createXRStore(xrOptions);
const XR_RESOLUTION_SETTLE_MS = 700; // XR Resolution unchanged this long in a session: it's been let go of

/** The headset session's options: the library's defaults, all optional so any headset starts. */
const HEADSET_SESSION_INIT = {
  requiredFeatures: ['local-floor'],
  optionalFeatures: ['hand-tracking', 'layers'],
};

/** Starts a session with `init` in place of the library's options. */
function enterWith(init, enter) {
  xrOptions.customSessionInit = init;
  try {
    return enter(); // session options are built synchronously here
  } finally {
    xrOptions.customSessionInit = undefined;
  }
}

/** A headset's own browser (Quest, Pico, Wolvic). */
function isHeadsetBrowser() {
  return /OculusBrowser|Quest|Pico|Wolvic/i.test(navigator.userAgent);
}

/**
 * Phones and tablets, whose WebXR shows a single view. Detected by the
 * device rather than by WebXR support: some phone browsers also report VR.
 */
function isPhone() {
  if (isHeadsetBrowser()) return false;
  return /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) && canUseCardboard();
}

const describe = (e) => `${e?.name ?? 'Error'}${e?.message ? ` - ${e.message}` : ''}`;

function useAppState() {
  // the last session's settings (see settings.js), in place of the defaults below
  const [saved] = useState(loadSettings);
  const [depthMode, setDepthMode] = useState(saved.depthMode ?? 'auto'); // see depth/DepthSource.jsx
  const [depthMesh, setDepthMesh] = useState(saved.depthMesh ?? true); // the camera drawn at its depth, not flat
  const [smoothing, setSmoothing] = useState(saved.smoothing ?? 0.5); // how much of the past goes into each depth frame, see depth/smooth.js
  const [zoom, setZoom] = useState(saved.zoom ?? 0); // the phone viewer's magnification, 0 (actual FoV) .. 1 (fill), see PhoneStereo.jsx
  const [periphery, setPeriphery] = useState(saved.periphery ?? 'outfill'); // the phone viewer beyond the camera: 'black' | 'outfill'
  const [filter, setFilterName] = useState(saved.filter ?? 'none');
  const [background, setBackground] = useState(saved.background ?? 'passthrough'); // see menu.js BACKGROUNDS
  const [stereoDepth, setStereoDepth] = useState(saved.stereoDepth ?? STEREO_DEPTH.default); // Display → 3D Depth (3D: SBS)
  const [stereoConvergence, setStereoConvergence] = useState(saved.stereoConvergence ?? STEREO_CONVERGENCE.default); // Display → 3D Convergence, metres
  const [volume, setVolumeLevel] = useState(saved.volume ?? VOLUME.default); // Accessibility → Volume: every interface sound (the menu tick)
  const [textSize, setTextSize] = useState(saved.textSize ?? 1); // the panels' text and icons, a multiplier
  // ...its windowed slider being dragged: only its label shows the new size, until it's let go (the panel
  // growing under the pointer as it moved would move the slider under it too), as in physics-sandbox-threejs
  // (the XR panel's sliders set in one press, so take it at once)
  const [textSizeDragged, setTextSizeDragged] = useState(null);
  const textSizeDrag = useRef(null);
  const commitTextSize = useCallback(() => {
    const v = textSizeDrag.current;
    if (v == null) return;
    textSizeDrag.current = null;
    setTextSizeDragged(null);
    setTextSize(v);
  }, []);
  useEffect(() => {
    if (textSizeDragged == null) return;
    // (let go anywhere: the slider may not hear it)
    window.addEventListener('pointerup', commitTextSize);
    window.addEventListener('pointercancel', commitTextSize);
    return () => {
      window.removeEventListener('pointerup', commitTextSize);
      window.removeEventListener('pointercancel', commitTextSize);
    };
  }, [textSizeDragged != null, commitTextSize]); // eslint-disable-line react-hooks/exhaustive-deps
  const [controllerGuide, setControllerGuide] = useState(saved.controllerGuide ?? false); // XR labels beside the controllers' buttons
  const [vsync, setVSync] = useState(saved.vsync ?? true); // Display → VSync (see VSync.jsx)
  const [xrResolution, setXRResolution] = useState(saved.xrResolution ?? XR_RESOLUTION.default); // Display → XR Resolution: the headset's framebuffer scale
  const [xrResolutionActive, setXRResolutionActive] = useState(null); // ...the running session's (null outside XR)
  const [menuOpen, setMenuOpen] = useState(saved.menuOpen ?? true); // shared by the windowed and XR panels
  const [sections, setSections] = useState((saved.sections ?? ['depth']).slice(0, 1)); // the open section (at most one: opening one closes the other), see menu.js
  const [dropdown, setDropdown] = useState(null); // the dropdown whose list is open

  const actions = useMemo(
    () => ({
      toggle: (id) => ({ depthMesh: setDepthMesh, controllerGuide: setControllerGuide, vsync: setVSync })[id]((v) => !v),
      setXRResolutionActive,
      nextFilter: (step = 1) => setFilterName((f) => cycle(FILTERS, f, step)),
      toggleMenu: () => setMenuOpen((v) => !v),
      toggleSection: (id) => {
        setSections((open) => (open.includes(id) ? [] : [id])); // (one at a time, to save the panel's height: threejs-ui)
        setDropdown(null);
      },
      toggleDropdown: (id) => setDropdown((d) => (d === id ? null : id)),
      closeDropdown: () => setDropdown(null),
      /** The windowed Text Size slider dragged to `v`, and let go (its value taken). */
      dragTextSize: (v) => setTextSizeDragged((textSizeDrag.current = v)),
      commitTextSize,
      /** A slider's new value. */
      set: (id, value) =>
        ({
          smoothing: setSmoothing,
          zoom: setZoom,
          stereoDepth: setStereoDepth,
          stereoConvergence: setStereoConvergence,
          volume: setVolumeLevel,
          textSize: setTextSize,
          xrResolution: setXRResolution,
        })[id](value),
      /** A choice from a dropdown's list (see dropdownChoices), which then closes. */
      pick: (id, choice) => {
        ({ depthMode: setDepthMode, periphery: setPeriphery, filter: setFilterName, background: setBackground })[id](choice);
        setDropdown(null);
      },
    }),
    [],
  );
  const state = {
    depthMode,
    smoothing,
    depthMesh,
    zoom,
    periphery,
    filter,
    background,
    stereoDepth,
    stereoConvergence,
    volume,
    textSize,
    textSizeDragged,
    controllerGuide,
    vsync,
    xrResolution,
    xrResolutionActive,
    menuOpen,
    sections,
    dropdown,
  };
  useEffect(
    () => saveSettings(state),
    [depthMode, smoothing, depthMesh, zoom, periphery, filter, background, stereoDepth, stereoConvergence, volume, textSize, controllerGuide, vsync, xrResolution, menuOpen, sections],
  );
  useEffect(() => setVolume(volume), [volume]);
  // (turned down in a session: shown at once, each eye drawn into that share of its framebuffer)
  useEffect(() => setXRViewportScale(xrResolution, xrResolutionActive), [xrResolution, xrResolutionActive]);
  // the windowed panel's text and icons (styles.css)
  useEffect(() => document.documentElement.style.setProperty('--text-scale', String(textSize)), [textSize]);
  return [state, actions];
}

function useKeyboard(actions) {
  useEffect(() => {
    const keymap = {
      KeyF: actions.nextFilter,
      Enter: actions.toggleMenu,
      NumpadEnter: actions.toggleMenu,
      Escape: actions.toggleMenu,
    };
    const onKey = (e) => {
      if (e.repeat || e.ctrlKey || e.metaKey || e.altKey || e.target.closest?.('input, select, textarea')) return;
      const action = keymap[e.code];
      if (!action) return;
      e.preventDefault();
      action(e.shiftKey ? -1 : 1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [actions]);
}

function useXRSupport() {
  const vr = useXRSessionModeSupported('immersive-vr');
  const ar = useXRSessionModeSupported('immersive-ar');
  return { vr, ar, checked: vr !== undefined || ar !== undefined };
}

const getSession = () => store.getState().session ?? null;
const getSessionMode = () => store.getState().mode ?? null;

/** "Name: Value": the name on the left, the value against the right edge. */
function Label({ text }) {
  const { name, value } = splitLabel(text);
  return (
    <span className="label">
      <span className="name">{value ? `${name}:` : name}</span>
      {value && <span className="value">{value}</span>}
    </span>
  );
}

/** What a button's right edge shows: a section's or a dropdown's chevron. */
function trailingIcon(item) {
  const open = item.section?.open ?? item.dropdown?.open;
  if (open !== undefined) return open ? 'dropdownOpen' : 'dropdown';
  return null;
}

/** The windowed Text Size slider's drag ("drag:textSize:<value>") and release: see useAppState's dragTextSize. */
const DRAG_PREFIX = 'drag:';
const DRAG_END = 'dragEnd:textSize';

/** A slider row: icon, name and value, then the track (as wide in every slider, as in xr-music-threejs). */
function MenuSlider({ item, onSelect }) {
  const { min, max, step } = item.slider;
  return (
    <label className={`menu-btn menu-slider${item.indent ? ' indent' : ''}${item.disabled ? ' disabled' : ''}`} title={item.title}>
      <Icon name={item.icon} />
      <Label text={item.label} />
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={item.slider.value}
        disabled={item.disabled}
        aria-label={splitLabel(item.label).name}
        onChange={(e) => onSelect(`${item.id === 'textSize' ? DRAG_PREFIX : SET_PREFIX}${item.id}:${e.target.value}`)}
        onPointerUp={() => item.id === 'textSize' && onSelect(DRAG_END)}
        onKeyUp={() => item.id === 'textSize' && onSelect(DRAG_END)}
      />
    </label>
  );
}

function MenuButtons({ items, labels, sliderLabels, onSelect }) {
  return (
    <div className="menu-items">
      {items.map((item) => {
        const trailing = trailingIcon(item);
        if (item.slider) return <MenuSlider key={item.id} item={item} onSelect={onSelect} />;
        // Options → Controls: a drawing of what the input last touched does (controlsGuide.js)
        if (item.guide) return <div key={item.id} className="controls-guide indent" dangerouslySetInnerHTML={{ __html: item.guide.svg }} />;
        return (
          <Fragment key={item.id}>
            <button
              className={`menu-btn${item.indent ? ' indent' : ''}`}
              disabled={item.disabled}
              title={item.title}
              aria-expanded={item.section?.open ?? item.dropdown?.open}
              onClick={() => onSelect(item.id)}
            >
              <Icon name={item.icon} />
              <Label text={item.label} />
              {trailing && <Icon name={trailing} />}
            </button>
            {item.dropdown?.open && (
              <div className={`menu-options${item.indent ? ' indent' : ''}`} role="listbox">
                {item.dropdown.options.map((option) => (
                  <button
                    key={option.id}
                    className={`menu-option${option.selected ? ' selected' : ''}`}
                    role="option"
                    aria-selected={option.selected}
                    disabled={option.disabled}
                    title={option.title}
                    onClick={() => onSelect(option.id)}
                  >
                    {option.icon && <Icon name={option.icon} />}
                    <span className="option-label">{option.label}</span>
                    {option.selected && <Icon name="check" />}
                  </button>
                ))}
              </div>
            )}
          </Fragment>
        );
      })}
      {/* invisible, zero-height copies of every possible label: they set the panel's width */}
      <div className="menu-sizer" aria-hidden="true">
        {labels.map((label) => (
          <div key={label} className="menu-btn indent">
            <Icon name="display" />
            <Label text={label} />
            <Icon name="dropdown" />
          </div>
        ))}
        {sliderLabels.map((label) => (
          <div key={label} className="menu-btn menu-slider indent">
            <Icon name="display" />
            <Label text={label} />
            <input type="range" tabIndex={-1} />
          </div>
        ))}
      </div>
    </div>
  );
}

const PANEL_MIN = { width: 220, height: 120 }; // px: the smallest a panel can be dragged to
const PANEL_MARGIN = 12; // px kept clear between a panel and the window's right and bottom edges
const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));

/**
 * An open panel's size, from dragging its grip (bottom right: its top left
 * stays put; its contents keep their size, scrolling if it's shorter): returns
 * [style, grip handlers]. Double-click goes back to the automatic size.
 * Remembered in this browser, by panel.
 */
function usePanelSize(key, panelRef) {
  const storageKey = `ar-filters-panel-size.${key}`;
  const [size, setSize] = useState(() => {
    try {
      const s = JSON.parse(localStorage.getItem(storageKey));
      return Number.isFinite(s?.width) && Number.isFinite(s?.height) ? s : null;
    } catch {
      return null;
    }
  });
  useEffect(() => {
    try {
      if (size) localStorage.setItem(storageKey, JSON.stringify(size));
      else localStorage.removeItem(storageKey);
    } catch {
      /* private browsing: not remembered */
    }
  }, [storageKey, size]);
  const from = useRef(null);
  const grip = {
    onPointerDown: (e) => {
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      const box = panelRef.current.getBoundingClientRect();
      from.current = { x: e.clientX, y: e.clientY, box };
    },
    onPointerMove: (e) => {
      const f = from.current;
      if (!f) return;
      setSize({
        width: Math.round(clamp(f.box.width + e.clientX - f.x, PANEL_MIN.width, window.innerWidth - f.box.left - PANEL_MARGIN)),
        height: Math.round(clamp(f.box.height + e.clientY - f.y, PANEL_MIN.height, window.innerHeight - f.box.top - PANEL_MARGIN)),
      });
    },
    onPointerUp: () => (from.current = null),
    onPointerCancel: () => (from.current = null),
    onDoubleClick: () => setSize(null),
  };
  return [size ?? {}, grip];
}

/**
 * The windowed template for every panel (see menu.js panelModels; XRMenuPanel
 * is the XR one): its toggle button, and when open its title, status lines,
 * buttons, any `notes` (windowed only) and its resize grip, three diagonal
 * lines in the bottom right corner (the XR panel's is top right). Collapsed,
 * just the frame around the toggle button.
 */
function Panel({ panel, notes = [], onSelect }) {
  const { toggle } = panel;
  const panelRef = useRef(null);
  const [size, grip] = usePanelSize(panel.key, panelRef);
  const button = (
    <button className="collapse" onClick={() => onSelect(toggle.id)} aria-label={toggle.label} title={toggle.label}>
      <Icon name={toggle.icon} />
    </button>
  );
  if (!panel.open) {
    return (
      <aside className="hud collapsed">
        <header>{button}</header>
      </aside>
    );
  }
  return (
    <aside className="hud" ref={panelRef} style={size}>
      <div className="resize-grip" title="Drag to resize (double-click: reset)" {...grip} />
      <header>
        {button}
        <h1>{panel.title}</h1>
      </header>

      <div className="hud-body">
        {panel.status.map((line) => (
          <p key={line} className="stats">
            {line}
          </p>
        ))}
        <MenuButtons items={panel.items} labels={panel.labels} sliderLabels={panel.sliderLabels ?? []} onSelect={onSelect} />
        {notes.map(({ text, error }) => (
          <p key={text} className={error ? 'note error' : 'note'} role={error ? 'alert' : undefined}>
            {text}
          </p>
        ))}
      </div>
    </aside>
  );
}

/** The windowed panels, top to bottom at the top left; Options carries the notes. */
function Hud({ panels, notes, onSelect }) {
  return (
    <div className="hud-stack">
      {panels.map((panel) => (
        <Panel key={panel.key} panel={panel} notes={panel.key === 'options' ? notes : undefined} onSelect={onSelect} />
      ))}
    </div>
  );
}

// which session features the panel reports, and how it names them
const FEATURE_NAMES = { 'camera-access': 'camera', 'depth-sensing': 'depth', 'hit-test': 'hit test' };

const sourceName = (source) => (source === 'arcore+da2' ? 'ARCore + Depth Anything V2' : DEPTH_MODE_LABELS[source]);

/** The depth lines: the algorithm, how fast, how sure its scale is, and any model download. */
function depthLines(depth, active, mode) {
  const { ml } = depth;
  const lines = [];
  const model = ml.model && MODELS[ml.model];
  if (model && ml.state === 'loading')
    lines.push(`${model.name}: ${ml.progress ? `downloading ${ml.progress}% of ${model.mb} MB` : 'loading'}`);
  else if (model && ml.state === 'failed') lines.push(`${model.name} failed: ${ml.error}`);
  if (!active) return lines;
  if (!depth.source) {
    if ((mode === 'arcore' || mode === 'auto') && depth.arcore !== 'cpu')
      lines.push(depth.arcore === 'gpu' ? 'Depth: ARCore depth is GPU-only here' : 'Depth: this phone gives no ARCore depth');
    else lines.push('Depth: none yet');
    return lines;
  }
  const parts = [sourceName(depth.source)];
  if (depth.rawSize && depth.source.startsWith('arcore')) parts[0] += ` ${depth.rawSize[0]}×${depth.rawSize[1]}`;
  const fromModel = MODELS[depth.source.replace('arcore+', '')];
  if (depth.source !== 'arcore') parts.push(`${fromModel && ml.ms != null ? ml.ms : depth.ms} ms`);
  if (ml.slow && depth.source === 'arcore') parts.push('model too slow');
  const fit = depth.fit;
  if (fit?.assumed) parts.push('scale assumed');
  else if (fit) parts.push(`scale ±${fit.error.toFixed(2)} m${depth.rawSize ? '' : ` from ${depth.anchors} hits`}`);
  if (depth.parallax)
    parts.push(
      depth.parallax.baseline < 2
        ? 'move the phone sideways'
        : `${depth.parallax.baseline} cm baseline, ${depth.parallax.tracked}% tracked`,
    );
  lines.push(`Depth: ${parts.join(' · ')}`);
  return lines;
}

/** The status lines both panels show above the buttons. */
function statusLines({ inXR, xrLine, features, depth, depthActive, depthMode }) {
  const lines = [];
  if (inXR) {
    const granted = features && Object.keys(FEATURE_NAMES).filter((f) => features.includes(f));
    lines.push(
      granted ? `${xrLine} · ${granted.length ? granted.map((f) => FEATURE_NAMES[f]).join(', ') : 'no camera or depth'}` : xrLine,
    );
  }
  lines.push(...depthLines(depth, depthActive, depthMode));
  return lines;
}

export default function App() {
  const [state, actions] = useAppState();
  useEffect(() => setFilter(state.filter), [state.filter]);
  useKeyboard(actions);
  const depth = useDepthStatus();

  const support = useXRSupport();
  const session = useSyncExternalStore(store.subscribe, getSession);
  const sessionMode = useSyncExternalStore(store.subscribe, getSessionMode);
  const sessionActive = session != null;
  const input = useSyncExternalStore(subscribeLastInput, getLastInput); // (the input last touched: Options → Controls shows it)
  // the element the phone AR session shows over its view (see enterXR)
  const overlayRoot = useRef(null);
  // taps on the panel are for the panel, not also a select in the session
  useEffect(() => {
    const root = overlayRoot.current;
    if (!root) return;
    const onBeforeSelect = (e) => {
      if (e.target.closest?.('.hud')) e.preventDefault();
    };
    root.addEventListener('beforexrselect', onBeforeSelect);
    return () => root.removeEventListener('beforexrselect', onBeforeSelect);
  }, []);
  const xrSupported = Boolean(support.vr || support.ar);
  const phone = useMemo(isPhone, []);
  const headset = useMemo(isHeadsetBrowser, []);
  const passthroughAvailable = Boolean(support.ar) || phone;
  const views = useMemo(() => availableViews({ phone, headset, xrSupported }), [phone, headset, xrSupported]);
  const [screenView, setScreenView] = useState('normal'); // outside XR: 'normal' | 'sbs' | 'sbsFull'
  const [phoneStereo, setPhoneStereo] = useState(true); // phone XR: two lens-corrected eyes
  const [handheld, setHandheld] = useState(false); // the motion-sensor view is showing (phones without AR)
  const inXR = sessionActive || handheld;
  // derived from the session, so the panel can never disagree with what is showing
  const view = inXR ? (phone ? (phoneStereo ? 'phoneViewer' : 'phoneAR') : 'xr') : screenView;
  // Phone AR with the DOM overlay granted: the windowed panel, over the view, in place of the scene's
  const domMenu = view === 'phoneAR' && Boolean(session?.domOverlayState);
  const [error, setError] = useState(null);

  // into an XR view, straight from the tap
  const enterXR = async (stereo) => {
    setError(null);
    let label = 'AR';
    xrOptions.frameBufferScaling = state.xrResolution; // (fixed for the session: see xrResolution.js)
    try {
      if (phone && support.ar) {
        const init = {
          ...PHONE_AR_SESSION_INIT,
          optionalFeatures: [...PHONE_AR_SESSION_INIT.optionalFeatures, 'dom-overlay'],
          domOverlay: { root: overlayRoot.current },
        };
        await enterWith(init, () => store.enterAR());
      }
      else if (phone) {
        enterCardboard({ landscape: stereo }).then((sensors) => {
          if (!sensors) console.warn('[ar-filters] motion sensor access denied; the view will not follow the phone');
        });
        setHandheld(true);
      } else if (support.ar) await enterWith(HEADSET_SESSION_INIT, () => store.enterAR());
      else {
        label = 'VR';
        await enterWith(HEADSET_SESSION_INIT, () => store.enterVR());
      }
    } catch (e) {
      console.error(`[ar-filters] could not start ${label}`, e);
      setError(`Couldn't start ${label}: ${describe(e)}`);
      return false;
    }
    if (store.getState().session) actions.setXRResolutionActive(state.xrResolution);
    return true;
  };
  useEffect(() => {
    if (!sessionActive) actions.setXRResolutionActive(null);
  }, [sessionActive, actions]);
  // XR Resolution changed in a session: once it's let go of (no change for a moment: in XR each
  // press on the track sets it), the session restarts at the new size; if the browser wants a fresh
  // tap for that, the next tap or key goes back in
  const restartingXR = useRef(false);
  useEffect(() => {
    if (!session || handheld || state.xrResolutionActive == null || state.xrResolution === state.xrResolutionActive) return;
    const timer = setTimeout(async () => {
      if (restartingXR.current) return;
      restartingXR.current = true;
      try {
        const ended = new Promise((resolve) => session.addEventListener('end', resolve, { once: true }));
        session.end();
        await ended;
        if ((await enterXR(phoneStereo)) && store.getState().session) return;
        setError('XR Resolution changed: tap anywhere to go back into XR');
        const back = (e) => {
          window.removeEventListener('pointerup', back, true);
          window.removeEventListener('keydown', back, true);
          if (store.getState().session) return;
          e.preventDefault();
          e.stopPropagation();
          enterXR(phoneStereo);
        };
        window.addEventListener('pointerup', back, true);
        window.addEventListener('keydown', back, true);
      } finally {
        restartingXR.current = false;
      }
    }, XR_RESOLUTION_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [session, handheld, state.xrResolution, state.xrResolutionActive]); // eslint-disable-line react-hooks/exhaustive-deps
  // out of XR
  const exitXR = () => {
    if (handheld) {
      exitCardboard();
      setHandheld(false);
    }
    store.getState().session?.end();
  };

  // the motion-sensor view: stereo wants landscape, mono can be held either way
  useEffect(() => {
    if (!handheld) return;
    if (phoneStereo) screen.orientation?.lock?.('landscape').catch(() => {});
    else screen.orientation?.unlock?.();
  }, [handheld, phoneStereo]);
  // leaving fullscreen (back gesture, Esc) also leaves the motion-sensor view
  useEffect(() => {
    if (!handheld) return;
    const onFullscreenChange = () => {
      if (!document.fullscreenElement) setHandheld(false);
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, [handheld]);

  // the page's first click or key lets the sound play; in XR (no clicks) the controllers' presses do
  useEffect(initSound, []);
  useEffect(() => (session ? wakeSoundInXR(session) : undefined), [session]);
  // ...and count as the input last touched (see controlsGuide.js)
  useEffect(() => (session ? watchXRInput(session) : undefined), [session]);
  const onSelect = (id) => {
    // (the menu tick, as in grid-game-threejs: every press, but not each step of a slider's drag)
    if (!id.startsWith(SET_PREFIX) && !id.startsWith(DRAG_PREFIX) && id !== DRAG_END) playTick();
    if (id === MENU_TOGGLE) actions.toggleMenu();
    else if (id === VIEW_TOGGLE) {
      const next = inXR ? 'normal' : viewPanelTarget(env);
      if (next) selectView(next);
    }
    else if (id.startsWith(SECTION_PREFIX)) actions.toggleSection(id.slice(SECTION_PREFIX.length));
    else if (id.startsWith(PICK_PREFIX)) {
      const [dropdownId, index] = id.slice(PICK_PREFIX.length).split(':');
      const choice = dropdownChoices()[dropdownId]?.[Number(index)];
      if (choice === undefined || unavailableReason(env, dropdownId, choice)) return;
      if (dropdownId === 'view') {
        actions.closeDropdown();
        selectView(choice);
      } else actions.pick(dropdownId, choice);
    } else if (id.startsWith(DRAG_PREFIX)) {
      const value = Number(id.slice(`${DRAG_PREFIX}textSize:`.length));
      if (Number.isFinite(value)) actions.dragTextSize(value);
    } else if (id === DRAG_END) actions.commitTextSize();
    else if (id.startsWith(SET_PREFIX)) {
      const [sliderId, value] = id.slice(SET_PREFIX.length).split(':');
      if (SLIDERS.includes(sliderId) && Number.isFinite(Number(value))) actions.set(sliderId, Number(value));
    } else if (DROPDOWNS.includes(id)) actions.toggleDropdown(id);
    else if (TOGGLES.includes(id)) actions.toggle(id);
  };
  const selectView = (next) => {
    const toXR = XR_VIEWS.includes(next);
    if (toXR) setPhoneStereo(next === 'phoneViewer');
    if (toXR && !inXR) {
      // if the session fails to start, the panel carries on from Normal
      setScreenView('normal');
      enterXR(next === 'phoneViewer');
    } else if (!toXR) {
      if (inXR) exitXR();
      setScreenView(next);
    }
  };

  // which XR path is running, shown on the panels
  const xrLine = handheld
    ? `XR: motion sensors only, ${phoneStereo ? 'stereo' : 'mono'}`
    : phone
      ? `XR: phone AR, ${phoneStereo ? 'stereo' : 'mono'}`
      : `XR: headset ${sessionMode === 'immersive-ar' ? 'AR' : 'VR'}`;
  const status = statusLines({
    inXR,
    xrLine,
    features: session?.enabledFeatures,
    depth,
    depthActive: sessionActive && sessionMode === 'immersive-ar',
    depthMode: state.depthMode,
  });
  const env = { xrSupported, passthroughAvailable, checking: !support.checked, phone, views, input };
  const labels = useMemo(
    () => possibleLabels({ xrSupported, passthroughAvailable, views }),
    [xrSupported, passthroughAvailable, views],
  );
  const sliderLabels = useMemo(
    () => possibleSliderLabels({ xrSupported, passthroughAvailable, views }),
    [xrSupported, passthroughAvailable, views],
  );
  const panels = panelModels({ ...state, ...(state.textSizeDragged != null && { textSize: state.textSizeDragged }), view }, env, { status, labels, sliderLabels, inXR });
  const notes = [
    error && { text: error, error: true },
  ].filter(Boolean);

  return (
    <>
      <Canvas flat dpr={[1, 2]} events={sideBySideEvents} camera={{ position: [1.6, 2.2, 1.8], fov: 50, near: 0.05, far: 200 }}>
        <XR store={store}>
          <VSync vsync={state.vsync} />
          <Scene
            state={{ ...state, view, stereo: phoneStereo, handheld, domMenu, passthrough: state.background === 'passthrough' }}
            panels={panels}
            onSelect={onSelect}
            phone={phone}
          />
        </XR>
      </Canvas>
      <div ref={overlayRoot} className="overlay-root">
        {handheld ? (
          <CardboardOverlay split={phoneStereo} onHold={() => {}} onExit={exitXR} />
        ) : (
          (!sessionActive || domMenu) && <Hud panels={panels} notes={notes} onSelect={onSelect} />
        )}
      </div>
    </>
  );
}
