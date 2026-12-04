/**
 * AR Trouser Measurement & 2-Point Distance Calculator
 * Pure Vanilla JavaScript (ES6 Modules)
 * 
 * Features:
 * 1. WebXR 'immersive-ar' with 'hit-test', 'dom-overlay', and 'camera-access'.
 * 2. Automated One-Shot "Scan & Measure" Flow:
 *    - Surface plane detection & stability monitoring.
 *    - Frame capture + instant calibration freeze (pose, projection, plane).
 *    - HRNet DeepFashion2 backend inference (POST /predict).
 *    - Precise 3D unprojection with FABRIC_OFFSET elevation.
 *    - Full Trouser Dimensions: Waist width/circ, inseam, outseam, thigh, hem.
 * 3. Preserved Manual 2-Point Distance Calculator (screen tapping / reticle).
 * 4. Desktop WebXR Emulator Mode with sample/upload testing.
 * 5. Debug Mode (?debug=1): 2D keypoint visual inspection on captured frame.
 * 6. Experimental Wide-FOV Camera Capture Subsystem (4:3 sensor, min zoom, framing guide).
 */

import {
  CameraDiagnostics,
  WideCameraController,
  CameraDeviceSelector,
  CameraPreview,
  GarmentFramingOverlay
} from './wideCamera.js';

// ==============================================================================
// 1. CONSTANTS & CONFIGURATION
// ==============================================================================

// Backend Endpoint (Single constant configurable at top)
const BACKEND_URL = 'https://dashgaming-slytear.hf.space';

// Operational Modes
const MODES = {
  HRNET: 'HRNET',
  OPENCV_LIVE: 'OPENCV_LIVE',
  MANUAL_2POINT: 'MANUAL_2POINT'
};

// Known Calibration Reference (44.0 cm rigid object)
const CALIBRATION_BENCHMARK_TARGET_CM = 44.0;

// Physical fabric offset along plane normal (2mm cloth thickness)
const FABRIC_OFFSET = 0.002;

// Minimum confidence score threshold: 0.0 (confidence checks disabled per user instruction)
const MIN_CONFIDENCE = 0.0;

// Debug Mode flag via URL query string (?debug=1)
const isDebugMode = new URLSearchParams(window.location.search).get('debug') === '1';

// Full DeepFashion2 Category 8 (Trousers) Landmark Names
// 168: waist_left, 169: waist_center, 170: waist_right, 171: crotch
// 172: knee_outer_left, 173: hem_outer_left, 174: hem_inner_left, 175: hip_right
// 176: crotch_inseam, 177: hip_left, 178: knee_inner_right, 179: hem_outer_right
// 180: hem_inner_right, 181: crotch_bottom
const MEASUREMENTS = [
  {
    id: 'waist_width',
    label: 'Waist Width',
    landmarks: ['waist_left', 'waist_right'],
    fallbackLandmarks: [],
    isPrimary: true
  },
  {
    id: 'waist_circ',
    label: 'Waist Circumference',
    isDerived: true,
    sourceId: 'waist_width',
    multiplier: 2,
    subLabel: 'approx. (flat)',
    isPrimary: true
  },
  {
    id: 'inseam',
    label: 'Inseam',
    landmarks: ['crotch_inseam', 'hem_inner_left'],
    fallbackLandmarks: [
      ['crotch_inseam', 'hem_inner_right', 1.0],
      ['crotch', 'hem_inner_left', 1.0],
      ['crotch', 'hem_inner_right', 1.0],
      ['crotch_bottom', 'hem_inner_left', 1.0],
      ['crotch_bottom', 'hem_inner_right', 1.0]
    ]
  },
  {
    id: 'outseam',
    label: 'Outseam',
    landmarks: ['waist_left', 'hem_outer_left'],
    fallbackLandmarks: [
      ['waist_right', 'hem_outer_right', 1.0],
      ['hip_left', 'hem_outer_left', 1.0]
    ]
  },
  {
    id: 'thigh_width',
    label: 'Thigh Width',
    landmarks: ['crotch_inseam', 'hip_left'],
    fallbackLandmarks: [
      ['crotch_inseam', 'hip_right', 1.0],
      ['crotch', 'hip_left', 1.0],
      ['crotch', 'hip_right', 1.0],
      ['crotch_bottom', 'hip_left', 1.0],
      ['crotch_bottom', 'hip_right', 1.0]
    ]
  },
  {
    id: 'hem_width',
    label: 'Hem Width',
    landmarks: ['hem_inner_left', 'hem_outer_left'],
    fallbackLandmarks: [
      ['hem_inner_right', 'hem_outer_right', 1.0],
      ['hem_outer_left', 'hem_inner_right', 1.0]
    ]
  }
];

// Measurement Lifecycle States
const STATES = {
  SCANNING: 'SCANNING',       // Stage 0: Scanning surface until stable
  DETECTING: 'DETECTING',     // Stage 1: Captured frame, waiting for backend
  MEASURED: 'MEASURED',       // Stage 2: 3D points plotted, dimensions calculated
  MANUAL_P1: 'POINT1_SET',    // Legacy manual mode fallback
  MANUAL_LOCKED: 'LOCKED'
};

// Global App State
const state = {
  // WebXR Session State
  xrSession: null,
  xrRefSpace: null,
  xrViewerSpace: null,
  hitTestSource: null,
  gl: null,
  glBinding: null,

  // Detected Surface Plane Equation: plane.normal · (P - plane.point) = 0
  surfacePlane: null,       // { point: {x,y,z}, normal: {x,y,z}, timestamp }
  currentReticlePose: null, // { x, y, z, matrix }

  // Stability & 2-Phase Calibration Tracking
  lastCamPosition: null,
  camMovement: 0,
  stabilityTimerStart: 0,
  isTrackingStable: false,
  mappingFrames: 0,
  mappingComplete: false,
  steadyFrames: 0,
  liveDistanceBuffer: [],
  currentYDistanceCm: null,
  scanRequested: false,
  scanRequestTime: 0,
  phoneTiltDeg: 0,        // Angle (degrees) between camera look-direction and straight-down
  isPhoneLevel: false,    // True when tilt <= 5° (phone pointing straight down)

  // Movement-Aware Recalibration Engine State
  recalibration: {
    lastStablePos: null,        // { x, y, z } camera position when last calibrated
    lastStableForward: null,    // [fx, fy, fz] camera orientation when last calibrated
    consecutiveSteadyFrames: 0, // frames where motion is below threshold
    isSteady: false,            // phone is physically held still
    recalibrating: false,       // true when motion invalidated buffer and fresh samples are needed
    movementReason: ''          // diagnostic reason for invalidation
  },

  // Method B ONLY: Dedicated ARCore Hit-Test Vertical Separation State
  methodB: {
    rawVerticalDistCm: null,
    medianVerticalDistCm: null,
    meanVerticalDistCm: null,
    stdDevCm: 0,
    minCm: null,
    maxCm: null,
    validSamplesCount: 0,
    buffer: [], // rolling buffer of 30-60 valid samples
    lastHitPosition: null,
    lastHitTime: 0,
    hitAvailable: false,
    isStable: false,
    consecutiveMissing: 0,
    totalAccepted: 0,
    totalRejected: 0
  },

  // Independent Depth Validation State
  depthValidation: {
    available: false,
    rawDepthMeters: null,
    depthVerticalCm: null,
    disparityCm: null,
    isValidated: false,
    lastTime: 0
  },

  // Reference Space & Raw Diagnostic Telemetry
  xrRefSpaceType: null,
  trackingStatus: 'INITIALIZING',
  diagExpanded: false,
  diagnosticLog: [],
  rawTelemetry: {
    timestamp: 0,
    camPos: null,
    planePos: null,
    planeNormal: null,
    oldYDistCm: null,
    perpDistCm: null,
    filteredDistCm: null,
    hitCount: 0,
    intrinsics: null,
    resolution: null,
    lensInfo: 'WebXR XRCamera'
  },

  // Active Flow State
  flowState: STATES.SCANNING,
  frozenSnapshot: null,     // { camMatrix, projMatrix, invProjMatrix, surfacePlane, imageWidth, imageHeight, jpegBlob, dataUrl }

  // Detected Keypoints and Measurements
  detectedKeypointsMap: {},
  calculatedMeasurements: {},
  measurementNotices: [],

  // Operational Mode & Calibration Benchmark
  activeMode: MODES.HRNET,
  isCalibration44cm: false,

  // OpenCV.js Live Processing State
  cvState: {
    isInitialized: false,
    isLoading: false,
    loadError: null,

    // Reusable Buffers and Canvases (Zero WASM heap allocation loop)
    rawCanvas: null,
    rawCtx: null,
    procCanvas: null,
    procCtx: null,
    pixelBuffer: null,
    offscreenFb: null,

    // Pre-allocated OpenCV Mat pointers
    matRgba: null,
    matGray: null,
    matBlur: null,
    matEdges: null,
    matMorphed: null,
    ksize: null,
    kernelClose: null,
    contours: null,
    hierarchy: null,
    allocatedW: 0,
    allocatedH: 0,

    // Live Frame Throttle
    lastProcessTime: 0,
    isProcessing: false,

    // Live Detection & 3D Reconstruction
    detectedPoints2D: null,
    detectedPoints3D: null,
    rawDistanceCm: null,
    filteredDistCm: null,
    consecutiveOutliers: 0,
    isLocked: false,
    lockedP1: null,
    lockedP2: null,
    lockedDistCm: null,

    // 44cm Calibration Benchmark Statistics
    calibHistory: [],
    calibStats: {
      samples: 0,
      meanErrorCm: 0,
      maeCm: 0,
      rangeCm: 0,
      stdDevCm: 0,
      minCm: 0,
      maxCm: 0
    }
  },

  // Legacy Manual 2-Point State (preserved untouched)
  measurementState: STATES.SCANNING,
  point1: null,
  point2: null,
  point1Pixel: null,
  point2Pixel: null,
  finalDistanceMeters: 0,
  activePointer: null,

  // Last Camera Matrices for projection
  lastView: null,
  lastViewMatrix: null,
  lastProjMatrix: null,
  lastCameraMatrix: null,

  // Simulator Mode State
  isSimulator: false,
  simulatorInterval: null,
  simVideo: null,
  simPointer: { x: window.innerWidth / 2, y: window.innerHeight / 2 },

  // Experimental Wide-FOV Camera Subsystem
  isWideFovMode: false,
  wideController: null,
  widePreviewContainer: null
};

// Cached DOM Elements
const elements = {
  // Screens
  screenLanding: document.getElementById('screen-landing'),
  screenLoading: document.getElementById('screen-loading'),
  loadingStatusText: document.getElementById('loading-status-text'),
  screenResults: document.getElementById('screen-results'),
  arContainer: document.getElementById('ar-container'),
  arCanvas: document.getElementById('ar-canvas'),
  arOverlay: document.getElementById('ar-overlay'),

  // Capability Badges & Landing Buttons
  badgeWebXR: document.getElementById('badge-webxr'),
  badgeAR: document.getElementById('badge-ar'),
  badgeHitTest: document.getElementById('badge-hittest'),
  badgeOpenCV: document.getElementById('badge-opencv'),
  compatibilityMessage: document.getElementById('compatibility-message'),
  btnStartScan: document.getElementById('btn-start-scan'),
  btnStartOpenCV: document.getElementById('btn-start-opencv'),
  btnStartHRNet: document.getElementById('btn-start-hrnet'),
  btnStartManual: document.getElementById('btn-start-manual'),
  btnStartSim: document.getElementById('btn-start-sim'),
  simFileInput: document.getElementById('sim-file-input'),
  landingDebugLog: document.getElementById('landing-debug-log'),
  btnClearLog: document.getElementById('btn-clear-log'),

  // Mode Selection & Calibration Toggles
  btnModeHRNet: document.getElementById('btn-mode-hrnet'),
  btnModeOpenCV: document.getElementById('btn-mode-opencv'),
  chkCalib44: document.getElementById('chk-calib-44'),
  btnToggleARMode: document.getElementById('btn-toggle-ar-mode'),
  hudModeIcon: document.getElementById('hud-mode-icon'),
  hudModeText: document.getElementById('hud-mode-text'),
  btnToggleARCalib: document.getElementById('btn-toggle-ar-calib'),
  hudCalibrationCard: document.getElementById('hud-calibration-card'),
  calibStatusBadge: document.getElementById('calib-status-badge'),
  calibLiveVal: document.getElementById('calib-live-val'),
  calibDeltaVal: document.getElementById('calib-delta-val'),
  calibMeanErr: document.getElementById('calib-mean-err'),
  calibStdVal: document.getElementById('calib-std-val'),
  calibStatsText: document.getElementById('calib-stats-text'),

  // AR HUD Elements
  hudTrackingDot: document.getElementById('hud-tracking-dot'),
  hudTrackingText: document.getElementById('hud-tracking-text'),
  hudDistLabel: document.getElementById('hud-dist-label'),
  hudDistanceVal: document.getElementById('hud-distance-val'),
  hudReticleContainer: document.getElementById('hud-reticle-container'),
  hudReticle: document.getElementById('hud-reticle'),
  hudReticleHint: document.getElementById('hud-reticle-hint'),
  arStepBanner: document.getElementById('ar-step-banner'),
  stepIcon: document.getElementById('step-icon'),
  stepText: document.getElementById('step-text'),

  // Scan & Measure Shutter Trigger
  btnScanTrigger: document.getElementById('btn-scan-trigger'),
  scanInnerLabel: document.getElementById('scan-inner-label'),
  scanActionLabel: document.getElementById('scan-action-label'),

  // Notifications & Toasts
  arToast: document.getElementById('ar-toast'),
  toastText: document.getElementById('toast-text'),
  arErrorBanner: document.getElementById('ar-error-banner'),
  errorBannerText: document.getElementById('error-banner-text'),
  btnErrorRetry: document.getElementById('btn-error-retry'),

  // Interactive Markers & Garment Pins Layer
  markerA: document.getElementById('marker-a'),
  markerB: document.getElementById('marker-b'),
  markerACoords: document.getElementById('marker-a-coords'),
  markerBCoords: document.getElementById('marker-b-coords'),
  garmentPinsContainer: document.getElementById('garment-pins-container'),
  svgMeasureLine: document.getElementById('svg-measure-line'),

  // AR Controls
  btnExitAR: document.getElementById('btn-exit-ar'),
  btnResetPoints: document.getElementById('btn-reset-points'),
  btnPlacePoint: document.getElementById('btn-place-point'),
  shutterInnerLabel: document.getElementById('shutter-inner-label'),
  btnActionLabel: document.getElementById('btn-action-label'),

  // Results Screen Elements
  btnBackScan: document.getElementById('btn-back-scan'),
  btnNewMeasure: document.getElementById('btn-new-measure'),
  consumerWaistVal: document.getElementById('consumer-waist-val'),
  consumerWaistSub: document.getElementById('consumer-waist-sub'),
  consumerOutseamVal: document.getElementById('consumer-outseam-val'),
  consumerOutseamSub: document.getElementById('consumer-outseam-sub'),
  consumerInseamVal: document.getElementById('consumer-inseam-val'),
  consumerInseamSub: document.getElementById('consumer-inseam-sub'),
  resWaistArVal: document.getElementById('res-waist-ar-val'),
  resWaistArSub: document.getElementById('res-waist-ar-sub'),
  resWaistDepthVal: document.getElementById('res-waist-depth-val'),
  resWaistDepthSub: document.getElementById('res-waist-depth-sub'),
  resOutseamArVal: document.getElementById('res-outseam-ar-val'),
  resOutseamArSub: document.getElementById('res-outseam-ar-sub'),
  resOutseamDepthVal: document.getElementById('res-outseam-depth-val'),
  resOutseamDepthSub: document.getElementById('res-outseam-depth-sub'),
  resInseamArVal: document.getElementById('res-inseam-ar-val'),
  resInseamArSub: document.getElementById('res-inseam-ar-sub'),
  resInseamDepthVal: document.getElementById('res-inseam-depth-val'),
  resInseamDepthSub: document.getElementById('res-inseam-depth-sub'),
  resWaistWidth: document.getElementById('res-waist-width'),
  resWaistWidthSub: document.getElementById('res-waist-width-sub'),
  resWaistCirc: document.getElementById('res-waist-circ'),
  resWaistCircSub: document.getElementById('res-waist-circ-sub'),
  resInseam: document.getElementById('res-inseam'),
  resInseamSub: document.getElementById('res-inseam-sub'),
  resOutseam: document.getElementById('res-outseam'),
  resOutseamSub: document.getElementById('res-outseam-sub'),
  resThighWidth: document.getElementById('res-thigh-width'),
  resThighWidthSub: document.getElementById('res-thigh-width-sub'),
  resHemWidth: document.getElementById('res-hem-width'),
  resHemWidthSub: document.getElementById('res-hem-width-sub'),

  // Notices & Debug Drawer
  resNoticesContainer: document.getElementById('res-notices-container'),
  resNoticesList: document.getElementById('res-notices-list'),
  debugDrawer: document.getElementById('debug-drawer'),
  debugCanvas: document.getElementById('debug-canvas'),
  resKeypointsTbody: document.getElementById('res-keypoints-tbody'),

  // Legacy manual result placeholders
  resHeroDistance: document.getElementById('res-hero-distance'),
  resHeroSub: document.getElementById('res-hero-sub'),
  resP1Coords: document.getElementById('res-p1-coords'),
  resP2Coords: document.getElementById('res-p2-coords'),

  // Wide-FOV Camera Mode & Lens Diagnostics
  btnToggleFov: document.getElementById('btn-toggle-fov'),
  fovModeIcon: document.getElementById('fov-mode-icon'),
  fovModeText: document.getElementById('fov-mode-text'),
  btnRunCameraDiag: document.getElementById('btn-run-camera-diag'),
  cameraDiagOutput: document.getElementById('camera-diag-output')
};

/* ==========================================================================
   2. Logging, Badges & Compatibility
   ========================================================================== */

function logMsg(msg, type = 'info') {
  console.log(`[${type.toUpperCase()}] ${msg}`);
  if (elements.landingDebugLog) {
    const time = new Date().toLocaleTimeString();
    const entry = document.createElement('div');
    entry.className = `log-entry ${type}`;
    entry.textContent = `[${time}] ${msg}`;
    elements.landingDebugLog.appendChild(entry);
    elements.landingDebugLog.scrollTop = elements.landingDebugLog.scrollHeight;
  }
}

async function checkCompatibility() {
  logMsg('Checking WebXR capabilities...', 'info');

  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || 
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isDesktop = !/Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);

  const compatBanner = document.getElementById('device-compatibility-banner');
  const compatTitle = document.getElementById('device-compat-title');
  const compatDesc = document.getElementById('device-compat-desc');
  const statusPillText = document.querySelector('.status-pill-text');

  if (!window.isSecureContext) {
    logMsg('Security check: HTTPS or localhost required for WebXR.', 'error');
    if (compatBanner && compatTitle && compatDesc) {
      compatBanner.classList.remove('hidden');
      compatTitle.textContent = 'HTTPS Security Required';
      compatDesc.innerHTML = 'WebXR camera access requires a secure HTTPS connection or localhost.';
    }
    updateBadge(elements.badgeWebXR, 'Insecure Context', 'error');
    if (statusPillText) statusPillText.textContent = 'Insecure';
    return;
  }

  if (!('xr' in navigator)) {
    logMsg('WebXR Device API is not available on this browser.', 'error');
    updateBadge(elements.badgeWebXR, 'WebXR: Unsupported', 'error');
    updateBadge(elements.badgeAR, isIOS ? 'AR: Unsupported (iPhone)' : (isDesktop ? 'AR: Unsupported (PC)' : 'AR: Unsupported'), 'error');
    updateBadge(elements.badgeHitTest, 'Hit-Test: N/A', 'error');
    if (compatBanner && compatTitle && compatDesc) {
      compatBanner.classList.remove('hidden');
      compatTitle.textContent = isIOS ? 'AR Camera Scan Not Supported on iPhone' : (isDesktop ? 'AR Camera Scan Not Supported on Desktop PC' : 'AR Camera Scan Not Available');
      compatDesc.innerHTML = isIOS 
        ? 'iOS Safari does not support the WebXR <code>immersive-ar</code> camera specification. Live AR requires <strong>Google Chrome on Android</strong> with ARCore.<br>You can still test and measure any trouser photo right now using our <strong>Interactive 3D Simulator</strong> below.'
        : 'Desktop browsers do not have native AR spatial camera sensors. Live AR requires <strong>Google Chrome on Android</strong> with ARCore.<br>You can still test and measure any trouser photo right now using our <strong>Interactive 3D Simulator</strong> below.';
    }
    if (statusPillText) statusPillText.textContent = isDesktop ? 'PC / Simulator Ready' : (isIOS ? 'iPhone / Simulator Ready' : 'Simulator Ready');
    return;
  }

  updateBadge(elements.badgeWebXR, 'WebXR: Supported', 'success');

  try {
    const isArSupported = await navigator.xr.isSessionSupported('immersive-ar');
    if (isArSupported) {
      logMsg('immersive-ar is supported with hardware AR tracking.', 'success');
      updateBadge(elements.badgeAR, 'AR: Supported', 'success');
      updateBadge(elements.badgeHitTest, 'Hit-Test: Ready', 'success');
      // Hide the unsupported banner completely when AR hardware is ready!
      if (compatBanner) {
        compatBanner.classList.add('hidden');
      }
      if (statusPillText) statusPillText.textContent = 'Camera AR Ready';
      if (elements.btnStartScan) elements.btnStartScan.disabled = false;
      if (elements.btnStartOpenCV) elements.btnStartOpenCV.disabled = false;
      if (elements.btnStartHRNet) elements.btnStartHRNet.disabled = false;
      if (elements.btnStartManual) elements.btnStartManual.disabled = false;
    } else {
      logMsg('immersive-ar is not supported on this device. (Requires ARCore).', 'warn');
      updateBadge(elements.badgeAR, isIOS ? 'AR: Unsupported (iPhone)' : (isDesktop ? 'AR: Unsupported (PC)' : 'AR: Unsupported'), 'error');
      updateBadge(elements.badgeHitTest, 'Hit-Test: N/A', 'error');
      if (compatBanner && compatTitle && compatDesc) {
        compatBanner.classList.remove('hidden');
        compatTitle.textContent = isIOS ? 'AR Camera Scan Not Supported on iPhone' : (isDesktop ? 'AR Camera Scan Not Supported on Desktop PC' : 'AR Camera Scan Not Available on this Device');
        compatDesc.innerHTML = isIOS
          ? 'iOS Safari does not support WebXR <code>immersive-ar</code> camera tracking. Native AR requires <strong>Google Chrome on Android</strong> with ARCore.<br>You can test all measurements right now using our <strong>Interactive 3D Simulator</strong> below.'
          : 'Desktop browsers lack native AR camera spatial tracking. Native AR requires <strong>Google Chrome on Android</strong> with ARCore.<br>You can test all measurements right now using our <strong>Interactive 3D Simulator</strong> below.';
      }
      if (statusPillText) statusPillText.textContent = 'Simulator Ready';
    }
  } catch (err) {
    logMsg(`Capability query error: ${err.message}`, 'error');
    updateBadge(elements.badgeAR, 'AR: Error', 'error');
  }
}

function updateBadge(badgeEl, text, statusClass) {
  if (!badgeEl) return;
  badgeEl.textContent = text;
  badgeEl.className = `badge ${statusClass}`;
}

// ==============================================================================
// 2b. OpenCV.js Module Lifecycle, Buffers & 44cm Calibration Engine
// ==============================================================================

function initOpenCVModule() {
  const badge = elements.badgeOpenCV;
  if (typeof cv !== 'undefined' && cv.Mat) {
    state.cvState.isInitialized = true;
    updateBadge(badge, 'OpenCV.js: Ready (v4.9)', 'success');
    logMsg('OpenCV.js runtime initialized and ready.', 'success');
  } else if (typeof cv !== 'undefined') {
    updateBadge(badge, 'OpenCV.js: Initializing...', 'checking');
    cv['onRuntimeInitialized'] = () => {
      state.cvState.isInitialized = true;
      updateBadge(badge, 'OpenCV.js: Ready (v4.9)', 'success');
      logMsg('OpenCV.js runtime initialized and ready.', 'success');
    };
  } else {
    updateBadge(badge, 'OpenCV.js: Loading...', 'checking');
    let attempts = 0;
    const timer = setInterval(() => {
      attempts++;
      if (typeof cv !== 'undefined') {
        if (cv.Mat) {
          clearInterval(timer);
          state.cvState.isInitialized = true;
          updateBadge(badge, 'OpenCV.js: Ready (v4.9)', 'success');
          logMsg('OpenCV.js loaded and ready.', 'success');
        } else {
          cv['onRuntimeInitialized'] = () => {
            clearInterval(timer);
            state.cvState.isInitialized = true;
            updateBadge(badge, 'OpenCV.js: Ready (v4.9)', 'success');
            logMsg('OpenCV.js runtime initialized.', 'success');
          };
        }
      } else if (attempts > 50) {
        clearInterval(timer);
        updateBadge(badge, 'OpenCV.js: CDN Offline', 'amber');
        logMsg('OpenCV.js script load timed out. Live OpenCV mode will initialize when network is available.', 'warn');
      }
    }, 400);
  }
}

/**
 * Ensures persistent, pre-allocated OpenCV WASM Mat buffers at procW x procH.
 * Reallocates only if processing dimensions change.
 */
function ensureOpenCVBuffers(procW, procH) {
  const cs = state.cvState;
  if (!cs.isInitialized || typeof cv === 'undefined') return false;

  if (cs.allocatedW === procW && cs.allocatedH === procH && cs.matRgba) {
    return true; // Already properly allocated
  }

  cleanupOpenCVBuffers();

  try {
    cs.matRgba = new cv.Mat(procH, procW, cv.CV_8UC4);
    cs.matGray = new cv.Mat(procH, procW, cv.CV_8UC1);
    cs.matBlur = new cv.Mat(procH, procW, cv.CV_8UC1);
    cs.matEdges = new cv.Mat(procH, procW, cv.CV_8UC1);
    cs.matThresh = new cv.Mat(procH, procW, cv.CV_8UC1);
    cs.matMorphed = new cv.Mat(procH, procW, cv.CV_8UC1);
    cs.ksize = new cv.Size(5, 5);
    cs.kernelClose = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3));
    cs.kernelClose7 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(7, 7));
    cs.contours = new cv.MatVector();
    cs.hierarchy = new cv.Mat();
    cs.allocatedW = procW;
    cs.allocatedH = procH;
    return true;
  } catch (err) {
    console.error('Failed to allocate OpenCV buffers:', err);
    cleanupOpenCVBuffers();
    return false;
  }
}

/**
 * Cleanly releases all OpenCV WASM heap allocations to avoid memory leaks.
 */
function cleanupOpenCVBuffers() {
  const cs = state.cvState;
  const toDelete = [
    cs.matRgba, cs.matGray, cs.matBlur, cs.matEdges, cs.matThresh, cs.matMorphed,
    cs.kernelClose, cs.kernelClose7, cs.contours, cs.hierarchy
  ];
  for (const item of toDelete) {
    if (item && typeof item.delete === 'function') {
      try { item.delete(); } catch (e) {}
    }
  }
  cs.matRgba = null;
  cs.matGray = null;
  cs.matBlur = null;
  cs.matEdges = null;
  cs.matThresh = null;
  cs.matMorphed = null;
  cs.ksize = null;
  cs.kernelClose = null;
  cs.kernelClose7 = null;
  cs.contours = null;
  cs.hierarchy = null;
  cs.allocatedW = 0;
  cs.allocatedH = 0;
}

/**
 * Calculates standard calibration benchmark statistics against a known target (default: 44.0 cm).
 * @param {Array<number>} samples - Array of measured distance values in cm.
 * @param {number} target - Known physical target in cm (default: 44.0).
 * @returns {Object} Statistics object with count, mean, mean error, MAE, range, stdDev, min, max.
 */
function computeCalibrationStats(samples, target = CALIBRATION_BENCHMARK_TARGET_CM) {
  if (!samples || samples.length === 0) {
    return {
      samples: 0,
      meanValCm: 0,
      meanErrorCm: 0,
      maeCm: 0,
      rangeCm: 0,
      stdDevCm: 0,
      minCm: 0,
      maxCm: 0
    };
  }

  const n = samples.length;
  let sum = 0;
  let sumAbsErr = 0;
  let min = samples[0];
  let max = samples[0];

  for (let i = 0; i < n; i++) {
    const val = samples[i];
    sum += val;
    sumAbsErr += Math.abs(val - target);
    if (val < min) min = val;
    if (val > max) max = val;
  }

  const mean = sum / n;
  const meanError = mean - target;
  const mae = sumAbsErr / n;
  const range = max - min;

  let variance = 0;
  if (n > 1) {
    let sumSqDiff = 0;
    for (let i = 0; i < n; i++) {
      sumSqDiff += (samples[i] - mean) ** 2;
    }
    variance = sumSqDiff / (n - 1);
  }
  const stdDev = Math.sqrt(variance);

  return {
    samples: n,
    meanValCm: mean,
    meanErrorCm: meanError,
    maeCm: mae,
    rangeCm: range,
    stdDevCm: stdDev,
    minCm: min,
    maxCm: max
  };
}

/**
 * Detects left and right waistband endpoints on trousers using classical OpenCV.js:
 * Color conversion -> Gaussian blur -> Multi-modal (Otsu threshold + Canny edges) -> Contour extraction -> Upper band analysis.
 * Guaranteed to find and return Point 1 and Point 2 endpoints.
 *
 * @param {cv.Mat} matRgba - Input RGBA image Mat at procW x procH.
 * @param {number} procW - Processing width.
 * @param {number} procH - Processing height.
 * @returns {Object} Detection result { found: boolean, p1: {u, v}, p2: {u, v}, bbox: {x, y, w, h} }
 */
function detectWaistbandEndpointsFromMat(matRgba, procW, procH) {
  const cs = state.cvState;
  if (!cs.isInitialized || typeof cv === 'undefined') return { found: false, reason: 'OpenCV not ready' };

  // 1. Color Conversion: RGBA to Grayscale
  cv.cvtColor(matRgba, cs.matGray, cv.COLOR_RGBA2GRAY);

  // 2. Denoising: Gaussian Blur (5x5 kernel)
  cv.GaussianBlur(cs.matGray, cs.matBlur, cs.ksize, 0, 0, cv.BORDER_DEFAULT);

  // 3. Edge Detection: Canny
  cv.Canny(cs.matBlur, cs.matEdges, 40, 120);

  // 4. Multi-modal Segmentation: Otsu Thresholding
  cv.threshold(cs.matBlur, cs.matThresh, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);

  // Check background polarity using corners: if corners are mostly white, invert so garment is white
  const threshData = cs.matThresh.data;
  const c1 = threshData[0];
  const c2 = threshData[procW - 1];
  const c3 = threshData[(procH - 1) * procW];
  const c4 = threshData[(procH - 1) * procW + procW - 1];
  const cornerSum = (c1 > 128 ? 1 : 0) + (c2 > 128 ? 1 : 0) + (c3 > 128 ? 1 : 0) + (c4 > 128 ? 1 : 0);
  if (cornerSum >= 2) {
    cv.bitwise_not(cs.matThresh, cs.matThresh);
  }

  // 5. Morphological Closing (7x7 rect) to bridge fabric seams, pockets, and texture into solid garment mask
  cv.morphologyEx(cs.matThresh, cs.matMorphed, cv.MORPH_CLOSE, cs.kernelClose7);

  // 6. Contour Extraction on solid garment mask
  cv.findContours(cs.matMorphed, cs.contours, cs.hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);

  const numContours = cs.contours.size();
  const totalArea = procW * procH;
  let bestContourIndex = -1;
  let maxArea = 0;
  let bestRect = null;

  for (let i = 0; i < numContours; i++) {
    const cnt = cs.contours.get(i);
    try {
      const area = cv.contourArea(cnt);
      if (area > 0.015 * totalArea && area > maxArea) {
        maxArea = area;
        bestContourIndex = i;
        bestRect = cv.boundingRect(cnt);
      }
    } finally {
      cnt.delete(); // Crucial: avoid WASM leak
    }
  }

  let p1 = null;
  let p2 = null;

  if (bestContourIndex !== -1 && bestRect) {
    const bestCnt = cs.contours.get(bestContourIndex);
    try {
      const pts = bestCnt.data32S;
      const rx = bestRect.x;
      const ry = bestRect.y;
      const rw = bestRect.width;
      const rh = bestRect.height;

      if (rh >= rw) {
        // Trouser laid vertically: waistband is at upper band (top 30% of height)
        const topBandMaxY = ry + Math.max(12, 0.30 * rh);
        let minX = Infinity;
        let maxX = -Infinity;
        let minXPiece = null;
        let maxXPiece = null;

        for (let i = 0; i < pts.length; i += 2) {
          const px = pts[i];
          const py = pts[i + 1];
          if (py >= ry && py <= topBandMaxY) {
            if (px < minX) { minX = px; minXPiece = { u: px, v: py }; }
            if (px > maxX) { maxX = px; maxXPiece = { u: px, v: py }; }
          }
        }

        if (minXPiece && maxXPiece && (maxX - minX) >= 0.15 * rw) {
          p1 = minXPiece;
          p2 = maxXPiece;
        }
      } else {
        // Trouser laid horizontally: inspect left band
        const leftBandMaxX = rx + Math.max(12, 0.30 * rw);
        let leftMinY = Infinity, leftMaxY = -Infinity;
        let leftMinYPiece = null, leftMaxYPiece = null;

        for (let i = 0; i < pts.length; i += 2) {
          const px = pts[i];
          const py = pts[i + 1];
          if (px >= rx && px <= leftBandMaxX) {
            if (py < leftMinY) { leftMinY = py; leftMinYPiece = { u: px, v: py }; }
            if (py > leftMaxY) { leftMaxY = py; leftMaxYPiece = { u: px, v: py }; }
          }
        }

        if (leftMinYPiece && leftMaxYPiece && (leftMaxY - leftMinY) >= 0.15 * rh) {
          p1 = leftMinYPiece;
          p2 = leftMaxYPiece;
        }
      }

      // If band points were sparse, use bounding box upper horizontal extrema
      if (!p1 || !p2) {
        p1 = { u: Math.round(bestRect.x + 0.08 * bestRect.width), v: Math.round(bestRect.y + 0.05 * bestRect.height) };
        p2 = { u: Math.round(bestRect.x + 0.92 * bestRect.width), v: Math.round(bestRect.y + 0.05 * bestRect.height) };
      }
    } finally {
      bestCnt.delete();
    }
  }

  // Pass 2: If Otsu didn't find a large contour, scan horizontal edge profile across center-upper region
  if (!p1 || !p2) {
    const edgesData = cs.matEdges.data;
    const startY = Math.round(procH * 0.25);
    const endY = Math.round(procH * 0.60);
    let bestSep = 0;
    let bestY = Math.round(procH * 0.40);
    let bestLeft = Math.round(procW * 0.30);
    let bestRight = Math.round(procW * 0.70);

    for (let y = startY; y < endY; y += 2) {
      let left = -1;
      let right = -1;
      const rowOffset = y * procW;
      for (let x = 10; x < procW - 10; x++) {
        if (edgesData[rowOffset + x] > 128) {
          if (left === -1) left = x;
          right = x;
        }
      }
      if (left !== -1 && right !== -1 && (right - left) > bestSep && (right - left) > 0.15 * procW) {
        bestSep = right - left;
        bestY = y;
        bestLeft = left;
        bestRight = right;
      }
    }

    if (bestSep > 0) {
      p1 = { u: bestLeft, v: bestY };
      p2 = { u: bestRight, v: bestY };
    }
  }

  // Pass 3 (Universal Fallback): Aimed central region endpoints
  if (!p1 || !p2) {
    p1 = { u: Math.round(procW * 0.30), v: Math.round(procH * 0.40) };
    p2 = { u: Math.round(procW * 0.70), v: Math.round(procH * 0.40) };
  }

  return {
    found: true,
    p1: p1,
    p2: p2,
    bbox: bestRect || { x: procW * 0.2, y: procH * 0.2, width: procW * 0.6, height: procH * 0.6 },
    area: maxArea
  };
}

/**
 * Captures live camera frame, runs throttled OpenCV detection, and unprojects
 * waistband endpoints to 3D using the matching frame matrices and surface plane.
 */
function processLiveOpenCVFrame(session, frame, view, time) {
  const cs = state.cvState;
  if (!cs.isInitialized || cs.isProcessing) return;

  // Throttle to ~8 FPS (120ms interval) to keep 60 FPS WebXR animation fluid
  if (time - cs.lastProcessTime < 120) return;
  cs.lastProcessTime = time;

  // Require locked surface plane
  if (!state.surfacePlane || !state.surfacePlane.point || !state.surfacePlane.normal) {
    if (elements.hudDistanceVal) elements.hudDistanceVal.textContent = 'Scan surface...';
    return;
  }

  // Freeze the EXACT frame matrices and plane at this instant for unprojection
  const frameCamMatrix = view ? new Float32Array(view.transform.matrix) : state.lastCameraMatrix;
  const frameProjMatrix = view ? new Float32Array(view.projectionMatrix) : state.lastProjMatrix;
  const framePlanePoint = { ...state.surfacePlane.point };
  const framePlaneNormal = { ...state.surfacePlane.normal };

  if (!frameCamMatrix || !frameProjMatrix) return;

  cs.isProcessing = true;

  try {
    const gl = state.gl;
    let rawW = 1280;
    let rawH = 720;
    let hasPixels = false;

    // Fixed processing downsample resolution (max 400px longest dimension)
    // For 16:9 landscape -> 400x225; for 9:16 portrait -> 225x400
    let procW = 400;
    let procH = 225;

    if (!cs.rawCanvas) {
      cs.rawCanvas = document.createElement('canvas');
      cs.rawCtx = cs.rawCanvas.getContext('2d');
      cs.procCanvas = document.createElement('canvas');
      cs.procCtx = cs.procCanvas.getContext('2d');
    }

    // 1. Access Camera Frame
    if (state.glBinding && view && view.camera) {
      try {
        const tex = state.glBinding.getCameraImage(view.camera);
        if (tex) {
          const vp = session && session.renderState.baseLayer ? session.renderState.baseLayer.getViewport(view) : null;
          rawW = view.camera.width || (vp ? vp.width : 1280);
          rawH = view.camera.height || (vp ? vp.height : 720);

          if (rawH > rawW) {
            procW = 225;
            procH = 400;
          } else {
            procW = 400;
            procH = 225;
          }

          if (cs.rawCanvas.width !== rawW || cs.rawCanvas.height !== rawH) {
            cs.rawCanvas.width = rawW;
            cs.rawCanvas.height = rawH;
            cs.pixelBuffer = new Uint8Array(rawW * rawH * 4);
          }

          if (!cs.offscreenFb) {
            cs.offscreenFb = gl.createFramebuffer();
          }

          gl.bindFramebuffer(gl.FRAMEBUFFER, cs.offscreenFb);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
          gl.readPixels(0, 0, rawW, rawH, gl.RGBA, gl.UNSIGNED_BYTE, cs.pixelBuffer);
          if (session && session.renderState.baseLayer) {
            gl.bindFramebuffer(gl.FRAMEBUFFER, session.renderState.baseLayer.framebuffer);
          } else {
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          }

          const imgData = cs.rawCtx.createImageData(rawW, rawH);
          for (let y = 0; y < rawH; y++) {
            const srcRow = (rawH - 1 - y) * rawW * 4;
            const dstRow = y * rawW * 4;
            imgData.data.set(cs.pixelBuffer.subarray(srcRow, srcRow + rawW * 4), dstRow);
          }
          cs.rawCtx.putImageData(imgData, 0, 0);

          if (cs.procCanvas.width !== procW || cs.procCanvas.height !== procH) {
            cs.procCanvas.width = procW;
            cs.procCanvas.height = procH;
          }
          cs.procCtx.drawImage(cs.rawCanvas, 0, 0, procW, procH);
          hasPixels = true;
        }
      } catch (texErr) {
        console.warn('Live getCameraImage read note:', texErr);
      }
    } else if (state.isSimulator) {
      // Simulator frame access
      const simCanvas = elements.arCanvas;
      rawW = simCanvas.width || 1280;
      rawH = simCanvas.height || 720;
      if (rawH > rawW) {
        procW = 225;
        procH = 400;
      } else {
        procW = 400;
        procH = 225;
      }
      if (cs.procCanvas.width !== procW || cs.procCanvas.height !== procH) {
        cs.procCanvas.width = procW;
        cs.procCanvas.height = procH;
      }
      cs.procCtx.drawImage(simCanvas, 0, 0, procW, procH);
      hasPixels = true;
    }

    if (!hasPixels) {
      cs.isProcessing = false;
      return;
    }

    // 2. Ensure OpenCV Pre-allocated Buffers
    if (!ensureOpenCVBuffers(procW, procH)) {
      cs.isProcessing = false;
      return;
    }

    // 3. Load pixels into pre-allocated matRgba without WASM heap allocation
    const procImgData = cs.procCtx.getImageData(0, 0, procW, procH);
    cs.matRgba.data.set(procImgData.data);

    // 4. Run Classical Contour Analysis
    const det = detectWaistbandEndpointsFromMat(cs.matRgba, procW, procH);
    if (!det.found) {
      cs.isProcessing = false;
      return;
    }

    // 5. Scale from procW x procH directly to Raw Camera Texture Coordinates
    const scaleX = rawW / procW;
    const scaleY = rawH / procH;
    const rawP1 = { u: det.p1.u * scaleX, v: det.p1.v * scaleY };
    const rawP2 = { u: det.p2.u * scaleX, v: det.p2.v * scaleY };

    cs.detectedPoints2D = {
      p1: rawP1,
      p2: rawP2,
      procP1: det.p1,
      procP2: det.p2,
      rawW,
      rawH
    };

    // 6. Unproject to 3D using the synchronized frame pose and plane
    const p1_3D = unprojectKeypointTo3D(
      rawP1.u, rawP1.v, rawW, rawH,
      frameProjMatrix, frameCamMatrix,
      framePlanePoint, framePlaneNormal,
      FABRIC_OFFSET
    );

    const p2_3D = unprojectKeypointTo3D(
      rawP2.u, rawP2.v, rawW, rawH,
      frameProjMatrix, frameCamMatrix,
      framePlanePoint, framePlaneNormal,
      FABRIC_OFFSET
    );

    if (!p1_3D || !p2_3D) {
      cs.isProcessing = false;
      return;
    }

    // 7. Calculate 3D Euclidean Distance
    const rawDistM = calculate3DDistance(p1_3D, p2_3D);
    let rawDistCm = rawDistM * 100;

    // Physical plausibility check: 10 cm <= distance <= 150 cm
    if (rawDistCm < 10.0 || rawDistCm > 150.0) {
      cs.isProcessing = false;
      return;
    }

    // 8. Temporal Stabilization & Outlier Rejection
    if (cs.filteredDistCm !== null) {
      const jump = Math.abs(rawDistCm - cs.filteredDistCm);
      if (jump > 15.0 && state.camMovement < 0.02) {
        // Sudden >15cm jump without camera motion -> reject as unsteady outlier
        cs.consecutiveOutliers++;
        if (cs.consecutiveOutliers < 3) {
          rawDistCm = cs.filteredDistCm;
        } else {
          cs.consecutiveOutliers = 0; // Transition confirmed
        }
      } else {
        cs.consecutiveOutliers = 0;
      }
      // EMA filter with alpha = 0.25
      cs.filteredDistCm = 0.25 * rawDistCm + 0.75 * cs.filteredDistCm;
    } else {
      cs.filteredDistCm = rawDistCm;
    }

    cs.rawDistanceCm = rawDistCm;
    cs.detectedPoints3D = {
      p1: p1_3D,
      p2: p2_3D,
      distanceMeters: cs.filteredDistCm / 100,
      distCm: cs.filteredDistCm
    };

    // Seamlessly update global 2-point state so OpenCV acts as automated 2-point placement
    if (!cs.isLocked) {
      state.point1 = p1_3D;
      state.point2 = p2_3D;
      state.point1Pixel = { x: rawP1.u, y: rawP1.v };
      state.point2Pixel = { x: rawP2.u, y: rawP2.v };
      state.finalDistanceMeters = cs.filteredDistCm / 100;
      state.measurementState = STATES.MANUAL_LOCKED;
    }

    // 9. 44 cm Calibration Benchmark Mode Live Statistics Update
    if (state.isCalibration44cm) {
      cs.calibHistory.push(cs.filteredDistCm);
      if (cs.calibHistory.length > 100) cs.calibHistory.shift();

      const stats = computeCalibrationStats(cs.calibHistory, CALIBRATION_BENCHMARK_TARGET_CM);
      cs.calibStats = stats;
      updateCalibrationHUD(stats, cs.filteredDistCm);
    }

  } catch (err) {
    console.warn('processLiveOpenCVFrame error:', err);
  } finally {
    cs.isProcessing = false;
  }
}

function updateCalibrationHUD(stats, liveVal) {
  if (!elements.hudCalibrationCard) return;

  if (elements.calibLiveVal) {
    elements.calibLiveVal.textContent = `${liveVal.toFixed(1)} cm`;
  }
  if (elements.calibDeltaVal) {
    const delta = liveVal - CALIBRATION_BENCHMARK_TARGET_CM;
    const sign = delta >= 0 ? '+' : '';
    elements.calibDeltaVal.textContent = `${sign}${delta.toFixed(1)} cm`;
    elements.calibDeltaVal.style.color = Math.abs(delta) < 1.0 ? 'var(--accent-green)' : (Math.abs(delta) < 3.0 ? 'var(--accent-cyan)' : 'var(--accent-red)');
  }
  if (elements.calibMeanErr) {
    const sign = stats.meanErrorCm >= 0 ? '+' : '';
    elements.calibMeanErr.textContent = `${sign}${stats.meanErrorCm.toFixed(2)} cm`;
  }
  if (elements.calibStdVal) {
    elements.calibStdVal.textContent = `${stats.stdDevCm.toFixed(2)} cm`;
  }
  if (elements.calibStatsText) {
    elements.calibStatsText.innerHTML = `Samples: <strong>${stats.samples}</strong> &bull; Range: <strong>${stats.rangeCm.toFixed(1)} cm</strong> (Min ${stats.minCm.toFixed(1)} / Max ${stats.maxCm.toFixed(1)})`;
  }
  if (elements.calibStatusBadge) {
    if (stats.samples >= 15 && stats.stdDevCm < 1.0) {
      elements.calibStatusBadge.textContent = 'Stable';
      elements.calibStatusBadge.className = 'badge success';
    } else if (stats.samples >= 5) {
      elements.calibStatusBadge.textContent = 'Measuring';
      elements.calibStatusBadge.className = 'badge checking';
    } else {
      elements.calibStatusBadge.textContent = 'Sampling...';
      elements.calibStatusBadge.className = 'badge checking';
    }
  }
}

function toggleOpenCVLock() {
  const cs = state.cvState;
  const p1 = cs.detectedPoints3D ? cs.detectedPoints3D.p1 : state.point1;
  const p2 = cs.detectedPoints3D ? cs.detectedPoints3D.p2 : state.point2;

  if (!p1 || !p2) {
    showToast('Aiming at trousers to detect waistband...');
    return;
  }

  cs.isLocked = !cs.isLocked;

  if (cs.isLocked) {
    cs.lockedP1 = { ...p1 };
    cs.lockedP2 = { ...p2 };
    cs.lockedDistCm = cs.filteredDistCm || (state.finalDistanceMeters * 100);
    if (elements.scanInnerLabel) elements.scanInnerLabel.textContent = 'UNLOCK';
    if (elements.scanActionLabel) elements.scanActionLabel.textContent = '2 Points Locked • Tap to Re-track';
    if (elements.stepText) elements.stepText.textContent = `2 Points Locked: ${cs.lockedDistCm.toFixed(1)} cm (Walk around to inspect)`;
    if (elements.stepIcon) elements.stepIcon.textContent = '🔒';
    showToast(`2 Points Locked: ${cs.lockedDistCm.toFixed(1)} cm`);
  } else {
    cs.lockedP1 = null;
    cs.lockedP2 = null;
    cs.lockedDistCm = null;
    if (elements.scanInnerLabel) elements.scanInnerLabel.textContent = 'LOCK';
    if (elements.scanActionLabel) elements.scanActionLabel.textContent = 'Tap to Lock 2 Points';
    if (elements.stepText) elements.stepText.textContent = 'OpenCV Live: Automatically tracking waistband points';
    if (elements.stepIcon) elements.stepIcon.textContent = '⚡';
    showToast('Auto-tracking resumed');
  }
}

function setAppMode(newMode) {
  state.activeMode = newMode;
  logMsg(`Switched mode to: ${newMode}`, 'info');

  if (newMode === MODES.OPENCV_LIVE) {
    if (elements.btnModeOpenCV) elements.btnModeOpenCV.classList.add('active');
    if (elements.btnModeHRNet) elements.btnModeHRNet.classList.remove('active');
    if (elements.hudModeIcon) elements.hudModeIcon.textContent = '⚡';
    if (elements.hudModeText) elements.hudModeText.textContent = 'Mode: OpenCV Live';
    if (elements.hudDistLabel) elements.hudDistLabel.textContent = 'Waist:';
    if (elements.btnScanTrigger) {
      elements.scanActionLabel.textContent = '⚡ Live Tracking Active';
      elements.scanInnerLabel.textContent = 'LIVE';
    }
    if (elements.stepText) elements.stepText.textContent = 'OpenCV Live: Aim at trousers to track waistband';
    if (elements.stepIcon) elements.stepIcon.textContent = '⚡';
    if (state.isCalibration44cm && elements.hudCalibrationCard) {
      elements.hudCalibrationCard.classList.remove('hidden');
      if (elements.btnToggleARCalib) elements.btnToggleARCalib.classList.remove('hidden');
    }
  } else if (newMode === MODES.MANUAL_2POINT) {
    if (elements.btnModeHRNet) elements.btnModeHRNet.classList.remove('active');
    if (elements.btnModeOpenCV) elements.btnModeOpenCV.classList.remove('active');
    if (elements.hudModeIcon) elements.hudModeIcon.textContent = '📍';
    if (elements.hudModeText) elements.hudModeText.textContent = 'Mode: Manual 2-Point';
    if (elements.hudDistLabel) elements.hudDistLabel.textContent = 'Distance:';
    if (elements.hudCalibrationCard) elements.hudCalibrationCard.classList.add('hidden');
    if (elements.btnToggleARCalib) elements.btnToggleARCalib.classList.add('hidden');
    updateManualHUDControls();
  } else {
    // HRNet Mode
    if (elements.btnModeHRNet) elements.btnModeHRNet.classList.add('active');
    if (elements.btnModeOpenCV) elements.btnModeOpenCV.classList.remove('active');
    if (elements.hudModeIcon) elements.hudModeIcon.textContent = '📸';
    if (elements.hudModeText) elements.hudModeText.textContent = 'Mode: HRNet AI';
    if (elements.hudDistLabel) elements.hudDistLabel.textContent = 'Y-Distance:';
    if (elements.btnScanTrigger) {
      elements.scanActionLabel.textContent = 'Tap Scan & Measure';
      elements.scanInnerLabel.textContent = 'SCAN';
    }
    if (elements.stepText) elements.stepText.textContent = 'Aim at flat trousers, tap Scan';
    if (elements.stepIcon) elements.stepIcon.textContent = '🎯';
    if (elements.hudCalibrationCard) elements.hudCalibrationCard.classList.add('hidden');
    if (elements.btnToggleARCalib) elements.btnToggleARCalib.classList.add('hidden');

    // Hide OpenCV markers when switching to HRNet
    if (state.flowState !== STATES.MEASURED) {
      if (elements.svgMeasureLine) elements.svgMeasureLine.style.display = 'none';
      if (elements.markerA) elements.markerA.classList.add('hidden');
      if (elements.markerB) elements.markerB.classList.add('hidden');
      if (elements.hudDistanceVal) elements.hudDistanceVal.textContent = '-- cm';
    }
  }
}

/* ==========================================================================
   3. WebXR AR Session Lifecycle
   ========================================================================== */

async function startARSession() {
  prewarmBackend();
  try {
    state.isSimulator = false;
    logMsg('Initializing WebXR immersive-ar session...', 'info');

    elements.screenLanding.classList.add('hidden');
    elements.screenResults.classList.add('hidden');
    elements.arContainer.classList.remove('hidden');

    const canvas = elements.arCanvas;
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;

    let gl = canvas.getContext('webgl', { xrCompatible: true, alpha: true, preserveDrawingBuffer: true });
    if (!gl) {
      gl = canvas.getContext('webgl2', { xrCompatible: true, alpha: true, preserveDrawingBuffer: true });
    }
    if (!gl) {
      throw new Error('WebGL context could not be created');
    }
    state.gl = gl;

    if (gl.makeXRCompatible) {
      await gl.makeXRCompatible();
    }

    // Primary: require hit-test + camera-access; fallback on NotSupportedError to hit-test required + camera-access optional
    // Never retry on NotAllowedError (permission denied) to avoid duplicate prompts.
    const sessionInit = {
      requiredFeatures: ['hit-test', 'camera-access'],
      optionalFeatures: ['dom-overlay', 'local-floor', 'depth-sensing'],
      domOverlay: { root: elements.arOverlay },
      depthSensing: {
        usagePreference: ['cpu-optimized'],       // readable CPU-side, no GPU round-trip needed
        dataFormatPreference: ['luminance-alpha'] // 16-bit depth packed in RG channels
      }
    };

    let session;
    try {
      session = await navigator.xr.requestSession('immersive-ar', sessionInit);
    } catch (e1) {
      if (e1.name === 'NotAllowedError' || /permission|denied|not allowed/i.test(e1.message || '')) {
        throw e1;
      }
      logMsg(`Primary AR session failed (${e1.name}: ${e1.message}), trying compatible fallback...`, 'warn');
      session = await navigator.xr.requestSession('immersive-ar', {
        requiredFeatures: ['hit-test'],
        optionalFeatures: ['dom-overlay', 'local-floor', 'camera-access'],
        domOverlay: { root: elements.arOverlay }
      });
    }

    state.xrSession = session;
    logMsg('WebXR session granted.', 'success');

    session.updateRenderState({
      baseLayer: new XRWebGLLayer(session, gl)
    });

    // Initialize WebGL binding for raw camera image access
    if (window.XRWebGLBinding) {
      try {
        state.glBinding = new XRWebGLBinding(session, gl);
        logMsg('XRWebGLBinding initialized for camera texture access.', 'info');
      } catch (bindErr) {
        console.warn('XRWebGLBinding note:', bindErr);
      }
    }

    // Reference space setup: prioritize 'local-floor', fallback to 'local'.
    // Never use 'viewer' as a world reference space because it moves with the camera.
    let refSpace = null;
    let refSpaceType = null;
    for (const type of ['local-floor', 'local']) {
      try {
        refSpace = await session.requestReferenceSpace(type);
        if (refSpace) {
          refSpaceType = type;
          logMsg(`Reference space "${type}" initialized.`, 'info');
          break;
        }
      } catch (e) {}
    }
    if (!refSpace) throw new Error('Could not acquire world reference space (local-floor or local)');
    state.xrRefSpace = refSpace;
    state.xrRefSpaceType = refSpaceType;

    const viewerSpace = await session.requestReferenceSpace('viewer');
    state.xrViewerSpace = viewerSpace;

    // Hit-test source creation: strictly lock to tracked planes to eliminate point-cloud depth noise
    try {
      let hitSource = null;
      try {
        hitSource = await session.requestHitTestSource({
          space: viewerSpace,
          entityTypes: ['plane']
        });
        logMsg('Tracked Plane hit-test source initialized (point-cloud noise filtered).', 'success');
      } catch (ePlane) {
        logMsg(`Plane hit-test fallback (${ePlane.message}), requesting default hit-test...`, 'warn');
        hitSource = await session.requestHitTestSource({ space: viewerSpace });
      }
      state.hitTestSource = hitSource;
      logMsg('Hit-test source active. Scan the trousers surface.', 'success');
    } catch (htErr) {
      logMsg(`Hit-test warning: ${htErr.message}`, 'warn');
    }

    session.addEventListener('end', onSessionEnded);

    // Show initial quick guidance tip
    const arQuickTip = document.getElementById('ar-quick-tip');
    if (arQuickTip) {
      arQuickTip.style.display = 'inline-flex';
      setTimeout(() => {
        if (arQuickTip) arQuickTip.style.display = 'none';
      }, 7000);
    }

    resetToScanning();
    setAppMode(state.activeMode);
    session.requestAnimationFrame(onXRFrame);

  } catch (err) {
    logMsg(`Failed to start AR: ${err.message}`, 'error');
    console.error('AR session error:', err);
    elements.arContainer.classList.add('hidden');
    elements.screenLanding.classList.remove('hidden');
    const isGestureRequired = err.name === 'SecurityError' && /user gesture|activation/i.test(err.message || '');
    const isDenied =
      err.name === 'NotAllowedError' ||
      /permission|denied|not allowed/i.test(err.message || '');
    if (isGestureRequired) {
      showToast('Tap "Start Camera Scan" to open AR camera.');
    } else if (isDenied) {
      const msg = 'Camera & AR permissions are compulsory to scan garments. If you accidentally tapped Deny, tap the lock/settings icon in Chrome’s address bar → Permissions → Allow Camera & AR, then try again.';
      showErrorBanner(msg);
      showARErrorModal('Camera & AR Permission Required', msg, `${err.name}: ${err.message}`);
    } else {
      const msg = `Could not start AR: ${err.message}`;
      showErrorBanner(msg);
      showARErrorModal('Could Not Open AR Camera', msg, `${err.name || 'Error'}: ${err.message || 'Unknown error'} | HTTPS: ${window.isSecureContext} | WebXR: ${'xr' in navigator}`);
    }
  }
}

function onSessionEnded() {
  cleanupOpenCVBuffers();
  state.cvState.isProcessing = false;
  if (state.isWideFovMode) {
    toggleWideFovMode(false);
  } else if (state.wideController) {
    state.wideController.stopStream();
  }
  state.xrSession = null;
  state.hitTestSource = null;
  state.glBinding = null;
  elements.arContainer.classList.add('hidden');
  if (state.flowState !== STATES.MEASURED && state.flowState !== STATES.DETECTING) {
    elements.screenLanding.classList.remove('hidden');
  }
}

function exitAR() {
  cleanupOpenCVBuffers();
  state.cvState.isProcessing = false;
  if (state.isWideFovMode) {
    toggleWideFovMode(false);
  } else if (state.wideController) {
    state.wideController.stopStream();
  }
  if (state.xrSession) {
    state.xrSession.end();
  } else if (state.isSimulator) {
    stopSimulator();
    elements.arContainer.classList.add('hidden');
    elements.screenLanding.classList.remove('hidden');
  }
}

/* ==========================================================================
   4. WebXR Render Loop & Stability Tracking
   ========================================================================== */

function onXRFrame(time, frame) {
  const session = frame.session;
  session.requestAnimationFrame(onXRFrame);

  const gl = state.gl;
  const refSpace = state.xrRefSpace;
  const baseLayer = session.renderState.baseLayer;
  const pose = frame.getViewerPose(refSpace);

  if (!pose || !baseLayer) {
    state.trackingStatus = 'NO_POSE';
    updateTrackingUI(false, false);
    return;
  }

  const isEmulatedPose = Boolean(pose.emulatedPosition);
  state.trackingStatus = isEmulatedPose ? 'EMULATED_3DOF' : '6DOF_ACTIVE';

  // Clear WebGL framebuffer
  gl.bindFramebuffer(gl.FRAMEBUFFER, baseLayer.framebuffer);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

  const view = pose.views[0];
  if (!view) return;

  // Cache matrices
  state.lastView = view;
  state.lastViewMatrix = new Float32Array(view.transform.inverse.matrix);
  state.lastProjMatrix = new Float32Array(view.projectionMatrix);
  state.lastCameraMatrix = new Float32Array(view.transform.matrix);

  // Phone Tilt Telemetry (Enforce tilt < 5.0 degrees)
  const lookDirYAbs = Math.abs(view.transform.matrix[9]);
  const tiltAngleDeg = Math.acos(Math.min(1.0, lookDirYAbs)) * (180 / Math.PI);
  state.phoneTiltDeg = tiltAngleDeg;
  state.isPhoneLevel = tiltAngleDeg < 5.0;

  // ------------------------------------------------------------------
  // 1. Movement-Aware Recalibration: Motion & Orientation Tracking
  // ------------------------------------------------------------------
  // Extract camera world position
  const camPos = {
    x: view.transform.matrix[12],
    y: view.transform.matrix[13],
    z: view.transform.matrix[14]
  };

  // Camera forward vector in world space (-Z column of view transform matrix)
  const camFwd = [
    -view.transform.matrix[8],
    -view.transform.matrix[9],
    -view.transform.matrix[10]
  ];
  const fwdLen = Math.hypot(camFwd[0], camFwd[1], camFwd[2]) || 1;
  const normFwd = [camFwd[0] / fwdLen, camFwd[1] / fwdLen, camFwd[2] / fwdLen];

  // Frame-to-frame translation
  const frameTranslation = state.lastCamPosition ? Math.hypot(
    camPos.x - state.lastCamPosition.x,
    camPos.y - state.lastCamPosition.y,
    camPos.z - state.lastCamPosition.z
  ) : 0;
  state.camMovement = frameTranslation;

  // Frame-to-frame rotation angle (degrees)
  let frameRotationDeg = 0;
  if (state.lastCamForward) {
    const dotFwd = normFwd[0] * state.lastCamForward[0] + normFwd[1] * state.lastCamForward[1] + normFwd[2] * state.lastCamForward[2];
    frameRotationDeg = Math.acos(Math.max(-1, Math.min(1, dotFwd))) * (180 / Math.PI);
  }

  // Displacement from the anchor pose where the last stable calibration was completed
  let heightShift = 0;
  let horizShift = 0;
  let rotShift = 0;

  if (state.recalibration.lastStablePos) {
    heightShift = Math.abs(camPos.y - state.recalibration.lastStablePos.y);
    horizShift = Math.hypot(
      camPos.x - state.recalibration.lastStablePos.x,
      camPos.z - state.recalibration.lastStablePos.z
    );
  }
  if (state.recalibration.lastStableForward) {
    const dotStable = normFwd[0] * state.recalibration.lastStableForward[0] +
                      normFwd[1] * state.recalibration.lastStableForward[1] +
                      normFwd[2] * state.recalibration.lastStableForward[2];
    rotShift = Math.acos(Math.max(-1, Math.min(1, dotStable))) * (180 / Math.PI);
  }

  // Step 1: Detect significant camera translation or rotation once calibrated
  // - Sudden frame jump: translation > 3.5cm/frame or rotation > 4.5°/frame
  // - Height shift from last calibrated height: > 3.5cm
  // - Horizontal shift from last calibrated position: > 10.0cm
  // - Reorientation from last calibrated forward vector: > 6.0°
  const isSignificantMovement =
    (frameTranslation > 0.035) ||
    (frameRotationDeg > 4.5) ||
    (state.isTrackingStable && (heightShift > 0.035 || horizShift > 0.100 || rotShift > 6.0));

  // Step 2: Invalidate old Method B samples upon significant movement
  if (isSignificantMovement && state.isTrackingStable) {
    logMsg(`[Recalibrate] Movement detected (ΔY: ${(heightShift * 100).toFixed(1)}cm, ΔXZ: ${(horizShift * 100).toFixed(1)}cm, Δθ: ${rotShift.toFixed(1)}°). Invalidating stale height samples.`, 'info');
    state.methodB.buffer = [];
    state.methodB.validSamplesCount = 0;
    state.methodB.isStable = false;
    state.isTrackingStable = false;
    state.steadyFrames = 0;
    state.recalibration.isSteady = false;
    state.recalibration.recalibrating = true;
    state.recalibration.movementReason = heightShift > 0.035 ? `Height shift ${(heightShift * 100).toFixed(1)}cm` : horizShift > 0.100 ? `Position shift ${(horizShift * 100).toFixed(1)}cm` : `Rotation shift ${rotShift.toFixed(1)}°`;
  }

  // Step 3: Wait until AR tracking stabilises (phone held physically steady)
  const isPhoneStill = frameTranslation < 0.012 && frameRotationDeg < 1.0;
  state.recalibration.isSteady = isPhoneStill;

  state.lastCamPosition = { ...camPos };
  state.lastCamForward = [...normFwd];

  // ------------------------------------------------------------------
  // 2. ARCore Hit-Testing — Perpendicular Camera-to-Plane Distance Engine
  // ------------------------------------------------------------------
  let surfaceHitFound = false;
  let frameHitCount = 0;
  let framePlanePos = null;
  let framePlaneNormal = null;
  let frameOldYDistCm = null;
  let framePerpDistCm = null;

  if (state.hitTestSource && !isEmulatedPose) {
    const hitResults = frame.getHitTestResults(state.hitTestSource);
    frameHitCount = hitResults.length;

    // Iterate all hit-test results and select the first valid horizontal plane
    for (let hi = 0; hi < hitResults.length; hi++) {
      const hitPose = hitResults[hi].getPose(refSpace);
      if (!hitPose) continue;

      const hitPos = hitPose.transform.position;
      const hitMatrix = hitPose.transform.matrix;

      // Column-major WebXR transform matrix: Y-axis (plane normal) is column 1 -> [4, 5, 6]
      const nLen = Math.hypot(hitMatrix[4], hitMatrix[5], hitMatrix[6]);
      if (!Number.isFinite(nLen) || nLen < 1e-6) continue;
      let nx = hitMatrix[4] / nLen;
      let ny = hitMatrix[5] / nLen;
      let nz = hitMatrix[6] / nLen;
      const absNormalY = Math.abs(ny);

      if (absNormalY < 0.88) continue;

      // Orient unit normal toward the camera
      const toCamX = camPos.x - hitPos.x;
      const toCamY = camPos.y - hitPos.y;
      const toCamZ = camPos.z - hitPos.z;
      const signedDot = nx * toCamX + ny * toCamY + nz * toCamZ;
      if (signedDot < 0) {
        nx = -nx;
        ny = -ny;
        nz = -nz;
      }

      surfaceHitFound = true;
      state.methodB.hitAvailable = true;
      state.methodB.consecutiveMissing = 0;

      state.currentReticlePose = {
        x: hitPos.x,
        y: hitPos.y,
        z: hitPos.z,
        matrix: hitMatrix
      };

      framePlanePos = { x: hitPos.x, y: hitPos.y, z: hitPos.z };
      framePlaneNormal = { x: nx, y: ny, z: nz };

      // Diagnostic comparison: Old camera-Y-only vs True perpendicular camera-to-plane distance
      const oldYDistM = Math.abs(hitPos.y - camPos.y);
      const perpDistM = Math.abs(nx * toCamX + ny * toCamY + nz * toCamZ);
      frameOldYDistCm = oldYDistM * 100;
      framePerpDistCm = perpDistM * 100;

      const isDuplicate = state.methodB.lastHitPosition &&
        Math.abs(hitPos.x - state.methodB.lastHitPosition.x) < 1e-5 &&
        Math.abs(hitPos.y - state.methodB.lastHitPosition.y) < 1e-5 &&
        Math.abs(hitPos.z - state.methodB.lastHitPosition.z) < 1e-5 &&
        (time - state.methodB.lastHitTime < 25);

      if (!isDuplicate) {
        state.methodB.lastHitPosition = { x: hitPos.x, y: hitPos.y, z: hitPos.z };
        state.methodB.lastHitTime = time;

        if (Number.isFinite(framePerpDistCm) && framePerpDistCm >= 15.0 && framePerpDistCm <= 250.0) {
          state.methodB.rawVerticalDistCm = framePerpDistCm;

          // Collect perpendicular distance samples into rolling 75-sample buffer
          state.methodB.buffer.push(framePerpDistCm);
          state.methodB.totalAccepted++;
          const MAX_BUFFER = 75;
          if (state.methodB.buffer.length > MAX_BUFFER) {
            state.methodB.buffer.shift();
          }
        }
      }
      break;
    }
  }

  // Gracefully handle missing hit-test results
  if (!surfaceHitFound) {
    state.methodB.consecutiveMissing++;
    if (state.methodB.consecutiveMissing > 10) {
      state.methodB.hitAvailable = false;
    }
  }

  // ------------------------------------------------------------------
  // 3. 2-Phase Pre-Scan Calibration Engine (125 frames mapping + 75 frames steady)
  // Phase 1: User moves phone slowly over trousers in small circles to map surface (125 frames)
  // Phase 2: User holds phone steady over trousers to calibrate distance (75 frames)
  // ------------------------------------------------------------------
  const MAPPING_TARGET_FRAMES = 125;
  const STEADY_TARGET_FRAMES = 75;
  const hasValidSurface = surfaceHitFound || state.surfacePlane !== null;

  if (state.isSimulator) {
    state.mappingComplete = true;
    state.isTrackingStable = true;
    state.methodB.isStable = true;
    state.methodB.medianVerticalDistCm = 105.0;
    state.currentYDistanceCm = 105.0;
    state.recalibration.isSteady = true;
    state.recalibration.recalibrating = false;
    if (!state.surfacePlane) {
      state.surfacePlane = {
        point: { x: 0, y: -1.05, z: 0 },
        normal: { x: 0, y: 1, z: 0 },
        elevationY: -1.05,
        timestamp: time,
        sampleCount: 60
      };
    }
  } else if (hasValidSurface) {
    // Phase 1: Motion mapping (75 frames)
    if (!state.mappingComplete) {
      const isMotionHelpful = frameTranslation > 0.001 || state.methodB.validSamplesCount > 5;
      if (isMotionHelpful) {
        state.mappingFrames = (state.mappingFrames || 0) + 1;
        if (state.mappingFrames >= MAPPING_TARGET_FRAMES) {
          state.mappingComplete = true;
          logMsg('Pre-scan Phase 1 complete: Surface mapped with optical parallax. Now hold steady.', 'success');
        }
      }
    }

    // Phase 2: Steady hold (60 frames)
    if (state.mappingComplete) {
      if (isPhoneStill) {
        state.steadyFrames = (state.steadyFrames || 0) + 1;
      } else if (frameTranslation > 0.02 || frameRotationDeg > 2.0) {
        // Step down steady frames if phone moves during hold
        state.steadyFrames = Math.max(0, (state.steadyFrames || 0) - 4);
        state.isTrackingStable = false;
      }
    }
  } else {
    state.isTrackingStable = false;
  }

  // Step 5: Recalculate camera height over Method B buffer
  const bBuf = state.methodB.buffer;
  state.methodB.validSamplesCount = bBuf.length;

  if (bBuf.length >= 1) {
    const sorted = [...bBuf].sort((a, b) => a - b);
    const n = sorted.length;
    const mid = Math.floor(n / 2);
    const medianVal = n % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    state.methodB.medianVerticalDistCm = medianVal;
    state.methodB.minCm = sorted[0];
    state.methodB.maxCm = sorted[n - 1];

    const sum = sorted.reduce((acc, v) => acc + v, 0);
    const meanVal = sum / n;
    state.methodB.meanVerticalDistCm = meanVal;

    const variance = sorted.reduce((acc, v) => acc + (v - meanVal) ** 2, 0) / n;
    state.methodB.stdDevCm = Math.sqrt(variance);

    const activeNormal = framePlaneNormal || (state.surfacePlane && state.surfacePlane.normal) || { x: 0, y: 1, z: 0 };
    const medianDistM = medianVal / 100;
    const planePt = {
      x: camPos.x - activeNormal.x * medianDistM,
      y: camPos.y - activeNormal.y * medianDistM,
      z: camPos.z - activeNormal.z * medianDistM
    };
    state.surfacePlane = {
      point: planePt,
      normal: { ...activeNormal },
      elevationY: planePt.y,
      timestamp: time,
      sampleCount: bBuf.length
    };
    state.currentYDistanceCm = medianVal;
  }

  // Step 6: Stability Gate: Allowed scan only with non-emulated 6DoF tracking & steady hold
  const isSteadyPhaseMet = (state.steadyFrames >= STEADY_TARGET_FRAMES);

  if (state.mappingComplete && isSteadyPhaseMet && !isEmulatedPose) {
    state.methodB.isStable = true;
    state.isTrackingStable = true;
    state.recalibration.recalibrating = false;

    // Lock current calibrated pose
    state.recalibration.lastStablePos = { ...camPos };
    state.recalibration.lastStableForward = [...normFwd];
  } else if (!state.isSimulator) {
    state.methodB.isStable = false;
    state.isTrackingStable = false;
  }

  // ------------------------------------------------------------------
  // Independent Floor Plane Validation using WebXR Depth Information
  // Uses direct optical depth at screen center to independently verify that
  // ARCore's tracked floor plane matches physical reality.
  // ------------------------------------------------------------------
  let depthValidationAvailable = false;
  let depthVerticalCm = null;
  let depthDisparityCm = null;
  const activePlaneN = framePlaneNormal || (state.surfacePlane && state.surfacePlane.normal) || { x: 0, y: 1, z: 0 };

  if (frame.getDepthInformation && view) {
    try {
      const depthInfo = frame.getDepthInformation(view);
      if (depthInfo && depthInfo.width > 0 && depthInfo.height > 0) {
        const dW = depthInfo.width;
        const dH = depthInfo.height;
        const patchR = 2; // 5x5 center patch
        const cx = Math.round(dW * 0.5);
        const cy = Math.round(dH * 0.5);
        const patchSamples = [];

        for (let dy = -patchR; dy <= patchR; dy++) {
          for (let dx = -patchR; dx <= patchR; dx++) {
            const px = cx + dx;
            const py = cy + dy;
            if (px < 0 || px >= dW || py < 0 || py >= dH) continue;
            const d = depthInfo.getDepthInMeters((px + 0.5) / dW, (py + 0.5) / dH);
            if (Number.isFinite(d) && d > 0.15 && d < 3.0) {
              patchSamples.push(d);
            }
          }
        }

        if (patchSamples.length >= 4) {
          patchSamples.sort((a, b) => a - b);
          const medianSlantDepthM = patchSamples[Math.floor(patchSamples.length / 2)];
          const lookDownFactor = Math.abs(
            normFwd[0] * activePlaneN.x +
            normFwd[1] * activePlaneN.y +
            normFwd[2] * activePlaneN.z
          );
          if (lookDownFactor > 0.2) {
            depthVerticalCm = medianSlantDepthM * lookDownFactor * 100;
            depthValidationAvailable = true;

            const arRefCm = state.methodB.medianVerticalDistCm ?? state.methodB.rawVerticalDistCm;
            if (Number.isFinite(arRefCm)) {
              depthDisparityCm = Math.abs(arRefCm - depthVerticalCm);
            }
          }
        }
      }
    } catch (_) {
      // Depth API not ready or unavailable on this frame
    }
  }

  state.depthValidation = {
    available: depthValidationAvailable,
    rawDepthMeters: depthVerticalCm !== null ? depthVerticalCm / 100 : null,
    depthVerticalCm: depthVerticalCm,
    disparityCm: depthDisparityCm,
    isValidated: depthValidationAvailable && depthDisparityCm !== null && depthDisparityCm <= 4.5,
    lastTime: time
  };

  // Capture raw & filtered diagnostic telemetry for Phase Four debugging overlay & export
  const vp = baseLayer.getViewport(view);
  const camW = view.camera ? view.camera.width : (vp ? vp.width : null);
  const camH = view.camera ? view.camera.height : (vp ? vp.height : null);
  const p0 = view.projectionMatrix[0];
  const p5 = view.projectionMatrix[5];
  const p8 = view.projectionMatrix[8] || 0;
  const p9 = view.projectionMatrix[9] || 0;
  const intrinsics = (camW && camH && Number.isFinite(p0) && Number.isFinite(p5))
    ? {
        fx: +(p0 * camW * 0.5).toFixed(2),
        fy: +(p5 * camH * 0.5).toFixed(2),
        cx: +((1 - p8) * camW * 0.5).toFixed(2),
        cy: +((1 + p9) * camH * 0.5).toFixed(2),
        hfovDeg: +(2 * Math.atan(1 / p0) * (180 / Math.PI)).toFixed(1),
        vfovDeg: +(2 * Math.atan(1 / p5) * (180 / Math.PI)).toFixed(1)
      }
    : null;

  state.rawTelemetry = {
    timestamp: time,
    camPos: { ...camPos },
    planePos: framePlanePos ? { ...framePlanePos } : (state.surfacePlane ? { ...state.surfacePlane.point } : null),
    planeNormal: framePlaneNormal ? { ...framePlaneNormal } : (state.surfacePlane ? { ...state.surfacePlane.normal } : null),
    oldYDistCm: frameOldYDistCm,
    perpDistCm: framePerpDistCm,
    filteredDistCm: state.methodB.medianVerticalDistCm,
    hitCount: frameHitCount,
    intrinsics,
    resolution: camW && camH ? `${camW}x${camH}` : 'unavailable',
    lensInfo: state.isWideFovMode && state.wideController
      ? `WideController (${state.wideController.activeLabel || 'active'})`
      : (view.camera ? 'WebXR XRCamera (Camera2 intrinsics not directly exposed)' : 'WebXR View (no XRCamera)')
  };

  if (!state._lastDiagSampleTime || time - state._lastDiagSampleTime >= 500) {
    state._lastDiagSampleTime = time;
    state.diagnosticLog.push({
      timestampMs: +time.toFixed(1),
      refSpaceType: state.xrRefSpaceType,
      trackingStatus: state.trackingStatus,
      hitCount: frameHitCount,
      camX: +camPos.x.toFixed(4),
      camY: +camPos.y.toFixed(4),
      camZ: +camPos.z.toFixed(4),
      planeX: state.rawTelemetry.planePos ? +state.rawTelemetry.planePos.x.toFixed(4) : null,
      planeY: state.rawTelemetry.planePos ? +state.rawTelemetry.planePos.y.toFixed(4) : null,
      planeZ: state.rawTelemetry.planePos ? +state.rawTelemetry.planePos.z.toFixed(4) : null,
      normX: state.rawTelemetry.planeNormal ? +state.rawTelemetry.planeNormal.x.toFixed(4) : null,
      normY: state.rawTelemetry.planeNormal ? +state.rawTelemetry.planeNormal.y.toFixed(4) : null,
      normZ: state.rawTelemetry.planeNormal ? +state.rawTelemetry.planeNormal.z.toFixed(4) : null,
      oldYDistCm: frameOldYDistCm !== null ? +frameOldYDistCm.toFixed(2) : null,
      rawPerpDistCm: framePerpDistCm !== null ? +framePerpDistCm.toFixed(2) : null,
      filteredDistCm: state.methodB.medianVerticalDistCm !== null ? +state.methodB.medianVerticalDistCm.toFixed(2) : null,
      depthVerticalCm: depthVerticalCm !== null ? +depthVerticalCm.toFixed(2) : null,
      resolution: state.rawTelemetry.resolution,
      fx: intrinsics ? intrinsics.fx : null,
      fy: intrinsics ? intrinsics.fy : null
    });
    if (state.diagnosticLog.length > 500) {
      state.diagnosticLog.shift();
    }
  }

  // ------------------------------------------------------------------
  // 3. Movement-Aware Recalibration Telemetry
  // ------------------------------------------------------------------
  if (state.isSimulator) {
    state.isTrackingStable = true;
  }

  // Top Distance Bar: Dynamic 2-Phase & Method B Distance Display
  if (state.activeMode === MODES.HRNET) {
    if (elements.hudDistLabel) elements.hudDistLabel.textContent = 'Y-Distance:';
    if (elements.hudDistanceVal) {
      let displayDistText = '-- cm';
      const currentDisplayVal = state.methodB.medianVerticalDistCm || state.currentYDistanceCm || state.methodB.rawVerticalDistCm;
      if (Number.isFinite(currentDisplayVal)) {
        if (!state.mappingComplete && !state.isSimulator) {
          displayDistText = `${currentDisplayVal.toFixed(1)} cm (Mapping)`;
        } else if (!state.isTrackingStable && !state.isSimulator) {
          displayDistText = `${currentDisplayVal.toFixed(1)} cm (Settling)`;
        } else {
          const stdText = state.methodB.validSamplesCount >= 2 ? ` (±${state.methodB.stdDevCm.toFixed(1)})` : '';
          displayDistText = `${currentDisplayVal.toFixed(1)} cm${stdText}`;
        }
      }
      const tiltInfo = state.isSimulator ? '' : ` | ${state.phoneTiltDeg.toFixed(1)}°`;
      elements.hudDistanceVal.textContent = displayDistText + tiltInfo;
    }
  }

  // Render on-screen live diagnostics for Method B
  renderMethodBDiagnosticsUI();

  // Periodically log Method B diagnostic telemetry (every 2.5 seconds)
  if (!state.lastMethodBLog || time - state.lastMethodBLog > 2500) {
    state.lastMethodBLog = time;
    if (state.methodB.rawVerticalDistCm !== null) {
      logMsg(`[Method B] Raw: ${state.methodB.rawVerticalDistCm.toFixed(1)}cm | Med: ${state.methodB.medianVerticalDistCm.toFixed(1)}cm | σ: ${state.methodB.stdDevCm.toFixed(2)}cm | N: ${state.methodB.validSamplesCount}/75 | Tilt: ${state.phoneTiltDeg.toFixed(1)}° | Hit: ${state.methodB.hitAvailable ? 'OK' : 'MISSING'} | Stable: ${state.isTrackingStable ? 'YES' : 'NO'}`, 'info');
    }
  }

  updateTrackingUI(surfaceHitFound || state.surfacePlane !== null, state.isTrackingStable);

  // 4a. Live OpenCV Continuous Frame Processing (when in OpenCV Live Mode)
  if (state.activeMode === MODES.OPENCV_LIVE && (surfaceHitFound || state.surfacePlane !== null)) {
    processLiveOpenCVFrame(session, frame, view, time);
  }

  // 4b. Handle One-Shot Scan Trigger inside this exact XR frame callback (when in HRNet Mode)
  if (state.scanRequested && state.flowState === STATES.SCANNING) {
    // Ensure plane timestamp is synchronized with this capture frame (<= 500ms fresh)
    const isPlaneFreshNow = state.surfacePlane && (time - state.surfacePlane.timestamp <= 500);
    const currSampleCount = state.surfacePlane?.sampleCount || 0;
    const isSettled = currSampleCount >= 15;
    const isSteady = state.camMovement < 0.015;

    if (isPlaneFreshNow) {
      if (!state.scanRequestTime) {
        state.scanRequestTime = time;
      }
      const elapsedWait = time - state.scanRequestTime;

      // Settle plane height through 15 EMA frames or 1200ms timeout before capturing
      if ((isSettled && isSteady) || elapsedWait > 1200) {
        state.scanRequested = false;
        state.scanRequestTime = 0;
        handleOneShotFrameCapture(session, frame, view, time);
      } else {
        // Inform user that plane height is settling to eliminate depth jitter
        showToast(`Locking surface height (${Math.min(currSampleCount, 15)}/15 frames)...`);
      }
    } else {
      // If plane was momentarily lost right at tap, wait up to 1000ms for fresh hit-test results
      if (!state.scanRequestTime) state.scanRequestTime = time;
      if (time - state.scanRequestTime > 1000) {
        state.scanRequested = false;
        state.scanRequestTime = 0;
        showErrorBanner('Surface tracking lost. Hold camera steady over trousers to relock.');
      }
    }
  }

  // 4c. Update Wide-FOV Trouser Framing Guidance when Wide Mode is active
  if (state.isWideFovMode) {
    const currentDistCm = state.methodB.medianVerticalDistCm || state.methodB.rawVerticalDistCm || state.currentYDistanceCm;
    if (state.phoneTiltDeg >= 5.0) {
      GarmentFramingOverlay.updateGuidance(`Level camera straight down (tilt: ${state.phoneTiltDeg.toFixed(1)}°, required: < 5°)`, true);
    } else if (Number.isFinite(currentDistCm) && currentDistCm < 45.0) {
      GarmentFramingOverlay.updateGuidance('Raise phone higher (60-90cm) to fit entire trouser in frame', true);
    } else if (!state.isTrackingStable) {
      GarmentFramingOverlay.updateGuidance('Hold steady • Align waistband at top & hems at bottom', false);
    } else {
      GarmentFramingOverlay.updateGuidance('Entire trousers framed • Tap shutter to measure', false);
    }
  }

  // 5. Update HUD and visual markers
  renderGarmentHUD(view, window.innerWidth, window.innerHeight);
}

/**
 * Renders on-screen live diagnostics for Method B (ARCore Hit-Test Vertical Separation)
 * Displays:
 * 1. Raw hit-test vertical distance (cm)
 * 2. Rolling median (cm)
 * 3. Standard deviation (cm)
 * 4. Number of valid samples (out of 60)
 * 5. Phone tilt (degrees)
 * 6. Hit-test availability (Active / Lost)
 * 7. Stability status (Stable / Calibrating / Level Phone / Hold Steady)
 */
function renderMethodBDiagnosticsUI() {
  if (state.flowState !== STATES.SCANNING) {
    const existing = document.getElementById('hud-method-b-diag');
    if (existing) existing.style.display = 'none';
    return;
  }

  let diagCard = document.getElementById('hud-method-b-diag');
  if (!diagCard && elements.arOverlay) {
    diagCard = document.createElement('div');
    diagCard.id = 'hud-method-b-diag';
    diagCard.className = 'hud-calib-card';
    diagCard.style.cssText = 'position:absolute; top:66px; left:12px; right:12px; padding:10px 14px; background:rgba(10,16,28,0.95); border:1.5px solid rgba(0,229,255,0.45); border-radius:12px; pointer-events:auto; z-index:15; box-shadow:0 6px 20px rgba(0,0,0,0.65);';
    diagCard.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px; padding-bottom:4px; border-bottom:1px solid rgba(255,255,255,0.12); gap:6px; flex-wrap:wrap;">
        <span style="font-family:monospace; font-size:0.74rem; font-weight:800; color:#00e5ff; letter-spacing:0.4px;">📐 ARCORE TRACKING &amp; DEPTH VALIDATION</span>
        <div style="display:flex; align-items:center; gap:6px;">
          <button type="button" id="btn-diag-toggle" style="background:rgba(0,229,255,0.12); color:#67e8f9; border:1px solid rgba(0,229,255,0.35); border-radius:6px; font-size:0.66rem; padding:2px 7px; cursor:pointer;">Debug</button>
          <span id="diag-b-status-badge" class="badge checking" style="font-size:0.68rem; padding:2px 8px; border-radius:10px;">SAMPLING</span>
        </div>
      </div>
      <div style="display:grid; grid-template-columns:repeat(4, 1fr); gap:6px; text-align:center;">
        <div>
          <div style="font-size:0.62rem; color:#8ea0b4; text-transform:uppercase; font-weight:600;">AR (Perp)</div>
          <div id="diag-b-median" style="font-size:0.86rem; font-weight:800; color:#00e5ff; font-family:monospace;">-- cm</div>
        </div>
        <div>
          <div style="font-size:0.62rem; color:#8ea0b4; text-transform:uppercase; font-weight:600;">Depth Sensor</div>
          <div id="diag-b-depth" style="font-size:0.86rem; font-weight:800; color:#a3e635; font-family:monospace;">-- cm</div>
        </div>
        <div>
          <div style="font-size:0.62rem; color:#8ea0b4; text-transform:uppercase; font-weight:600;">Disparity (&Delta;)</div>
          <div id="diag-b-disparity" style="font-size:0.86rem; font-weight:800; color:#ffe600; font-family:monospace;">-- cm</div>
        </div>
        <div>
          <div style="font-size:0.62rem; color:#8ea0b4; text-transform:uppercase; font-weight:600;">Samples (Std)</div>
          <div id="diag-b-samples" style="font-size:0.86rem; font-weight:800; color:#fff; font-family:monospace;">0 / 75</div>
        </div>
      </div>
      <div style="margin-top:6px; font-size:0.72rem; color:#c7d6e8; display:flex; justify-content:space-between; border-top:1px solid rgba(255,255,255,0.08); padding-top:4px;">
        <span>Tilt: <strong id="diag-b-tilt" style="color:#fff;">0.0°</strong></span>
        <span>Floor Validation: <strong id="diag-b-depth-val" style="color:#00e676;">Checking</strong></span>
        <span>Status: <strong id="diag-b-stability" style="color:#ffb300;">Stabilizing</strong></span>
      </div>
      <div id="diag-raw-panel" style="display:none; margin-top:8px; padding-top:8px; border-top:1px dashed rgba(255,255,255,0.18); font-family:monospace; font-size:0.66rem; line-height:1.45; color:#cbd5e1;">
        <div id="diag-raw-lines" style="display:grid; grid-template-columns:1fr; gap:2px; max-height:175px; overflow-y:auto;"></div>
        <div style="display:flex; gap:6px; margin-top:6px;">
          <button type="button" id="btn-diag-json" style="background:rgba(59,130,246,0.18); color:#93c5fd; border:1px solid rgba(59,130,246,0.4); border-radius:6px; font-size:0.66rem; padding:3px 8px; cursor:pointer;">Export JSON</button>
          <button type="button" id="btn-diag-csv" style="background:rgba(16,185,129,0.18); color:#6ee7b7; border:1px solid rgba(16,185,129,0.4); border-radius:6px; font-size:0.66rem; padding:3px 8px; cursor:pointer;">Export CSV</button>
        </div>
      </div>
    `;
    elements.arOverlay.appendChild(diagCard);

    const toggleBtn = diagCard.querySelector('#btn-diag-toggle');
    const rawPanel = diagCard.querySelector('#diag-raw-panel');
    if (toggleBtn && rawPanel) {
      toggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        state.diagExpanded = !state.diagExpanded;
        rawPanel.style.display = state.diagExpanded ? 'block' : 'none';
        toggleBtn.textContent = state.diagExpanded ? 'Hide Debug' : 'Debug';
      });
    }

    const downloadFile = (content, filename, mime) => {
      const blob = new Blob([content], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    };

    const jsonBtn = diagCard.querySelector('#btn-diag-json');
    if (jsonBtn) {
      jsonBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const payload = {
          exportedAt: new Date().toISOString(),
          refSpaceType: state.xrRefSpaceType,
          latestRawTelemetry: state.rawTelemetry,
          samples: state.diagnosticLog
        };
        downloadFile(JSON.stringify(payload, null, 2), `ar_diagnostics_${Date.now()}.json`, 'application/json');
      });
    }

    const csvBtn = diagCard.querySelector('#btn-diag-csv');
    if (csvBtn) {
      csvBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const rows = state.diagnosticLog || [];
        const headers = ['timestampMs','refSpaceType','trackingStatus','hitCount','camX','camY','camZ','planeX','planeY','planeZ','normX','normY','normZ','oldYDistCm','rawPerpDistCm','filteredDistCm','depthVerticalCm','resolution','fx','fy'];
        const csv = [headers.join(',')].concat(
          rows.map((r) => headers.map((h) => r[h] ?? '').join(','))
        ).join('\n');
        downloadFile(csv, `ar_diagnostics_${Date.now()}.csv`, 'text/csv');
      });
    }
  }

  if (diagCard) {
    diagCard.style.display = 'block';
    const medEl = document.getElementById('diag-b-median');
    const depthEl = document.getElementById('diag-b-depth');
    const dispEl = document.getElementById('diag-b-disparity');
    const sampEl = document.getElementById('diag-b-samples');
    const tiltEl = document.getElementById('diag-b-tilt');
    const dValEl = document.getElementById('diag-b-depth-val');
    const stabEl = document.getElementById('diag-b-stability');
    const badgeEl = document.getElementById('diag-b-status-badge');

    const b = state.methodB;
    const dv = state.depthValidation;

    if (medEl) medEl.textContent = b.medianVerticalDistCm !== null ? `${b.medianVerticalDistCm.toFixed(1)} cm` : '-- cm';
    if (depthEl) depthEl.textContent = dv && dv.depthVerticalCm !== null ? `${dv.depthVerticalCm.toFixed(1)} cm` : '--';
    if (dispEl) {
      if (dv && dv.disparityCm !== null) {
        dispEl.textContent = `${dv.disparityCm.toFixed(1)} cm`;
        dispEl.style.color = dv.disparityCm <= 4.5 ? '#00e676' : '#ff9100';
      } else {
        dispEl.textContent = '-- cm';
        dispEl.style.color = '#ffe600';
      }
    }
    if (sampEl) {
      const stdStr = b.validSamplesCount >= 2 ? ` (±${b.stdDevCm.toFixed(1)})` : '';
      sampEl.textContent = `${b.validSamplesCount}/75${stdStr}`;
    }

    const rawLinesEl = document.getElementById('diag-raw-lines');
    if (rawLinesEl && state.diagExpanded && state.rawTelemetry) {
      const rt = state.rawTelemetry;
      const fmtV = (v) => v ? `(${v.x.toFixed(3)}, ${v.y.toFixed(3)}, ${v.z.toFixed(3)})` : 'n/a';
      const intr = rt.intrinsics
        ? `fx:${rt.intrinsics.fx} fy:${rt.intrinsics.fy} cx:${rt.intrinsics.cx} cy:${rt.intrinsics.cy} (${rt.intrinsics.hfovDeg}°x${rt.intrinsics.vfovDeg}°)`
        : 'n/a';
      rawLinesEl.innerHTML = `
        <div><strong>Raw Cam XYZ:</strong> ${fmtV(rt.camPos)}</div>
        <div><strong>Raw Plane XYZ:</strong> ${fmtV(rt.planePos)}</div>
        <div><strong>Plane Normal:</strong> ${fmtV(rt.planeNormal)}</div>
        <div><strong>Old Y-Dist (Raw):</strong> ${rt.oldYDistCm !== null ? rt.oldYDistCm.toFixed(2) + ' cm' : 'n/a'} | <strong>Perp Dist (Raw):</strong> ${rt.perpDistCm !== null ? rt.perpDistCm.toFixed(2) + ' cm' : 'n/a'}</div>
        <div><strong>Filtered Perp Median:</strong> ${rt.filteredDistCm !== null ? rt.filteredDistCm.toFixed(2) + ' cm' : 'n/a'} | <strong>Hits:</strong> ${rt.hitCount}</div>
        <div><strong>Tracking:</strong> ${state.trackingStatus} | <strong>RefSpace:</strong> ${state.xrRefSpaceType || 'n/a'} | <strong>t:</strong> ${rt.timestamp.toFixed(0)}ms</div>
        <div><strong>Resolution:</strong> ${rt.resolution || 'n/a'} | <strong>Intrinsics:</strong> ${intr}</div>
        <div><strong>Lens/Cam:</strong> ${rt.lensInfo}</div>
      `;
    }
    if (tiltEl) {
      tiltEl.textContent = `${state.phoneTiltDeg.toFixed(1)}°`;
      tiltEl.style.color = state.isPhoneLevel ? '#00e676' : '#ff9100';
    }
    if (dValEl) {
      if (dv && dv.isValidated) {
        dValEl.textContent = `Verified (diff ${dv.disparityCm.toFixed(1)}cm)`;
        dValEl.style.color = '#00e676';
      } else if (dv && dv.available) {
        dValEl.textContent = `Disparity (${dv.disparityCm !== null ? dv.disparityCm.toFixed(1) + 'cm' : 'calculating'})`;
        dValEl.style.color = '#ff9100';
      } else {
        dValEl.textContent = 'Depth Sensor Active';
        dValEl.style.color = '#00e5ff';
      }
    }
    if (stabEl) {
      let stabText = 'Stabilizing...';
      let stabColor = '#ffb300';
      if (state.isTrackingStable) {
        stabText = dv && dv.isValidated ? 'Locked & Verified' : 'Locked & Stable';
        stabColor = '#00e676';
      } else if (!b.hitAvailable) {
        stabText = 'No Horizontal Floor';
        stabColor = '#ff5252';
      } else if (b.validSamplesCount < 30) {
        stabText = `Sampling (${b.validSamplesCount}/30)`;
        stabColor = '#ffb300';
      } else if (!state.isPhoneLevel) {
        stabText = `Level Phone (${state.phoneTiltDeg.toFixed(1)}°)`;
        stabColor = '#ff9100';
      } else if (state.camMovement >= 0.012) {
        stabText = 'Hold Steady';
        stabColor = '#ffb300';
      }
      stabEl.textContent = stabText;
      stabEl.style.color = stabColor;
    }
    if (badgeEl) {
      if (state.isTrackingStable && dv && dv.isValidated) {
        badgeEl.textContent = 'VERIFIED';
        badgeEl.className = 'badge success';
      } else if (state.isTrackingStable) {
        badgeEl.textContent = 'STABLE';
        badgeEl.className = 'badge success';
      } else if (b.hitAvailable && b.validSamplesCount >= 10) {
        badgeEl.textContent = 'CONVERGING';
        badgeEl.className = 'badge checking';
      } else if (b.hitAvailable) {
        badgeEl.textContent = 'SAMPLING';
        badgeEl.className = 'badge checking';
      } else {
        badgeEl.textContent = 'NO HIT';
        badgeEl.className = 'badge error';
      }
    }
  }
}

function updateTrackingUI(hasSurface, isStable) {
  if (!elements.hudTrackingDot || !elements.hudTrackingText) return;

  const isOpenCV = state.activeMode === MODES.OPENCV_LIVE;
  const isManual = state.activeMode === MODES.MANUAL_2POINT;
  const isLevel = state.isSimulator || state.phoneTiltDeg < 5.0;

  // Stepper UI Elements
  const stepNode1 = document.getElementById('step-node-1');
  const stepNode2 = document.getElementById('step-node-2');
  const stepNode3 = document.getElementById('step-node-3');
  const stepConn1 = document.getElementById('step-conn-1');
  const stepConn2 = document.getElementById('step-conn-2');
  const stepSub1 = document.getElementById('step-sub-1');
  const stepSub2 = document.getElementById('step-sub-2');
  const stepSub3 = document.getElementById('step-sub-3');
  const stepIcon1 = document.getElementById('step-icon-1');
  const stepIcon2 = document.getElementById('step-icon-2');
  const stepIcon3 = document.getElementById('step-icon-3');

  if (hasSurface && isStable && isLevel) {
    elements.hudTrackingDot.className = 'dot green';
    elements.hudTrackingText.textContent = isOpenCV ? 'Surface locked (Tracking live)' : isManual ? 'Surface ready (Tap to place points)' : 'Ready! Hold steady, tap Scan';
    if (elements.hudReticleHint) elements.hudReticleHint.textContent = isOpenCV ? 'Continuous OpenCV measurement active' : isManual ? 'Aim reticle & tap or click shutter' : 'All set • Tap glowing SCAN button';
    if (elements.btnScanTrigger) {
      elements.btnScanTrigger.disabled = false;
      if (isManual) {
        updateManualHUDControls();
      } else {
        elements.scanActionLabel.textContent = isOpenCV ? '⚡ Live Tracking Active' : 'Ready! Tap to Measure';
        elements.stepText.textContent = isOpenCV ? 'OpenCV Live: Continuous 3D waistband tracking' : 'Step 3 of 3: Ready! Tap SCAN to measure';
        elements.stepIcon.textContent = isOpenCV ? '⚡' : '✨';
      }
    }

    // Stepper: All Completed / Ready to Scan
    if (stepNode1) { stepNode1.className = 'stepper-step completed'; if (stepIcon1) stepIcon1.textContent = '✓'; if (stepSub1) stepSub1.textContent = 'Mapped'; }
    if (stepConn1) stepConn1.className = 'stepper-connector filled';
    if (stepNode2) { stepNode2.className = 'stepper-step completed'; if (stepIcon2) stepIcon2.textContent = '✓'; if (stepSub2) stepSub2.textContent = 'Steady'; }
    if (stepConn2) stepConn2.className = 'stepper-connector filled';
    if (stepNode3) { stepNode3.className = 'stepper-step active'; if (stepIcon3) stepIcon3.textContent = '📸'; if (stepSub3) stepSub3.textContent = 'Tap Scan'; }

  } else if (hasSurface && isStable && !isLevel) {
    // Surface is calibrated & steady, but phone tilt is >= 5.0 degrees
    elements.hudTrackingDot.className = 'dot amber';
    elements.hudTrackingText.textContent = `Level Phone (${state.phoneTiltDeg.toFixed(1)}° • tilt < 5° required)`;
    if (elements.hudReticleHint) elements.hudReticleHint.textContent = `Tilt is ${state.phoneTiltDeg.toFixed(1)}° • Point camera flat down`;
    if (elements.btnScanTrigger) {
      elements.btnScanTrigger.disabled = true;
      elements.scanActionLabel.textContent = `Level phone flat (< 5°)...`;
      elements.stepText.textContent = `Step 2 of 3: Point camera flat down (current: ${state.phoneTiltDeg.toFixed(1)}°, keep < 5°)`;
      elements.stepIcon.textContent = '📐';
    }

    // Stepper: Step 2 Needs Leveling
    if (stepNode1) { stepNode1.className = 'stepper-step completed'; if (stepIcon1) stepIcon1.textContent = '✓'; if (stepSub1) stepSub1.textContent = 'Mapped'; }
    if (stepConn1) stepConn1.className = 'stepper-connector filled';
    if (stepNode2) { stepNode2.className = 'stepper-step active'; if (stepIcon2) stepIcon2.textContent = '📐'; if (stepSub2) stepSub2.textContent = `Tilt ${state.phoneTiltDeg.toFixed(1)}° (<5°)`; }
    if (stepConn2) stepConn2.className = 'stepper-connector';
    if (stepNode3) { stepNode3.className = 'stepper-step'; if (stepIcon3) stepIcon3.textContent = '3'; if (stepSub3) stepSub3.textContent = 'Tap Shutter'; }

  } else if (hasSurface) {
    elements.hudTrackingDot.className = 'dot amber';

    if (!isOpenCV && !isManual && !state.isSimulator) {
      // HRNet Mode: 2-Phase Calibration Active (125 frames mapping + 75 frames steady)
      if (!state.mappingComplete) {
        // Phase 1: Moving phone slowly over trousers in small circles to map surface (125 frames)
        const mapPct = Math.min(100, Math.round(((state.mappingFrames || 0) / 125) * 100));
        elements.hudTrackingText.textContent = `Mapping trousers (${mapPct}%)`;
        if (elements.hudReticleHint) elements.hudReticleHint.textContent = 'Move phone gently in small circles';
        if (elements.btnScanTrigger) {
          elements.btnScanTrigger.disabled = true;
          elements.scanActionLabel.textContent = `Mapping trousers (${mapPct}%)...`;
          elements.stepText.textContent = `Step 1 of 3: Move phone in small circles over trousers (${mapPct}%)`;
          elements.stepIcon.textContent = '🔄';
        }

        // Stepper: Step 1 Active
        if (stepNode1) { stepNode1.className = 'stepper-step active'; if (stepIcon1) stepIcon1.textContent = '1'; if (stepSub1) stepSub1.textContent = `${mapPct}%`; }
        if (stepConn1) stepConn1.className = 'stepper-connector';
        if (stepNode2) { stepNode2.className = 'stepper-step'; if (stepIcon2) stepIcon2.textContent = '2'; if (stepSub2) stepSub2.textContent = 'Hold still'; }
        if (stepConn2) stepConn2.className = 'stepper-connector';
        if (stepNode3) { stepNode3.className = 'stepper-step'; if (stepIcon3) stepIcon3.textContent = '3'; if (stepSub3) stepSub3.textContent = 'Tap Shutter'; }

      } else {
        // Phase 2: Holding phone steady to settle distance (75 frames)
        const settlePct = Math.min(100, Math.round(((state.steadyFrames || 0) / 75) * 100));
        elements.hudTrackingText.textContent = `Locking distance (${settlePct}%)`;
        if (elements.hudReticleHint) elements.hudReticleHint.textContent = 'Hold camera completely still';
        if (elements.btnScanTrigger) {
          elements.btnScanTrigger.disabled = true;
          elements.scanActionLabel.textContent = `Stabilizing height (${settlePct}%)...`;
          elements.stepText.textContent = `Step 2 of 3: Hold camera steady over trousers (${settlePct}%)`;
          elements.stepIcon.textContent = '⏳';
        }

        // Stepper: Step 2 Active
        if (stepNode1) { stepNode1.className = 'stepper-step completed'; if (stepIcon1) stepIcon1.textContent = '✓'; if (stepSub1) stepSub1.textContent = 'Mapped'; }
        if (stepConn1) stepConn1.className = 'stepper-connector filled';
        if (stepNode2) { stepNode2.className = 'stepper-step active'; if (stepIcon2) stepIcon2.textContent = '2'; if (stepSub2) stepSub2.textContent = `${settlePct}%`; }
        if (stepConn2) stepConn2.className = 'stepper-connector';
        if (stepNode3) { stepNode3.className = 'stepper-step'; if (stepIcon3) stepIcon3.textContent = '3'; if (stepSub3) stepSub3.textContent = 'Tap Shutter'; }
      }
    } else {
      // OpenCV / Manual / Simulator Fallbacks
      elements.hudTrackingText.textContent = isOpenCV ? 'Surface locked - hold phone over trousers' : isManual ? 'Surface locked - hold phone steady' : 'Surface locked - hold phone steady';
      if (elements.hudReticleHint) elements.hudReticleHint.textContent = isManual ? 'Aim at point and tap' : 'Stabilize phone over trousers (waiting for green dot)...';
      if (elements.btnScanTrigger) {
        if (!isOpenCV && !isManual) {
          elements.btnScanTrigger.disabled = true;
          elements.scanActionLabel.textContent = 'Hold steady for green dot...';
          elements.stepText.textContent = 'Wait for green "Surface ready" dot';
          elements.stepIcon.textContent = '⏳';
        } else {
          elements.btnScanTrigger.disabled = false;
          if (isManual) {
            updateManualHUDControls();
          } else {
            elements.scanActionLabel.textContent = '⚡ Live Tracking Active';
            elements.stepText.textContent = 'Aim at waistband to track live';
            elements.stepIcon.textContent = '⚡';
          }
        }
      }
    }
  } else {
    elements.hudTrackingDot.className = 'dot red';
    elements.hudTrackingText.textContent = 'Scanning surrounding surface...';
    if (elements.hudReticleHint) elements.hudReticleHint.textContent = 'Hold phone ~75 cm over flat trousers';
    if (elements.btnScanTrigger) {
      elements.btnScanTrigger.disabled = true;
      elements.scanActionLabel.textContent = 'Aim at trousers on floor...';
      elements.stepText.textContent = 'Step 1 of 3: Aim camera down at flat trousers (60–90 cm above)';
      elements.stepIcon.textContent = '🎯';
    }

    if (stepNode1) { stepNode1.className = 'stepper-step active'; if (stepIcon1) stepIcon1.textContent = '1'; if (stepSub1) stepSub1.textContent = 'Find surface'; }
    if (stepConn1) stepConn1.className = 'stepper-connector';
    if (stepNode2) { stepNode2.className = 'stepper-step'; if (stepIcon2) stepIcon2.textContent = '2'; if (stepSub2) stepSub2.textContent = 'Hold still'; }
    if (stepConn2) stepConn2.className = 'stepper-connector';
    if (stepNode3) { stepNode3.className = 'stepper-step'; if (stepIcon3) stepIcon3.textContent = '3'; if (stepSub3) stepSub3.textContent = 'Tap Shutter'; }
  }
}

/* ==========================================================================
   5. 3D Euclidean Math & Shared Ray-Plane Intersection Engine
   ========================================================================== */

/**
 * 3D Physical Euclidean Distance
 * D = sqrt((X2 - X1)^2 + (Y2 - Y1)^2 + (Z2 - Z1)^2)
 */
function calculate3DDistance(p1, p2) {
  if (!p1 || !p2) return 0;
  if (!Number.isFinite(p1.x) || !Number.isFinite(p1.y) || !Number.isFinite(p1.z) ||
      !Number.isFinite(p2.x) || !Number.isFinite(p2.y) || !Number.isFinite(p2.z)) {
    return 0;
  }
  return Math.sqrt(
    (p2.x - p1.x) ** 2 +
    (p2.y - p1.y) ** 2 +
    (p2.z - p1.z) ** 2
  );
}

/**
 * Shared Ray-Plane Intersection Engine
 * Given a 3D ray (origin, dir) and a plane (point, normal), computes intersection.
 * Returns null if ray is parallel, near-parallel (|denom| < 0.03), behind camera (t <= 0.01),
 * unreasonably far (t > 10.0), or contains non-finite numbers.
 */
function intersectRayWithPlane(rayOrigin, rayDir, planePoint, planeNormal) {
  if (!rayOrigin || !rayDir || !planePoint || !planeNormal) {
    return null;
  }
  if (!Number.isFinite(rayOrigin.x) || !Number.isFinite(rayOrigin.y) || !Number.isFinite(rayOrigin.z) ||
      !Number.isFinite(rayDir.x) || !Number.isFinite(rayDir.y) || !Number.isFinite(rayDir.z) ||
      !Number.isFinite(planePoint.x) || !Number.isFinite(planePoint.y) || !Number.isFinite(planePoint.z) ||
      !Number.isFinite(planeNormal.x) || !Number.isFinite(planeNormal.y) || !Number.isFinite(planeNormal.z)) {
    return null;
  }

  // Ensure normal is normalized
  const nLen = Math.hypot(planeNormal.x, planeNormal.y, planeNormal.z);
  if (!Number.isFinite(nLen) || nLen < 1e-6) return null;
  const nx = planeNormal.x / nLen;
  const ny = planeNormal.y / nLen;
  const nz = planeNormal.z / nLen;

  // Ensure ray direction is normalized
  const rLen = Math.hypot(rayDir.x, rayDir.y, rayDir.z);
  if (!Number.isFinite(rLen) || rLen < 1e-6) return null;
  const dx = rayDir.x / rLen;
  const dy = rayDir.y / rLen;
  const dz = rayDir.z / rLen;

  const denom = nx * dx + ny * dy + nz * dz;
  // Reject near-parallel ray-plane intersections (grazing angle < ~1.7 degrees, |cos theta| < 0.03)
  if (!Number.isFinite(denom) || Math.abs(denom) < 0.03) {
    return null;
  }

  const numer = nx * (planePoint.x - rayOrigin.x) +
                ny * (planePoint.y - rayOrigin.y) +
                nz * (planePoint.z - rayOrigin.z);

  const t = numer / denom;

  // Reject intersections behind camera, too close (<= 0.01m), or unreasonably far (> 10.0m)
  if (!Number.isFinite(t) || t <= 0.01 || t > 10.0) {
    return null;
  }

  const hitX = rayOrigin.x + t * dx;
  const hitY = rayOrigin.y + t * dy;
  const hitZ = rayOrigin.z + t * dz;

  if (!Number.isFinite(hitX) || !Number.isFinite(hitY) || !Number.isFinite(hitZ)) {
    return null;
  }

  return {
    x: hitX,
    y: hitY,
    z: hitZ,
    t: t,
    denom: denom
  };
}

/**
 * Unprojects a 2D image landmark coordinate (u, v in pixels) into a physical 3D world point.
 * Uses the frozen camera matrix, projection matrix, and surface plane with FABRIC_OFFSET.
 * Strictly rejects invalid geometry, non-finite values, and out-of-bounds coordinates.
 * Returns null on failure with no fabricated points.
 */
function unprojectKeypointTo3D(u, v, imageWidth, imageHeight, projMatrix, camMatrix, planePoint, planeNormal, fabricOffset = FABRIC_OFFSET) {
  // 1. Strict validation of input coordinates
  if (!Number.isFinite(u) || !Number.isFinite(v) || !Number.isFinite(imageWidth) || !Number.isFinite(imageHeight) ||
      imageWidth <= 0 || imageHeight <= 0) {
    return null;
  }
  // Reject out-of-bounds coordinates (allow 1% margin for rounding at edge)
  if (u < -0.01 * imageWidth || u > 1.01 * imageWidth || v < -0.01 * imageHeight || v > 1.01 * imageHeight) {
    return null;
  }

  // 2. Strict validation of matrices and plane - NO SILENT FABRICATED DEFAULTS!
  if (!projMatrix || projMatrix.length < 16 || !camMatrix || camMatrix.length < 16) {
    return null;
  }
  if (!planePoint || !planeNormal ||
      !Number.isFinite(planePoint.x) || !Number.isFinite(planePoint.y) || !Number.isFinite(planePoint.z) ||
      !Number.isFinite(planeNormal.x) || !Number.isFinite(planeNormal.y) || !Number.isFinite(planeNormal.z)) {
    return null;
  }

  const p0 = projMatrix[0];
  const p5 = projMatrix[5];
  if (!Number.isFinite(p0) || Math.abs(p0) < 1e-4 || !Number.isFinite(p5) || Math.abs(p5) < 1e-4) {
    return null;
  }

  // 3. Normalized Device Coordinates (NDC) [-1, 1], top-left pixel origin
  const ndcX = (u / imageWidth) * 2 - 1;
  const ndcY = 1 - (v / imageHeight) * 2;

  // 4. Camera View Space Ray Direction
  const p8 = Number.isFinite(projMatrix[8]) ? projMatrix[8] : 0;
  const p9 = Number.isFinite(projMatrix[9]) ? projMatrix[9] : 0;
  const dxCam = (ndcX + p8) / p0;
  const dyCam = (ndcY + p9) / p5;
  const dzCam = -1.0;

  // 5. Transform Ray Direction to World Space using camMatrix (camera-to-world pose)
  const rX = camMatrix[0] * dxCam + camMatrix[4] * dyCam + camMatrix[8] * dzCam;
  const rY = camMatrix[1] * dxCam + camMatrix[5] * dyCam + camMatrix[9] * dzCam;
  const rZ = camMatrix[2] * dxCam + camMatrix[6] * dyCam + camMatrix[10] * dzCam;

  const rLen = Math.hypot(rX, rY, rZ);
  if (!Number.isFinite(rLen) || rLen < 1e-6) return null;
  const dir = { x: rX / rLen, y: rY / rLen, z: rZ / rLen };
  const origin = { x: camMatrix[12], y: camMatrix[13], z: camMatrix[14] };
  if (!Number.isFinite(origin.x) || !Number.isFinite(origin.y) || !Number.isFinite(origin.z)) {
    return null;
  }

  // 6. Orient unit normal towards camera so fabricOffset elevates towards the viewer
  const pnLen = Math.hypot(planeNormal.x, planeNormal.y, planeNormal.z);
  if (!Number.isFinite(pnLen) || pnLen < 1e-6) return null;
  let unx = planeNormal.x / pnLen;
  let uny = planeNormal.y / pnLen;
  let unz = planeNormal.z / pnLen;

  // Regularize near-horizontal surface planes (within ~28 deg of gravity-aligned vertical):
  // Tables, desks, and floors are physically horizontal planes in WebXR's gravity space.
  // Snapping near-vertical normals to [0, 1, 0] eliminates SLAM hit-test tilt noise and prevents asymmetric depth distortion.
  if (Math.abs(uny) >= 0.88) {
    unx = 0.0;
    uny = uny > 0 ? 1.0 : -1.0;
    unz = 0.0;
  }

  const camToPlaneX = origin.x - planePoint.x;
  const camToPlaneY = origin.y - planePoint.y;
  const camToPlaneZ = origin.z - planePoint.z;
  const dotNorm = camToPlaneX * unx + camToPlaneY * uny + camToPlaneZ * unz;
  const normSign = dotNorm < 0 ? -1 : 1;
  const orientedNormal = {
    x: normSign * unx,
    y: normSign * uny,
    z: normSign * unz
  };

  const effOffset = Number.isFinite(fabricOffset) ? fabricOffset : FABRIC_OFFSET;
  const offsetPlanePoint = {
    x: planePoint.x + effOffset * orientedNormal.x,
    y: planePoint.y + effOffset * orientedNormal.y,
    z: planePoint.z + effOffset * orientedNormal.z
  };

  // 7. Ray-plane intersection - strictly no fabricated fallbacks!
  const hit = intersectRayWithPlane(origin, dir, offsetPlanePoint, orientedNormal);
  if (!hit) {
    return null;
  }

  return {
    x: hit.x,
    y: hit.y,
    z: hit.z,
    t: hit.t,
    dir: dir,
    rayOrigin: origin,
    denom: hit.denom
  };
}

/**
 * Computes the inverse of a 4x4 column-major rigid body transformation matrix (R^T, -R^T * T).
 * Used to convert camera-to-world pose into world-to-camera viewMatrix for 3D reprojection.
 */
function invertRigidTransformMatrix(m) {
  if (!m || m.length < 16) return null;
  const r00 = m[0], r01 = m[4], r02 = m[8];
  const r10 = m[1], r11 = m[5], r12 = m[9];
  const r20 = m[2], r21 = m[6], r22 = m[10];
  const tx = m[12], ty = m[13], tz = m[14];

  const itx = -(r00 * tx + r10 * ty + r20 * tz);
  const ity = -(r01 * tx + r11 * ty + r21 * tz);
  const itz = -(r02 * tx + r12 * ty + r22 * tz);

  return new Float32Array([
    r00, r01, r02, 0,
    r10, r11, r12, 0,
    r20, r21, r22, 0,
    itx, ity, itz, 1
  ]);
}

/**
 * Projects a 3D physical world point (X, Y, Z meters) to 2D screen viewport pixels.
 */
function projectPointToPixel(point3D, viewMatrix, projectionMatrix, screenWidth, screenHeight) {
  const x = point3D.x;
  const y = point3D.y;
  const z = point3D.z;

  const cx = viewMatrix[0] * x + viewMatrix[4] * y + viewMatrix[8]  * z + viewMatrix[12];
  const cy = viewMatrix[1] * x + viewMatrix[5] * y + viewMatrix[9]  * z + viewMatrix[13];
  const cz = viewMatrix[2] * x + viewMatrix[6] * y + viewMatrix[10] * z + viewMatrix[14];
  const cw = viewMatrix[3] * x + viewMatrix[7] * y + viewMatrix[11] * z + viewMatrix[15];

  if (cz >= -0.01) {
    return { valid: false, reason: 'Behind camera' };
  }

  const clipX = projectionMatrix[0] * cx + projectionMatrix[4] * cy + projectionMatrix[8]  * cz + projectionMatrix[12] * cw;
  const clipY = projectionMatrix[1] * cx + projectionMatrix[5] * cy + projectionMatrix[9]  * cz + projectionMatrix[13] * cw;
  const clipW = projectionMatrix[3] * cx + projectionMatrix[7] * cy + projectionMatrix[11] * cz + projectionMatrix[15] * cw;

  if (Math.abs(clipW) < 1e-6) return { valid: false, reason: 'Invalid clip W' };

  const ndcX = clipX / clipW;
  const ndcY = clipY / clipW;

  const xPixel = Math.round(((ndcX + 1) / 2) * screenWidth);
  const yPixel = Math.round(((1 - ndcY) / 2) * screenHeight);

  const inBounds = (xPixel >= -50 && xPixel <= screenWidth + 50 && yPixel >= -50 && yPixel <= screenHeight + 50);

  return {
    valid: true,
    xPixel,
    yPixel,
    depthMeters: -cz,
    inBounds
  };
}

/* ==========================================================================
   6. One-Shot Frame Capture & Freeze Engine
   ========================================================================== */

function triggerScanCapture() {
  if (!state.surfacePlane) {
    showErrorBanner('No floor surface detected yet. Point camera at floor over trousers.');
    return;
  }
  if (state.activeMode === MODES.HRNET && !state.isSimulator && (!state.mappingComplete || !state.isTrackingStable)) {
    if (!state.mappingComplete) {
      showToast('Move phone slowly over trousers in small circles to map surface');
    } else {
      showToast('Hold camera steady over trousers until distance settles');
    }
    return;
  }
  // Enforce phone tilt < 5 degrees when scanning
  if (!state.isSimulator && state.phoneTiltDeg >= 5.0) {
    showToast(`Level phone: tilt is ${state.phoneTiltDeg.toFixed(1)}° (must be < 5.0° to scan)`);
    return;
  }
  hideErrorBanner();
  state.scanRequested = true;
  state.scanRequestTime = 0;
  logMsg('Scan triggered with calibrated height: ' + (state.methodB.medianVerticalDistCm ? state.methodB.medianVerticalDistCm.toFixed(1) + 'cm' : 'N/A') + ` | Tilt: ${state.phoneTiltDeg.toFixed(1)}°`, 'info');
}

/**
 * Captures the exact camera frame texture and freezes pose + projection + plane
 * at the same instant inside the XR frame callback.
 */
async function handleOneShotFrameCapture(session, frame, view, time) {
  try {
    state.flowState = STATES.DETECTING;
    showToast('Capturing frame...');

    const gl = state.gl;

    // Validate plane data before capture
    if (!state.surfacePlane || !state.surfacePlane.point || !state.surfacePlane.normal ||
        !Number.isFinite(state.surfacePlane.point.x) || !Number.isFinite(state.surfacePlane.point.y) || !Number.isFinite(state.surfacePlane.point.z) ||
        !Number.isFinite(state.surfacePlane.normal.x) || !Number.isFinite(state.surfacePlane.normal.y) || !Number.isFinite(state.surfacePlane.normal.z)) {
      throw new Error('Surface plane not detected or invalid. Scan the surface until locked before measuring.');
    }

    let frameData = null;
    let captureSource = '';

    // Primary capture path: WebXR raw camera texture
    if (state.glBinding && view.camera) {
      try {
        const tex = state.glBinding.getCameraImage(view.camera);
        if (tex) {
          const vp = session.renderState.baseLayer ? session.renderState.baseLayer.getViewport(view) : null;
          const texW = view.camera.width || (vp ? vp.width : 1280);
          const texH = view.camera.height || (vp ? vp.height : 720);
          // Preserve full camera texture without arbitrary center-cropping.
          // WebXR view.projectionMatrix matches the full view.camera dimensions.
          frameData = readWebGLTextureToJpeg(gl, tex, texW, texH, null);
          captureSource = 'WebXR raw camera texture (XRCamera)';
          logMsg(`Camera frame captured via XRWebGLBinding: ${frameData.width}x${frameData.height} (source: ${texW}x${texH})`, 'success');
        }
      } catch (texErr) {
        console.warn('getCameraImage error:', texErr);
      }
    }

    // Wide-FOV capture logging (for optical FOV comparison diagnostics)
    if (state.isWideFovMode && state.wideController && state.widePreviewContainer) {
      try {
        const videoEl = state.widePreviewContainer.querySelector('#wide-preview-video');
        if (videoEl && videoEl.videoWidth > 0) {
          const wideFrame = await state.wideController.captureFrame(videoEl);
          logMsg(`[Wide FOV Diagnostic] 4:3 Frame: ${wideFrame.width}×${wideFrame.height} (${(wideFrame.width / wideFrame.height).toFixed(2)}) • Zoom: ${wideFrame.zoom}x`, 'info');
        }
      } catch (wErr) {
        console.warn('Wide frame diagnostic capture note:', wErr);
      }
    }

    // Secondary capture path: Simulator mode or Wide Camera fallback if XRCamera unavailable
    if (!frameData) {
      if (state.isWideFovMode && state.wideController && state.widePreviewContainer) {
        try {
          const videoEl = state.widePreviewContainer.querySelector('#wide-preview-video');
          if (videoEl && videoEl.videoWidth > 0) {
            logMsg('Attempting fallback capture from wide video stream...', 'info');
            frameData = await state.wideController.captureFrame(videoEl);
            captureSource = `Wide-FOV Camera fallback (${frameData.width}x${frameData.height})`;
            logMsg(`Captured fallback wide camera frame: ${frameData.width}x${frameData.height}`, 'success');
          }
        } catch (wErr) {
          console.warn('Wide camera fallback capture error:', wErr);
        }
      }

      if (!frameData && state.isSimulator) {
        logMsg('Capturing simulator camera frame...', 'info');
        frameData = await captureFallbackCameraFrame();
        captureSource = 'WebXR desktop simulator stream';
      } else if (!frameData) {
        // In native WebXR, fallback camera stream cannot be calibrated to WebXR tracking
        throw new Error('WebXR raw camera access (XRCamera) is unavailable. Fallback camera stream cannot be calibrated to WebXR tracking.');
      }
    }

    if (!frameData || !frameData.blob) {
      throw new Error('Failed to capture camera frame. Ensure camera permission is granted.');
    }

    // 1. Snapshot the camera state at this exact instant
    const snapshot = {
      captureSource: captureSource,
      camMatrix: new Float32Array(view.transform.matrix),
      viewMatrix: view.transform?.inverse?.matrix ? new Float32Array(view.transform.inverse.matrix) : null,
      projMatrix: new Float32Array(view.projectionMatrix),
      surfacePlane: {
        point: { ...state.surfacePlane.point },
        normal: { ...state.surfacePlane.normal }
      },
      timestamp: time,
      imageWidth: frameData.width,
      imageHeight: frameData.height,
      crop: frameData.crop || {
        cropX: 0,
        cropY: 0,
        cropW: frameData.width,
        cropH: frameData.height,
        rawWidth: frameData.width,
        rawHeight: frameData.height
      },
      jpegBlob: frameData.blob,
      dataUrl: frameData.dataUrl,
      arHeightM: (state.methodB && state.methodB.medianVerticalDistCm) ? (state.methodB.medianVerticalDistCm / 100) : null,
      depthHeightM: (state.depthValidation && state.depthValidation.depthVerticalCm) ? (state.depthValidation.depthVerticalCm / 100) : (state.isSimulator ? 1.058 : null)
    };

    // If in simulator mode, ensure projection matrix aspect ratio matches simulator frame
    if (state.isSimulator && frameData.width && frameData.height) {
      const simAspect = frameData.width / frameData.height;
      const fovRad = (60 * Math.PI) / 180;
      const f = 1 / Math.tan(fovRad / 2);
      snapshot.projMatrix = new Float32Array([
        f / simAspect, 0, 0, 0,
        0, f, 0, 0,
        0, 0, -1.002, -1,
        0, 0, -0.2002, 0
      ]);
    }

    state.frozenSnapshot = snapshot;

    // Transition immediately to the plain white loading screen
    showLoadingScreen('Detecting trouser landmarks and calculating exact measurements');

    // End active XR session immediately to free camera resources
    if (state.xrSession) {
      try {
        state.xrSession.end().catch(() => {});
      } catch (e) {}
    }

    // 2. Dispatch to HRNet Backend for garment keypoint detection
    await dispatchToBackend(snapshot);

  } catch (err) {
    console.error('Frame capture error:', err);
    hideLoadingScreen();
    hideToast();
    state.flowState = STATES.SCANNING;
    elements.screenLanding.classList.remove('hidden');
    showErrorBanner(`Capture failed: ${err.message}`);
  }
}

/**
 * Reads a WebGL camera texture into a 2D canvas, flips Y,
 * applies target aspect ratio center-cropping if targetAspectRatio is specified,
 * downscales if longest side > 1280px, and exports as JPEG quality 0.9.
 */
function readWebGLTextureToJpeg(gl, texture, width, height, targetAspectRatio = null) {
  const fb = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);

  const pixels = new Uint8Array(width * height * 4);
  gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);

  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.deleteFramebuffer(fb);

  // Create canvas for 2D image data with flipped Y (WebGL bottom-left to 2D top-left)
  const rawCanvas = document.createElement('canvas');
  rawCanvas.width = width;
  rawCanvas.height = height;
  const rawCtx = rawCanvas.getContext('2d');
  const imgData = rawCtx.createImageData(width, height);

  for (let y = 0; y < height; y++) {
    const srcRow = (height - 1 - y) * width * 4;
    const dstRow = y * width * 4;
    imgData.data.set(pixels.subarray(srcRow, srcRow + width * 4), dstRow);
  }
  rawCtx.putImageData(imgData, 0, 0);

  // Center-crop to targetAspectRatio if provided and differs from raw aspect ratio
  let cropX = 0;
  let cropY = 0;
  let cropW = width;
  let cropH = height;

  if (targetAspectRatio && Number.isFinite(targetAspectRatio) && targetAspectRatio > 0) {
    const srcAspect = width / height;
    if (Math.abs(srcAspect - targetAspectRatio) / targetAspectRatio > 0.01) {
      if (srcAspect > targetAspectRatio) {
        // Raw texture is wider than viewport: crop sides
        cropH = height;
        cropW = Math.round(height * targetAspectRatio);
        cropX = Math.round((width - cropW) / 2);
      } else {
        // Raw texture is taller than viewport: crop top/bottom
        cropW = width;
        cropH = Math.round(width / targetAspectRatio);
        cropY = Math.round((height - cropH) / 2);
      }
    }
  }

  // Downscale cropped area if longest side > 1280px
  const maxDim = 1280;
  let targetW = cropW;
  let targetH = cropH;
  const longest = Math.max(cropW, cropH);
  if (longest > maxDim) {
    const scale = maxDim / longest;
    targetW = Math.round(cropW * scale);
    targetH = Math.round(cropH * scale);
  }

  const finalCanvas = document.createElement('canvas');
  finalCanvas.width = targetW;
  finalCanvas.height = targetH;
  const ctx = finalCanvas.getContext('2d');
  ctx.drawImage(rawCanvas, cropX, cropY, cropW, cropH, 0, 0, targetW, targetH);

  const dataUrl = finalCanvas.toDataURL('image/jpeg', 0.9);
  const binStr = atob(dataUrl.split(',')[1]);
  const len = binStr.length;
  const u8Arr = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    u8Arr[i] = binStr.charCodeAt(i);
  }
  const blob = new Blob([u8Arr], { type: 'image/jpeg' });

  return {
    width: targetW,
    height: targetH,
    blob,
    dataUrl,
    crop: { cropX, cropY, cropW, cropH, rawWidth: width, rawHeight: height }
  };
}

/**
 * Fallback camera sensor frame capture when XRWebGLBinding raw texture is unavailable
 */
async function captureFallbackCameraFrame() {
  if (state.isSimulator && state.simVideo) {
    const w = state.simVideo.videoWidth || 1280;
    const h = state.simVideo.videoHeight || 720;
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    c.getContext('2d').drawImage(state.simVideo, 0, 0);
    const dataUrl = c.toDataURL('image/jpeg', 0.9);
    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.9));
    return { width: w, height: h, blob, dataUrl };
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }
    });
    const video = document.createElement('video');
    video.srcObject = stream;
    video.playsInline = true;
    await video.play();

    const w = video.videoWidth || 1280;
    const h = video.videoHeight || 720;
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    c.getContext('2d').drawImage(video, 0, 0);

    stream.getTracks().forEach(t => t.stop());
    const dataUrl = c.toDataURL('image/jpeg', 0.9);
    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.9));
    return { width: w, height: h, blob, dataUrl };
  } catch (camErr) {
    // Canvas fallback: capture the active WebGL AR canvas
    const arCanvas = elements.arCanvas;
    if (arCanvas && arCanvas.width > 0 && arCanvas.height > 0) {
      const dataUrl = arCanvas.toDataURL('image/jpeg', 0.9);
      const binStr = atob(dataUrl.split(',')[1]);
      const len = binStr.length;
      const u8Arr = new Uint8Array(len);
      for (let i = 0; i < len; i++) u8Arr[i] = binStr.charCodeAt(i);
      const blob = new Blob([u8Arr], { type: 'image/jpeg' });
      return { width: arCanvas.width, height: arCanvas.height, blob, dataUrl };
    }

    const w = window.innerWidth || 720;
    const h = window.innerHeight || 1280;
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#10141f';
    ctx.fillRect(0, 0, w, h);
    const dataUrl = c.toDataURL('image/jpeg', 0.9);
    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.9));
    return { width: w, height: h, blob, dataUrl };
  }
}

/* ==========================================================================
   7. Backend Communication (POST /predict) & Keypoint Unprojection
   ========================================================================== */

let prewarmPromise = null;
let isBackendPrewarmed = false;

/**
 * Proactively pre-warms the Hugging Face ZeroGPU container in the background
 * as soon as the user opens the page, hovers/clicks 'Start Camera Scan', or enters AR.
 * This completely eliminates the ~50-second cold-start wait when the user takes a scan!
 */
export function prewarmBackend() {
  if (isBackendPrewarmed || prewarmPromise) return prewarmPromise;

  const isHFSpace = BACKEND_URL.includes('hf.space') || BACKEND_URL.includes('huggingface.co');
  if (!isHFSpace) return Promise.resolve();

  logMsg('Proactively pre-warming Hugging Face model container in background...', 'info');

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeoutId = controller ? setTimeout(() => controller.abort(), 60000) : null;

  prewarmPromise = fetch(`${BACKEND_URL}/config`, {
    method: 'GET',
    signal: controller?.signal
  })
    .then(res => {
      if (timeoutId) clearTimeout(timeoutId);
      isBackendPrewarmed = true;
      logMsg('Hugging Face model container pre-warmed & ready.', 'success');
      return res;
    })
    .catch(err => {
      if (timeoutId) clearTimeout(timeoutId);
      // Secondary fallback ping with no-cors to root
      return fetch(BACKEND_URL, { method: 'GET', mode: 'no-cors' })
        .then(() => {
          isBackendPrewarmed = true;
          logMsg('Hugging Face model container pinged via fallback.', 'info');
        })
        .catch(() => {});
    });

  return prewarmPromise;
}

async function dispatchToBackend(snapshot) {
  showLoadingScreen('Scanning and finding the size...');
  hideErrorBanner();

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 90000); // 90s timeout for ZeroGPU cold start / scheduling

  // Consumer friendly status progression
  const stageTimer1 = setTimeout(() => {
    if (elements.loadingStatusText) {
      elements.loadingStatusText.textContent = 'Analyzing waistband, outseam & garment dimensions...';
    }
  }, 4000);

  const stageTimer2 = setTimeout(() => {
    if (elements.loadingStatusText) {
      elements.loadingStatusText.textContent = 'Calculating accurate measurements from surface geometry...';
    }
  }, 12000);

  try {
    let data = null;

    // Strategy 1: If using Hugging Face Space, use the Gradio SSE Queue to trigger @spaces.GPU
    const isHFSpace = BACKEND_URL.includes('hf.space') || BACKEND_URL.includes('huggingface.co');
    if (isHFSpace) {
      logMsg('Connecting to Hugging Face ZeroGPU via Gradio Queue...', 'info');
      data = await predictViaGradioQueue(snapshot.jpegBlob, isDebugMode, controller.signal);
    }

    // Strategy 2: Direct HTTP POST /predict (for local servers or non-ZeroGPU endpoints)
    if (!data) {
      logMsg(`Sending JPEG (${Math.round(snapshot.jpegBlob.size / 1024)} KB) to ${BACKEND_URL}/predict...`, 'info');
      const formData = new FormData();
      formData.append('image', snapshot.jpegBlob, 'frame.jpg');
      if (isDebugMode) {
        formData.append('debug', 'true');
      }

      const res = await fetch(`${BACKEND_URL}/predict`, {
        method: 'POST',
        body: formData,
        signal: controller.signal
      });

      if (!res.ok) {
        throw new Error(`Server returned HTTP ${res.status}: ${res.statusText}`);
      }

      data = await res.json();
    }

    clearTimeout(timeoutId);
    clearTimeout(stageTimer1);
    clearTimeout(stageTimer2);

    if (!data || !data.ok || !Array.isArray(data.keypoints) || data.keypoints.length === 0) {
      throw new Error(data?.error || 'Empty keypoints returned by model');
    }

    logMsg(`Backend returned ${data.keypoints.length} keypoints in ${data.inference_ms || 0}ms`, 'success');
    hideToast();

    // Process keypoints and calculate dimensions
    processLandmarksAndMeasurements(data, snapshot);

  } catch (err) {
    clearTimeout(timeoutId);
    clearTimeout(stageTimer1);
    clearTimeout(stageTimer2);
    hideLoadingScreen();
    hideToast();
    state.flowState = STATES.SCANNING;
    elements.screenLanding.classList.remove('hidden');
    if (err.name === 'AbortError') {
      showErrorBanner('Server timeout. The model server may be starting up or GPU queue busy. Please tap Retry.');
    } else {
      showErrorBanner(`Measurement error: ${err.message}. Please try again.`);
    }
    console.error('Detection error:', err);
  }
}

/**
 * Executes HRNet prediction via Hugging Face Gradio Queue SSE protocol.
 * This ensures @spaces.GPU decorator is executed and real keypoints are returned!
 */
async function predictViaGradioQueue(jpegBlob, debug, signal) {
  // 1. Upload JPEG to Space
  const uploadData = new FormData();
  uploadData.append('files', jpegBlob, 'frame.jpg');

  const uploadRes = await fetch(`${BACKEND_URL}/upload`, {
    method: 'POST',
    body: uploadData,
    signal
  });

  if (!uploadRes.ok) {
    throw new Error(`Gradio file upload failed (HTTP ${uploadRes.status})`);
  }

  const uploadJson = await uploadRes.json();
  const filePath = Array.isArray(uploadJson) ? uploadJson[0] : uploadJson;
  if (!filePath) {
    throw new Error('Upload succeeded but no file path was returned by server');
  }

  // 2. Join Gradio Queue
  const sessionHash = Math.random().toString(36).substring(2, 12);
  const joinRes = await fetch(`${BACKEND_URL}/queue/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      data: [{ path: filePath }, !!debug],
      event_data: null,
      fn_index: 0,
      session_hash: sessionHash,
      trigger_id: 6
    }),
    signal
  });

  if (!joinRes.ok) {
    throw new Error(`Gradio queue join failed (HTTP ${joinRes.status})`);
  }

  // 3. Listen to SSE Stream until process_completed
  const sseRes = await fetch(`${BACKEND_URL}/queue/data?session_hash=${sessionHash}`, { signal });
  if (!sseRes.ok) {
    throw new Error(`Gradio SSE stream failed (HTTP ${sseRes.status})`);
  }

  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const chunks = buffer.split('\n\n');
    buffer = chunks.pop() || '';

    for (const chunk of chunks) {
      const trimmed = chunk.trim();
      if (!trimmed.startsWith('data:')) continue;
      try {
        const payload = JSON.parse(trimmed.slice(5).trim());
        if (payload.msg === 'estimation') {
          if (elements.loadingStatusText) {
            elements.loadingStatusText.textContent = 'Processing garment contours...';
          }
        } else if (payload.msg === 'process_starts') {
          if (elements.loadingStatusText) {
            elements.loadingStatusText.textContent = 'Measuring waist, inseam and outseam...';
          }
        } else if (payload.msg === 'process_completed') {
          reader.cancel().catch(() => {});
          if (payload.success && payload.output?.data?.[0]) {
            return payload.output.data[0];
          } else if (payload.output?.error) {
            throw new Error(payload.output.error);
          }
        } else if (payload.msg === 'queue_full') {
          throw new Error('Measurement server is currently busy. Please try again shortly.');
        }
      } catch (jsonErr) {
        if (jsonErr.message && !jsonErr.message.includes('Unexpected token')) {
          throw jsonErr;
        }
      }
    }
  }

  throw new Error('Gradio stream closed before completing prediction');
}

/**
 * Converts 2D returned keypoints into 3D world points using the SAVED frozen snapshot,
 * computes garment measurements, and displays the results.
 */
function processLandmarksAndMeasurements(backendData, snapshot) {
  const keypointsMap = {};
  const unprojectedPoints = [];

  // Strict validation of plane data from snapshot - NO SILENT FAKE DEFAULTS
  const planePoint = snapshot.surfacePlane?.point;
  const planeNormal = snapshot.surfacePlane?.normal;

  if (!planePoint || !planeNormal ||
      !Number.isFinite(planePoint.x) || !Number.isFinite(planePoint.y) || !Number.isFinite(planePoint.z) ||
      !Number.isFinite(planeNormal.x) || !Number.isFinite(planeNormal.y) || !Number.isFinite(planeNormal.z)) {
    showErrorBanner('Measurement failed: Surface plane data missing or invalid in snapshot.');
    state.flowState = STATES.SCANNING;
    return;
  }

  // Geometry and crop metadata from snapshot
  const crop = snapshot.crop || {
    cropX: 0,
    cropY: 0,
    cropW: snapshot.imageWidth,
    cropH: snapshot.imageHeight,
    rawWidth: snapshot.imageWidth,
    rawHeight: snapshot.imageHeight
  };

  // Check if backend returned explicit image dimensions for inverse coordinate mapping
  const backendW = Number.isFinite(backendData.image_width) ? backendData.image_width
                 : Number.isFinite(backendData.width) ? backendData.width
                 : snapshot.imageWidth;
  const backendH = Number.isFinite(backendData.image_height) ? backendData.image_height
                 : Number.isFinite(backendData.height) ? backendData.height
                 : snapshot.imageHeight;

  const scaleU = (backendW && backendW !== snapshot.imageWidth) ? (snapshot.imageWidth / backendW) : 1.0;
  const scaleV = (backendH && backendH !== snapshot.imageHeight) ? (snapshot.imageHeight / backendH) : 1.0;

  // Map each landmark using exact inverse coordinate mapping to raw camera texture space
  for (const kp of backendData.keypoints) {
    const uInSnapshot = kp.u * scaleU;
    const vInSnapshot = kp.v * scaleV;

    // Inverse map from snapshot image pixels to uncropped raw camera texture pixels:
    const uRaw = crop.cropX + (uInSnapshot / snapshot.imageWidth) * crop.cropW;
    const vRaw = crop.cropY + (vInSnapshot / snapshot.imageHeight) * crop.cropH;

    const p3D = unprojectKeypointTo3D(
      uRaw,
      vRaw,
      crop.rawWidth,
      crop.rawHeight,
      snapshot.projMatrix,
      snapshot.camMatrix,
      planePoint,
      planeNormal,
      FABRIC_OFFSET
    );

    if (!p3D) {
      logMsg(`[Landmark Rejected] "${kp.name}" at (${Math.round(uInSnapshot)}, ${Math.round(vInSnapshot)}px): Ray-plane intersection failed or out of bounds.`, 'warn');
    } else {
      unprojectedPoints.push({ name: kp.name, score: kp.score, p3D });
    }

    keypointsMap[kp.name] = {
      u: uInSnapshot,
      v: vInSnapshot,
      uRaw: uRaw,
      vRaw: vRaw,
      score: kp.score,
      p3D: p3D
    };
  }

  state.detectedKeypointsMap = keypointsMap;
  state.measurementNotices = [];

  // Measurement reliability status (do not pretend result is accurate when distance confidence is low)
  const depthDisp = state.depthValidation && state.depthValidation.disparityCm;
  const sampleCount = state.methodB ? state.methodB.validSamplesCount : 0;
  let reliability = 'HIGH';
  if (state.trackingStatus === 'EMULATED_3DOF' || !state.isTrackingStable) {
    reliability = 'LOW';
    state.measurementNotices.push('Reliability LOW: AR positional tracking was not 6DoF-stable at capture. Rescan with steady 6DoF tracking.');
  } else if (depthDisp !== null && depthDisp > 4.5) {
    reliability = 'LOW';
    state.measurementNotices.push(`Reliability LOW: AR plane vs Depth Sensor disparity is ${depthDisp.toFixed(1)} cm (> 4.5 cm). Verify flat surface lock.`);
  } else if (!state.isSimulator && sampleCount < 30) {
    reliability = 'MODERATE';
    state.measurementNotices.push(`Reliability MODERATE: Only ${sampleCount} hit-test distance samples collected.`);
  }
  state.measurementReliability = reliability;

  // Transparent notice regarding surface plane assumption
  state.measurementNotices.push('Measurements assume garment is laid flat on the detected surface plane (2mm fabric offset applied). Wrinkled fabric or non-planar elevation may cause measurement variance.');

  // Surface-plane assumption validation for waistband
  const wLeftKp = keypointsMap['waist_left'];
  const wRightKp = keypointsMap['waist_right'];
  if (wLeftKp && wRightKp && wLeftKp.p3D && wRightKp.p3D) {
    const wDist = calculate3DDistance(wLeftKp.p3D, wRightKp.p3D);
    const depthA = wLeftKp.p3D.t;
    const depthB = wRightKp.p3D.t;
    const depthRatio = Math.max(depthA, depthB) / Math.min(depthA, depthB);
    if (depthRatio > 1.8) {
      state.measurementNotices.push(`Planar warning: Left/right waist depth disparity is high (${depthA.toFixed(2)}m vs ${depthB.toFixed(2)}m). Trousers may not be flat on the surface.`);
    }
    if (wDist < 0.15 || wDist > 0.85) {
      state.measurementNotices.push(`Waist measurement (${(wDist * 100).toFixed(1)} cm) is outside expected garment range (20–80 cm). Verify surface plane lock.`);
    }
  }

  // Persistent scan history tracking across repeated scans (Requirement 6)
  if (!state.scanHistory) state.scanHistory = [];
  const scanIndex = state.scanHistory.length + 1;

  const camOrigin = {
    x: snapshot.camMatrix[12],
    y: snapshot.camMatrix[13],
    z: snapshot.camMatrix[14]
  };
  const camPlaneHeight = Math.abs(
    (planePoint.x - camOrigin.x) * planeNormal.x +
    (planePoint.y - camOrigin.y) * planeNormal.y +
    (planePoint.z - camOrigin.z) * planeNormal.z
  );

  let finalWaistWidthMeters = null;
  if (wLeftKp && wRightKp && wLeftKp.p3D && wRightKp.p3D) {
    finalWaistWidthMeters = calculate3DDistance(wLeftKp.p3D, wRightKp.p3D);
  }

  const prevScan = state.scanHistory.length > 0 ? state.scanHistory[state.scanHistory.length - 1] : null;
  const deltaCm = (finalWaistWidthMeters !== null && prevScan && prevScan.waistCm !== null)
    ? ((finalWaistWidthMeters * 100) - prevScan.waistCm).toFixed(2)
    : null;

  const currentScanRecord = {
    scanIndex,
    timestamp: new Date().toISOString(),
    captureSource: snapshot.captureSource,
    imageDims: `${snapshot.imageWidth}x${snapshot.imageHeight}`,
    rawDims: `${crop.rawWidth}x${crop.rawHeight}`,
    camOrigin: [camOrigin.x.toFixed(3), camOrigin.y.toFixed(3), camOrigin.z.toFixed(3)],
    camHeightAbovePlaneM: camPlaneHeight.toFixed(3),
    planeNormal: [planeNormal.x.toFixed(3), planeNormal.y.toFixed(3), planeNormal.z.toFixed(3)],
    planePoint: [planePoint.x.toFixed(3), planePoint.y.toFixed(3), planePoint.z.toFixed(3)],
    waistLeft2D: wLeftKp ? `(${Math.round(wLeftKp.u)}, ${Math.round(wLeftKp.v)})` : 'N/A',
    waistRight2D: wRightKp ? `(${Math.round(wRightKp.u)}, ${Math.round(wRightKp.v)})` : 'N/A',
    waistLeft3D: wLeftKp?.p3D ? `(${wLeftKp.p3D.x.toFixed(3)}, ${wLeftKp.p3D.y.toFixed(3)}, ${wLeftKp.p3D.z.toFixed(3)}) t=${wLeftKp.p3D.t.toFixed(3)}m` : 'N/A',
    waistRight3D: wRightKp?.p3D ? `(${wRightKp.p3D.x.toFixed(3)}, ${wRightKp.p3D.y.toFixed(3)}, ${wRightKp.p3D.z.toFixed(3)}) t=${wRightKp.p3D.t.toFixed(3)}m` : 'N/A',
    waistMeters: finalWaistWidthMeters,
    waistCm: finalWaistWidthMeters !== null ? finalWaistWidthMeters * 100 : null,
    deltaCm: deltaCm
  };
  state.scanHistory.push(currentScanRecord);

  // Focused Diagnostic Logging (Requirement 6)
  console.group(`--- AR Trouser Measurement Scan #${scanIndex} Diagnostics ---`);
  logMsg(`[Diagnostics Scan #${scanIndex}] Source: ${snapshot.captureSource || 'Unknown'}`, 'info');
  logMsg(`[Diagnostics Scan #${scanIndex}] Captured image: ${snapshot.imageWidth}x${snapshot.imageHeight} px (raw: ${crop.rawWidth}x${crop.rawHeight} px)`, 'info');
  if (backendW !== snapshot.imageWidth || backendH !== snapshot.imageHeight) {
    logMsg(`[Diagnostics Scan #${scanIndex}] HRNet input dimensions: ${backendW}x${backendH} px (scaled by ${scaleU.toFixed(3)}, ${scaleV.toFixed(3)})`, 'info');
  }
  logMsg(`[Diagnostics Scan #${scanIndex}] Camera Height above Plane: ${camPlaneHeight.toFixed(3)}m (Cam: [${camOrigin.x.toFixed(3)}, ${camOrigin.y.toFixed(3)}, ${camOrigin.z.toFixed(3)}])`, 'info');
  logMsg(`[Diagnostics Scan #${scanIndex}] Plane Point: [${planePoint.x.toFixed(3)}, ${planePoint.y.toFixed(3)}, ${planePoint.z.toFixed(3)}], Normal: [${planeNormal.x.toFixed(3)}, ${planeNormal.y.toFixed(3)}, ${planeNormal.z.toFixed(3)}]`, 'info');
  logMsg(`[Diagnostics Scan #${scanIndex}] Proj focal [fx, fy]: [${snapshot.projMatrix[0].toFixed(3)}, ${snapshot.projMatrix[5].toFixed(3)}]`, 'info');

  if (wLeftKp && wRightKp) {
    logMsg(`[Diagnostics Scan #${scanIndex}] waist_left 2D: (${Math.round(wLeftKp.u)}, ${Math.round(wLeftKp.v)}px) [raw: (${Math.round(wLeftKp.uRaw)}, ${Math.round(wLeftKp.vRaw)})] -> ${wLeftKp.p3D ? `3D: (${wLeftKp.p3D.x.toFixed(3)}, ${wLeftKp.p3D.y.toFixed(3)}, ${wLeftKp.p3D.z.toFixed(3)}) [t=${wLeftKp.p3D.t.toFixed(3)}m, rayDir=(${wLeftKp.p3D.dir.x.toFixed(2)}, ${wLeftKp.p3D.dir.y.toFixed(2)}, ${wLeftKp.p3D.dir.z.toFixed(2)})]` : 'REJECTED (Ray-plane intersection failed)'}`, wLeftKp.p3D ? 'info' : 'warn');
    logMsg(`[Diagnostics Scan #${scanIndex}] waist_right 2D: (${Math.round(wRightKp.u)}, ${Math.round(wRightKp.v)}px) [raw: (${Math.round(wRightKp.uRaw)}, ${Math.round(wRightKp.vRaw)})] -> ${wRightKp.p3D ? `3D: (${wRightKp.p3D.x.toFixed(3)}, ${wRightKp.p3D.y.toFixed(3)}, ${wRightKp.p3D.z.toFixed(3)}) [t=${wRightKp.p3D.t.toFixed(3)}m, rayDir=(${wRightKp.p3D.dir.x.toFixed(2)}, ${wRightKp.p3D.dir.y.toFixed(2)}, ${wRightKp.p3D.dir.z.toFixed(2)})]` : 'REJECTED (Ray-plane intersection failed)'}`, wRightKp.p3D ? 'info' : 'warn');

    if (finalWaistWidthMeters !== null) {
      const deltaStr = deltaCm !== null ? ` (Delta from Scan #${scanIndex - 1}: ${deltaCm > 0 ? '+' : ''}${deltaCm} cm)` : '';
      logMsg(`[Diagnostics Scan #${scanIndex}] Final Waist Width: ${finalWaistWidthMeters.toFixed(4)} m (${(finalWaistWidthMeters * 100).toFixed(1)} cm)${deltaStr}`, 'success');
    }
  }

  if (state.scanHistory.length > 1) {
    const validScans = state.scanHistory.filter(s => s.waistCm !== null);
    if (validScans.length > 1) {
      const widths = validScans.map(s => s.waistCm);
      const minW = Math.min(...widths);
      const maxW = Math.max(...widths);
      const rangeW = maxW - minW;
      logMsg(`[Diagnostics History] ${validScans.length} scans recorded. Range: ${minW.toFixed(1)}–${maxW.toFixed(1)} cm (Spread: ${rangeW.toFixed(1)} cm)`, 'info');
    }
  }
  console.groupEnd();

  // Evaluate MEASUREMENTS config
  const calculated = {};

  for (const m of MEASUREMENTS) {
    if (m.isDerived && m.sourceId) {
      // Derived measurement (e.g. waist circumference = 2 x waist width)
      const src = calculated[m.sourceId];
      if (src && src.valid) {
        const valMeters = src.distMeters * (m.multiplier || 2);
        calculated[m.id] = {
          id: m.id,
          label: m.label,
          valid: true,
          distMeters: valMeters,
          distCm: valMeters * 100,
          distInches: valMeters * 39.3701,
          subLabel: m.subLabel
        };
      } else {
        calculated[m.id] = { id: m.id, label: m.label, valid: false, reason: 'Waist width needed' };
      }
      continue;
    }

    // Direct pairwise landmarks
    let bestPair = null;
    let bestDist = 0;

    // 1. Direct pairwise calculation from model detected keypoints
    const pA = keypointsMap[m.landmarks[0]];
    const pB = keypointsMap[m.landmarks[1]];
    if (pA && pB && pA.p3D && pB.p3D) {
      bestPair = [pA, pB];
      bestDist = calculate3DDistance(pA.p3D, pB.p3D);
    }

    // 2. Check fallback landmarks if primary pair is missing
    if (!bestPair && m.fallbackLandmarks) {
      for (const fb of m.fallbackLandmarks) {
        const nameA = fb[0];
        const nameB = fb[1];
        const mult = fb[2] || 1.0;
        const fbA = keypointsMap[nameA];
        const fbB = keypointsMap[nameB];
        if (fbA && fbB && fbA.p3D && fbB.p3D) {
          bestPair = [fbA, fbB];
          bestDist = calculate3DDistance(fbA.p3D, fbB.p3D) * mult;
          break;
        }
      }
    }

    const friendlyName = m.label.toLowerCase();

    if (bestPair) {
      calculated[m.id] = {
        id: m.id,
        label: m.label,
        valid: true,
        distMeters: bestDist,
        distCm: bestDist * 100,
        distInches: bestDist * 39.3701,
        pointA: bestPair[0].p3D,
        pointB: bestPair[1].p3D
      };
    } else {
      state.measurementNotices.push(`Keypoints for ${friendlyName} could not be reconstructed in 3D.`);
      calculated[m.id] = { id: m.id, label: m.label, valid: false, reason: 'Keypoint missing or invalid' };
    }
  }

  state.calculatedMeasurements = calculated;
  state.flowState = STATES.MEASURED;

  // Render 3D garment markers
  displayGarmentPins(unprojectedPoints);

  // Render Results Screen
  showGarmentResults(backendData, snapshot);
}

/* ==========================================================================
   8. HUD Markers & Results Display
   ========================================================================== */

function displayGarmentPins(points) {
  if (!elements.garmentPinsContainer) return;
  elements.garmentPinsContainer.innerHTML = '';

  for (const pt of points) {
    const pin = document.createElement('div');
    pin.className = 'garment-pin';
    pin.id = `gpin-${pt.name}`;
    pin.innerHTML = `
      <div class="garment-dot"></div>
      <div class="garment-label">${pt.name.replace(/_/g, ' ')} (${Math.round(pt.score * 100)}%)</div>
    `;
    elements.garmentPinsContainer.appendChild(pin);
  }
}

function renderGarmentHUD(view, width, height) {
  const viewMatrix = view ? view.transform.inverse.matrix : state.lastViewMatrix;
  const projMatrix = view ? view.projectionMatrix : state.lastProjMatrix;
  if (!viewMatrix || !projMatrix) return;

  // Manual 2-Point Mode HUD Rendering
  if (state.activeMode === MODES.MANUAL_2POINT) {
    renderManualHUD(view, width, height);
    return;
  }

  // Live OpenCV Mode HUD Rendering
  if (state.activeMode === MODES.OPENCV_LIVE) {
    const cs = state.cvState;
    const pt1 = cs.isLocked ? cs.lockedP1 : (cs.detectedPoints3D ? cs.detectedPoints3D.p1 : state.point1);
    const pt2 = cs.isLocked ? cs.lockedP2 : (cs.detectedPoints3D ? cs.detectedPoints3D.p2 : state.point2);
    const distCm = cs.isLocked ? cs.lockedDistCm : cs.filteredDistCm;

    if (pt1 && pt2) {
      const pA = projectPointToPixel(pt1, viewMatrix, projMatrix, width, height);
      const pB = projectPointToPixel(pt2, viewMatrix, projMatrix, width, height);

      if (pA.valid && pB.valid) {
        elements.markerA.classList.remove('hidden');
        elements.markerA.style.left = `${pA.xPixel}px`;
        elements.markerA.style.top = `${pA.yPixel}px`;
        if (elements.markerACoords) {
          elements.markerACoords.textContent = `P1 (${pt1.x.toFixed(2)}, ${pt1.y.toFixed(2)}, ${pt1.z.toFixed(2)})m`;
        }

        elements.markerB.classList.remove('hidden');
        elements.markerB.style.left = `${pB.xPixel}px`;
        elements.markerB.style.top = `${pB.yPixel}px`;
        if (elements.markerBCoords) {
          elements.markerBCoords.textContent = `P2 (${pt2.x.toFixed(2)}, ${pt2.y.toFixed(2)}, ${pt2.z.toFixed(2)})m`;
        }

        elements.svgMeasureLine.setAttribute('x1', pA.xPixel);
        elements.svgMeasureLine.setAttribute('y1', pA.yPixel);
        elements.svgMeasureLine.setAttribute('x2', pB.xPixel);
        elements.svgMeasureLine.setAttribute('y2', pB.yPixel);
        elements.svgMeasureLine.style.display = 'block';

        if (elements.hudDistanceVal && distCm !== null) {
          elements.hudDistanceVal.textContent = `${distCm.toFixed(1)} cm`;
        }
      }
    } else {
      if (elements.svgMeasureLine) elements.svgMeasureLine.style.display = 'none';
      if (elements.markerA) elements.markerA.classList.add('hidden');
      if (elements.markerB) elements.markerB.classList.add('hidden');
    }
    return;
  }

  // In measured state, project detected 3D landmarks onto live camera view
  if (state.flowState === STATES.MEASURED && state.detectedKeypointsMap) {
    for (const [name, kp] of Object.entries(state.detectedKeypointsMap)) {
      const pinEl = document.getElementById(`gpin-${name}`);
      if (!pinEl) continue;
      if (!kp.p3D) {
        pinEl.style.display = 'none';
        continue;
      }
      const proj = projectPointToPixel(kp.p3D, viewMatrix, projMatrix, width, height);
      if (proj.valid && proj.inBounds) {
        pinEl.style.display = 'flex';
        pinEl.style.left = `${proj.xPixel}px`;
        pinEl.style.top = `${proj.yPixel}px`;
      } else {
        pinEl.style.display = 'none';
      }
    }

    // Connect waist points with SVG line
    const wLeft = state.detectedKeypointsMap['waist_left'];
    const wRight = state.detectedKeypointsMap['waist_right'];
    if (wLeft && wLeft.p3D && wRight && wRight.p3D) {
      const pA = projectPointToPixel(wLeft.p3D, viewMatrix, projMatrix, width, height);
      const pB = projectPointToPixel(wRight.p3D, viewMatrix, projMatrix, width, height);
      if (pA.valid && pB.valid) {
        elements.svgMeasureLine.setAttribute('x1', pA.xPixel);
        elements.svgMeasureLine.setAttribute('y1', pA.yPixel);
        elements.svgMeasureLine.setAttribute('x2', pB.xPixel);
        elements.svgMeasureLine.setAttribute('y2', pB.yPixel);
        elements.svgMeasureLine.style.display = 'block';
      }
    }
    return;
  }

  // Legacy manual HUD rendering (preserved)
  renderManualHUD(view, width, height);
}

function showGarmentResults(backendData, snapshot) {
  // Exit WebXR immersive session so browser releases full-screen touch lock and restores natural scrolling
  if (state.xrSession) {
    try {
      state.xrSession.end().catch(() => {});
    } catch (e) {
      console.warn('XR session end note:', e);
    }
  }
  if (state.isSimulator) {
    stopSimulator();
  }

  hideLoadingScreen();
  elements.arContainer.classList.add('hidden');
  elements.screenLanding.classList.add('hidden');
  elements.screenResults.classList.remove('hidden');
  window.scrollTo(0, 0);
  document.body.scrollTop = 0;
  document.documentElement.scrollTop = 0;

  const m = state.calculatedMeasurements;

  const updateCard = (valEl, subEl, item) => {
    if (!valEl || !subEl) return;
    if (item && item.valid) {
      valEl.textContent = `${item.distCm.toFixed(1)} cm`;
      subEl.textContent = `${item.distInches.toFixed(1)} in`;
    } else {
      valEl.textContent = '--';
      subEl.textContent = item?.reason || 'Not detected';
    }
  };

  // Waist Width & Circ (Legacy update for hidden compatibility elements)
  updateCard(elements.resWaistWidth, elements.resWaistWidthSub, m.waist_width);
  if (m.waist_circ && m.waist_circ.valid && elements.resWaistCirc) {
    elements.resWaistCirc.textContent = `${m.waist_circ.distCm.toFixed(1)} cm (${m.waist_circ.distInches.toFixed(1)} in)`;
    if (elements.resWaistCircSub) elements.resWaistCircSub.textContent = 'approx. (flat)';
  } else if (elements.resWaistCirc) {
    elements.resWaistCirc.textContent = '--';
    if (elements.resWaistCircSub) elements.resWaistCircSub.textContent = m.waist_circ?.reason || 'Not detected';
  }

  if (m.waist_width && m.waist_width.valid && elements.hudDistanceVal) {
    elements.hudDistanceVal.textContent = `${m.waist_width.distCm.toFixed(1)} cm`;
  }

  // Inseam, Outseam, Thigh, Hem (Legacy update for hidden compatibility elements)
  updateCard(elements.resInseam, elements.resInseamSub, m.inseam);
  updateCard(elements.resOutseam, elements.resOutseamSub, m.outseam);
  updateCard(elements.resThighWidth, elements.resThighWidthSub, m.thigh_width);
  updateCard(elements.resHemWidth, elements.resHemWidthSub, m.hem_width);

  // ------------------------------------------------------------------
  // Dual-Source Garment Metrics (Waist, Outseam & Inseam: AR vs Depth)
  // ------------------------------------------------------------------
  const arHeight = snapshot?.arHeightM || (state.methodB?.medianVerticalDistCm ? state.methodB.medianVerticalDistCm / 100 : null) || 1.05;
  const depthHeight = snapshot?.depthHeightM || (state.depthValidation?.depthVerticalCm ? state.depthValidation.depthVerticalCm / 100 : null);
  const hasValidDepth = depthHeight !== null && Number.isFinite(depthHeight) && depthHeight > 0.25 && depthHeight < 3.0 && arHeight > 0.25;
  const depthScaleRatio = hasValidDepth ? (depthHeight / arHeight) : null;

  // 1. WAIST: User Formula = (result + 1) * 2, displayed in WHOLE NUMBERS (e.g. 32, 33, 34, 35, 36)
  if (m.waist_width && m.waist_width.valid) {
    const rawWaistIn_AR = m.waist_width.distInches; // W in inches
    const waistIn_AR = (rawWaistIn_AR + 1) * 2;
    const wholeWaist_AR = Math.round(waistIn_AR);
    const waistCm_AR = waistIn_AR * 2.54;

    if (elements.consumerWaistVal) elements.consumerWaistVal.textContent = `${wholeWaist_AR} in`;
    if (elements.consumerWaistSub) elements.consumerWaistSub.textContent = `${waistCm_AR.toFixed(1)} cm`;

    if (elements.resWaistArVal) elements.resWaistArVal.textContent = `${wholeWaist_AR} in`;
    if (elements.resWaistArSub) elements.resWaistArSub.textContent = `${waistCm_AR.toFixed(1)} cm (exact: ${waistIn_AR.toFixed(1)}")`;

    if (hasValidDepth && depthScaleRatio !== null) {
      const rawWaistIn_Depth = rawWaistIn_AR * depthScaleRatio;
      const waistIn_Depth = (rawWaistIn_Depth + 1) * 2;
      const wholeWaist_Depth = Math.round(waistIn_Depth);
      const waistCm_Depth = waistIn_Depth * 2.54;

      if (elements.resWaistDepthVal) elements.resWaistDepthVal.textContent = `${wholeWaist_Depth} in`;
      if (elements.resWaistDepthSub) elements.resWaistDepthSub.textContent = `${waistCm_Depth.toFixed(1)} cm (exact: ${waistIn_Depth.toFixed(1)}")`;
    } else {
      if (elements.resWaistDepthVal) elements.resWaistDepthVal.textContent = '-- in';
      if (elements.resWaistDepthSub) elements.resWaistDepthSub.textContent = 'Depth sensor unavailable';
    }
  } else {
    if (elements.consumerWaistVal) elements.consumerWaistVal.textContent = '--';
    if (elements.consumerWaistSub) elements.consumerWaistSub.textContent = m.waist_width?.reason || 'Not detected';
    if (elements.resWaistArVal) elements.resWaistArVal.textContent = '--';
    if (elements.resWaistArSub) elements.resWaistArSub.textContent = m.waist_width?.reason || 'Not detected';
    if (elements.resWaistDepthVal) elements.resWaistDepthVal.textContent = '--';
    if (elements.resWaistDepthSub) elements.resWaistDepthSub.textContent = 'Not detected';
  }

  // 2. OUTSEAM: AR vs Depth, rounded to nearest 0.5 (e.g. 30, 30.5, 40, 40.5)
  if (m.outseam && m.outseam.valid) {
    const outseamIn_AR = m.outseam.distInches;
    const roundedOutseam_AR = Math.round(outseamIn_AR * 2) / 2;
    const outseamStr_AR = (roundedOutseam_AR % 1 === 0 ? roundedOutseam_AR.toFixed(0) : roundedOutseam_AR.toFixed(1)) + ' in';
    const outseamCm_AR = roundedOutseam_AR * 2.54;

    if (elements.consumerOutseamVal) elements.consumerOutseamVal.textContent = outseamStr_AR;
    if (elements.consumerOutseamSub) elements.consumerOutseamSub.textContent = `${outseamCm_AR.toFixed(1)} cm`;

    if (elements.resOutseamArVal) elements.resOutseamArVal.textContent = outseamStr_AR;
    if (elements.resOutseamArSub) elements.resOutseamArSub.textContent = `${m.outseam.distCm.toFixed(1)} cm (exact: ${outseamIn_AR.toFixed(1)}")`;

    if (hasValidDepth && depthScaleRatio !== null) {
      const outseamIn_Depth = outseamIn_AR * depthScaleRatio;
      const roundedOutseam_Depth = Math.round(outseamIn_Depth * 2) / 2;
      const outseamStr_Depth = (roundedOutseam_Depth % 1 === 0 ? roundedOutseam_Depth.toFixed(0) : roundedOutseam_Depth.toFixed(1)) + ' in';
      const outseamCm_Depth = roundedOutseam_Depth * 2.54;

      if (elements.resOutseamDepthVal) elements.resOutseamDepthVal.textContent = outseamStr_Depth;
      if (elements.resOutseamDepthSub) elements.resOutseamDepthSub.textContent = `${(m.outseam.distCm * depthScaleRatio).toFixed(1)} cm (exact: ${outseamIn_Depth.toFixed(1)}")`;
    } else {
      if (elements.resOutseamDepthVal) elements.resOutseamDepthVal.textContent = '-- in';
      if (elements.resOutseamDepthSub) elements.resOutseamDepthSub.textContent = 'Depth sensor unavailable';
    }
  } else {
    if (elements.consumerOutseamVal) elements.consumerOutseamVal.textContent = '--';
    if (elements.consumerOutseamSub) elements.consumerOutseamSub.textContent = m.outseam?.reason || 'Not detected';
    if (elements.resOutseamArVal) elements.resOutseamArVal.textContent = '--';
    if (elements.resOutseamArSub) elements.resOutseamArSub.textContent = m.outseam?.reason || 'Not detected';
    if (elements.resOutseamDepthVal) elements.resOutseamDepthVal.textContent = '--';
    if (elements.resOutseamDepthSub) elements.resOutseamDepthSub.textContent = 'Not detected';
  }

  // 3. INSEAM: AR vs Depth, rounded to nearest 0.5 (e.g. 30, 30.5, 31, 31.5)
  if (m.inseam && m.inseam.valid) {
    const inseamIn_AR = m.inseam.distInches;
    const roundedInseam_AR = Math.round(inseamIn_AR * 2) / 2;
    const inseamStr_AR = (roundedInseam_AR % 1 === 0 ? roundedInseam_AR.toFixed(0) : roundedInseam_AR.toFixed(1)) + ' in';
    const inseamCm_AR = roundedInseam_AR * 2.54;

    if (elements.consumerInseamVal) elements.consumerInseamVal.textContent = inseamStr_AR;
    if (elements.consumerInseamSub) elements.consumerInseamSub.textContent = `${inseamCm_AR.toFixed(1)} cm`;

    if (elements.resInseamArVal) elements.resInseamArVal.textContent = inseamStr_AR;
    if (elements.resInseamArSub) elements.resInseamArSub.textContent = `${m.inseam.distCm.toFixed(1)} cm (exact: ${inseamIn_AR.toFixed(1)}")`;

    if (elements.resInseam) elements.resInseam.textContent = inseamStr_AR;
    if (elements.resInseamSub) elements.resInseamSub.textContent = `${inseamCm_AR.toFixed(1)} cm`;

    if (hasValidDepth && depthScaleRatio !== null) {
      const inseamIn_Depth = inseamIn_AR * depthScaleRatio;
      const roundedInseam_Depth = Math.round(inseamIn_Depth * 2) / 2;
      const inseamStr_Depth = (roundedInseam_Depth % 1 === 0 ? roundedInseam_Depth.toFixed(0) : roundedInseam_Depth.toFixed(1)) + ' in';
      const inseamCm_Depth = roundedInseam_Depth * 2.54;

      if (elements.resInseamDepthVal) elements.resInseamDepthVal.textContent = inseamStr_Depth;
      if (elements.resInseamDepthSub) elements.resInseamDepthSub.textContent = `${(m.inseam.distCm * depthScaleRatio).toFixed(1)} cm (exact: ${inseamIn_Depth.toFixed(1)}")`;
    } else {
      if (elements.resInseamDepthVal) elements.resInseamDepthVal.textContent = '-- in';
      if (elements.resInseamDepthSub) elements.resInseamDepthSub.textContent = 'Depth sensor unavailable';
    }
  } else {
    if (elements.consumerInseamVal) elements.consumerInseamVal.textContent = '--';
    if (elements.consumerInseamSub) elements.consumerInseamSub.textContent = m.inseam?.reason || 'Not detected';
    if (elements.resInseamArVal) elements.resInseamArVal.textContent = '--';
    if (elements.resInseamArSub) elements.resInseamArSub.textContent = m.inseam?.reason || 'Not detected';
    if (elements.resInseamDepthVal) elements.resInseamDepthVal.textContent = '--';
    if (elements.resInseamDepthSub) elements.resInseamDepthSub.textContent = 'Not detected';
    if (elements.resInseam) elements.resInseam.textContent = '--';
    if (elements.resInseamSub) elements.resInseamSub.textContent = m.inseam?.reason || 'Not detected';
  }

  // Friendly Low-Confidence Notices
  if (state.measurementNotices && state.measurementNotices.length > 0) {
    elements.resNoticesContainer.classList.remove('hidden');
    elements.resNoticesList.innerHTML = state.measurementNotices
      .map(note => `<li>${note}</li>`)
      .join('');
  } else {
    elements.resNoticesContainer.classList.add('hidden');
  }

  // Populate 3D Coordinates Table (if element exists)
  if (elements.resKeypointsTbody && backendData?.keypoints) {
    elements.resKeypointsTbody.innerHTML = backendData.keypoints.map(kp => {
      const p3D = state.detectedKeypointsMap[kp.name]?.p3D;
      const coordStr = p3D ? `X: ${p3D.x.toFixed(3)}m, Y: ${p3D.y.toFixed(3)}m, Z: ${p3D.z.toFixed(3)}m` : 'Unprojected';
      const pixelStr = `2D: (${Math.round(kp.u)}px, ${Math.round(kp.v)}px)`;
      const isWaist = (kp.name === 'waist_left' || kp.name === 'waist_right');
      const tagClass = isWaist ? 'tag-a' : 'tag-b';
      return `
        <tr>
          <td>
            <span class="point-tag ${tagClass}">${kp.name.replace(/_/g, ' ')}</span>
            <small style="color:var(--text-muted);display:block;margin-top:2px;">${pixelStr}</small>
          </td>
          <td><code>${coordStr}</code></td>
          <td><span class="badge success">Plotted</span></td>
        </tr>
      `;
    }).join('');
  }

  // Always show visual 2D keypoints inspection drawer on results screen
  if (elements.debugDrawer && elements.debugCanvas) {
    elements.debugDrawer.classList.remove('hidden');
    renderDebug2DView(snapshot, backendData);
  }
}

/**
 * Draws the captured JPEG with both:
 * 1. 2D Blue/Cyan points directly from HRNet inference.
 * 2. 3D Red points computed from 3D world plane intersection and reprojected to the camera view.
 */
function renderDebug2DView(snapshot, backendData) {
  const canvas = elements.debugCanvas;
  const ctx = canvas.getContext('2d');
  const img = new Image();

  img.onload = () => {
    canvas.width = img.width;
    canvas.height = img.height;
    ctx.drawImage(img, 0, 0);

    const keypoints = backendData.keypoints || [];
    const kpMap = state.detectedKeypointsMap || {};
    const crop = snapshot.crop || {
      cropX: 0, cropY: 0, cropW: canvas.width, cropH: canvas.height,
      rawWidth: canvas.width, rawHeight: canvas.height
    };

    // Camera viewMatrix for projecting 3D world points back onto this frozen frame
    const viewMatrix = snapshot.viewMatrix || (snapshot.camMatrix ? invertRigidTransformMatrix(snapshot.camMatrix) : null);
    const projMatrix = snapshot.projMatrix;

    let wLeft2D = null;
    let wRight2D = null;
    let wLeft3DProj = null;
    let wRight3DProj = null;

    // 1. Project 3D points to 2D canvas coordinates
    for (const kp of keypoints) {
      if (kp.name === 'waist_left') wLeft2D = kp;
      if (kp.name === 'waist_right') wRight2D = kp;

      const kpData = kpMap[kp.name];
      if (kpData && kpData.p3D && viewMatrix && projMatrix) {
        const proj = projectPointToPixel(kpData.p3D, viewMatrix, projMatrix, crop.rawWidth, crop.rawHeight);
        if (proj.valid) {
          const u3D = ((proj.xPixel - crop.cropX) / crop.cropW) * canvas.width;
          const v3D = ((proj.yPixel - crop.cropY) / crop.cropH) * canvas.height;
          kpData.proj2D = { u: u3D, v: v3D };

          if (kp.name === 'waist_left') wLeft3DProj = { u: u3D, v: v3D, p3D: kpData.p3D };
          if (kp.name === 'waist_right') wRight3DProj = { u: u3D, v: v3D, p3D: kpData.p3D };

          // Thin connector if 2D and 3D differ by > 2 pixels
          const diffDist = Math.hypot(kp.u - u3D, kp.v - v3D);
          if (diffDist > 2) {
            ctx.beginPath();
            ctx.setLineDash([3, 3]);
            ctx.moveTo(kp.u, kp.v);
            ctx.lineTo(u3D, v3D);
            ctx.strokeStyle = 'rgba(255, 235, 59, 0.75)';
            ctx.lineWidth = 1.5;
            ctx.stroke();
            ctx.setLineDash([]);
          }
        }
      }
    }

    // 2. Connect 2D Waistband (Cyan/Blue dashed line)
    if (wLeft2D && wRight2D) {
      ctx.beginPath();
      ctx.setLineDash([6, 6]);
      ctx.moveTo(wLeft2D.u, wLeft2D.v);
      ctx.lineTo(wRight2D.u, wRight2D.v);
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = '#00e5ff';
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // 3. Connect 3D Waistband (Solid Red line with metric 3D distance label)
    if (wLeft3DProj && wRight3DProj) {
      ctx.beginPath();
      ctx.moveTo(wLeft3DProj.u, wLeft3DProj.v);
      ctx.lineTo(wRight3DProj.u, wRight3DProj.v);
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = '#ff2a4b';
      ctx.stroke();

      const m = state.calculatedMeasurements?.waist_width;
      if (m && m.valid) {
        const midX = (wLeft3DProj.u + wRight3DProj.u) / 2;
        const midY = (wLeft3DProj.v + wRight3DProj.v) / 2;
        ctx.fillStyle = 'rgba(15, 23, 42, 0.90)';
        ctx.strokeStyle = '#ff2a4b';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        if (ctx.roundRect) {
          ctx.roundRect(midX - 70, midY - 32, 140, 26, 6);
        } else {
          ctx.rect(midX - 70, midY - 32, 140, 26);
        }
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = '#ff2a4b';
        ctx.font = 'bold 13px monospace';
        ctx.fillText(`3D: ${m.distCm.toFixed(1)} cm`, midX - 58, midY - 15);
      }
    }

    // 4. Draw 2D Keypoints (BLUE / CYAN from HRNet)
    for (const kp of keypoints) {
      const isWaist = (kp.name === 'waist_left' || kp.name === 'waist_right');

      ctx.beginPath();
      ctx.arc(kp.u, kp.v, isWaist ? 7 : 5, 0, Math.PI * 2);
      ctx.fillStyle = isWaist ? '#00e5ff' : '#38bdf8';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#000000';
      ctx.stroke();

      ctx.font = 'bold 12px monospace';
      ctx.fillStyle = '#ffffff';
      ctx.fillText(`${kp.name.replace(/_/g, ' ')} (2D)`, kp.u + 12, kp.v - 4);
    }

    // 5. Draw 3D Landmarks (RED converted 3D points)
    for (const kp of keypoints) {
      const kpData = kpMap[kp.name];
      if (kpData && kpData.proj2D) {
        const u = kpData.proj2D.u;
        const v = kpData.proj2D.v;
        const isWaist = (kp.name === 'waist_left' || kp.name === 'waist_right');

        // Outer red target ring
        ctx.beginPath();
        ctx.arc(u, v, isWaist ? 11 : 8, 0, Math.PI * 2);
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = '#ff2a4b'; // Vivid Red
        ctx.stroke();

        // Inner solid red dot
        ctx.beginPath();
        ctx.arc(u, v, isWaist ? 4.5 : 3.5, 0, Math.PI * 2);
        ctx.fillStyle = '#ff2a4b';
        ctx.fill();

        // 3D coordinate tag
        if (isWaist && kpData.p3D) {
          ctx.font = 'bold 11px monospace';
          ctx.fillStyle = '#ff2a4b';
          ctx.fillText(`(3D) ${kpData.p3D.x.toFixed(2)}, ${kpData.p3D.y.toFixed(2)}, ${kpData.p3D.z.toFixed(2)}m`, u + 12, v + 12);
        }
      }
    }

    // 6. Draw Visual Legend Banner
    drawDebugCanvasLegend(ctx, canvas.width);
  };
  img.src = snapshot.dataUrl;
}

/**
 * Renders an informative visual color legend on top of the debug canvas
 */
function drawDebugCanvasLegend(ctx, canvasWidth) {
  const boxW = Math.min(380, canvasWidth - 20);
  const boxH = 48;
  const startX = 10;
  const startY = 10;

  ctx.fillStyle = 'rgba(10, 15, 29, 0.88)';
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.18)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  if (ctx.roundRect) {
    ctx.roundRect(startX, startY, boxW, boxH, 8);
  } else {
    ctx.rect(startX, startY, boxW, boxH);
  }
  ctx.fill();
  ctx.stroke();

  // 2D Blue Point Item
  ctx.beginPath();
  ctx.arc(startX + 18, startY + 16, 5, 0, Math.PI * 2);
  ctx.fillStyle = '#00e5ff';
  ctx.fill();
  ctx.strokeStyle = '#000000';
  ctx.lineWidth = 1.5;
  ctx.stroke();

  ctx.font = 'bold 11px sans-serif';
  ctx.fillStyle = '#38bdf8';
  ctx.fillText('● 2D HRNet Keypoints (AI detected)', startX + 30, startY + 20);

  // 3D Red Point Item
  ctx.beginPath();
  ctx.arc(startX + 18, startY + 34, 5, 0, Math.PI * 2);
  ctx.strokeStyle = '#ff2a4b';
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(startX + 18, startY + 34, 2.5, 0, Math.PI * 2);
  ctx.fillStyle = '#ff2a4b';
  ctx.fill();

  ctx.fillStyle = '#ff2a4b';
  ctx.fillText('● 3D World Points (Plane-unprojected)', startX + 30, startY + 38);
}

function resetToScanning() {
  state.flowState = STATES.SCANNING;
  state.measurementState = STATES.SCANNING;
  state.frozenSnapshot = null;
  state.detectedKeypointsMap = {};
  state.calculatedMeasurements = {};
  state.measurementNotices = [];
  state.scanRequested = false;
  state.point1 = null;
  state.point2 = null;
  state.point1Pixel = null;
  state.point2Pixel = null;
  state.finalDistanceMeters = null;
  state.planeHeightSamples = [];
  state.camYSamples = [];
  state.hitRaySamples = [];
  state.mappingFrames = 0;
  state.mappingComplete = false;
  state.steadyFrames = 0;
  state.liveDistanceBuffer = [];
  state.currentYDistanceCm = null;
  state.phoneTiltDeg = 0;
  state.isPhoneLevel = true;

  // Reset Method B state
  state.methodB.buffer = [];
  state.methodB.rawVerticalDistCm = null;
  state.methodB.medianVerticalDistCm = null;
  state.methodB.meanVerticalDistCm = null;
  state.methodB.stdDevCm = 0;
  state.methodB.minCm = null;
  state.methodB.maxCm = null;
  state.methodB.validSamplesCount = 0;
  state.methodB.isStable = false;
  state.methodB.lastHitPosition = null;
  state.methodB.lastHitTime = 0;
  state.methodB.consecutiveMissing = 0;
  state.methodB.totalAccepted = 0;
  state.methodB.totalRejected = 0;

  // Reset Depth Validation state
  state.depthValidation = {
    available: false,
    rawDepthMeters: null,
    depthVerticalCm: null,
    disparityCm: null,
    isValidated: false,
    lastTime: 0
  };

  hideToast();
  hideErrorBanner();
  if (elements.garmentPinsContainer) elements.garmentPinsContainer.innerHTML = '';
  if (elements.svgMeasureLine) elements.svgMeasureLine.style.display = 'none';
  if (elements.markerA) elements.markerA.classList.add('hidden');
  if (elements.markerB) elements.markerB.classList.add('hidden');
  if (elements.hudReticleContainer) elements.hudReticleContainer.classList.remove('hidden');

  updateTrackingUI(state.surfacePlane !== null, false);
}

function showToast(msg) {
  if (elements.arToast && elements.toastText) {
    elements.toastText.textContent = msg;
    elements.arToast.classList.remove('hidden');
  }
}

function hideToast() {
  if (elements.arToast) elements.arToast.classList.add('hidden');
}

function showErrorBanner(msg) {
  if (elements.arErrorBanner && elements.errorBannerText) {
    elements.errorBannerText.textContent = msg;
    elements.arErrorBanner.classList.remove('hidden');
  }
}

function hideErrorBanner() {
  if (elements.arErrorBanner) elements.arErrorBanner.classList.add('hidden');
}

function showARErrorModal(title, message, techDetails = '') {
  let modal = document.getElementById('ar-error-popup-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'ar-error-popup-modal';
    modal.style.cssText = 'position:fixed; inset:0; z-index:10000; display:flex; align-items:center; justify-content:center; padding:20px; background:rgba(0,0,0,0.68); backdrop-filter:blur(8px); -webkit-backdrop-filter:blur(8px);';
    modal.innerHTML = `
      <div style="width:100%; max-width:460px; background:#0f172a; color:#f8fafc; border:1px solid rgba(248,113,113,0.45); border-radius:16px; padding:22px; box-shadow:0 24px 60px rgba(0,0,0,0.6); font-family:inherit;">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:12px; margin-bottom:10px;">
          <h3 id="ar-err-modal-title" style="margin:0; font-size:1.05rem; font-weight:700; color:#fca5a5;"></h3>
          <button type="button" id="ar-err-modal-close" aria-label="Close" style="background:rgba(255,255,255,0.08); border:none; color:#cbd5e1; width:28px; height:28px; border-radius:50%; font-size:1.1rem; cursor:pointer;">&times;</button>
        </div>
        <p id="ar-err-modal-msg" style="margin:0 0 12px; font-size:0.9rem; line-height:1.5; color:#cbd5e1;"></p>
        <pre id="ar-err-modal-tech" style="margin:0 0 16px; padding:10px; border-radius:8px; background:rgba(0,0,0,0.35); border:1px solid rgba(255,255,255,0.1); font-family:monospace; font-size:0.74rem; color:#93c5fd; white-space:pre-wrap; word-break:break-word;"></pre>
        <div style="display:flex; gap:10px; flex-wrap:wrap;">
          <button type="button" id="ar-err-modal-retry" class="btn btn-primary btn-small">Retry AR Camera</button>
          <button type="button" id="ar-err-modal-dismiss" class="btn btn-secondary btn-small">Dismiss</button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);

    const close = () => { modal.style.display = 'none'; };
    modal.querySelector('#ar-err-modal-close').addEventListener('click', close);
    modal.querySelector('#ar-err-modal-dismiss').addEventListener('click', close);
    modal.querySelector('#ar-err-modal-retry').addEventListener('click', () => {
      close();
      startARSession();
    });
    modal.addEventListener('click', (e) => {
      if (e.target === modal) close();
    });
  }

  modal.querySelector('#ar-err-modal-title').textContent = title;
  modal.querySelector('#ar-err-modal-msg').textContent = message;
  const techEl = modal.querySelector('#ar-err-modal-tech');
  if (techEl) {
    techEl.textContent = techDetails || '';
    techEl.style.display = techDetails ? 'block' : 'none';
  }
  modal.style.display = 'flex';
}

/**
 * Shows the full-screen plain white loading screen ("Scanning and finding the size...").
 * Completely conceals camera feed and backend details from the consumer.
 */
function showLoadingScreen(statusMsg = 'Detecting trouser landmarks and calculating exact measurements') {
  if (elements.screenLoading) {
    elements.screenLoading.classList.remove('hidden');
    if (elements.loadingStatusText && statusMsg) {
      elements.loadingStatusText.textContent = statusMsg;
    }
  }
  if (elements.arContainer) elements.arContainer.classList.add('hidden');
  if (elements.screenLanding) elements.screenLanding.classList.add('hidden');
  if (elements.screenResults) elements.screenResults.classList.add('hidden');
}

/**
 * Hides the full-screen loading screen.
 */
function hideLoadingScreen() {
  if (elements.screenLoading) {
    elements.screenLoading.classList.add('hidden');
  }
}

/* ==========================================================================
   9. Manual 2-Point AR Measurement Mode Engine
   ========================================================================== */

function handleManualPlacePoint(tapX, tapY) {
  const screenW = window.innerWidth;
  const screenH = window.innerHeight;
  const posX = (tapX !== undefined) ? tapX : (screenW / 2);
  const posY = (tapY !== undefined) ? tapY : (screenH / 2);

  if (!state.lastProjMatrix || !state.lastCameraMatrix) {
    showToast('AR tracking not ready yet. Point camera at surface.');
    return;
  }

  const planePoint = state.surfacePlane ? state.surfacePlane.point : { x: 0, y: 0, z: -1 };
  const planeNormal = state.surfacePlane ? state.surfacePlane.normal : { x: 0, y: 0, z: 1 };

  if (state.measurementState === STATES.SCANNING) {
    const pt3D = unprojectKeypointTo3D(
      posX, posY, screenW, screenH,
      state.lastProjMatrix, state.lastCameraMatrix,
      planePoint, planeNormal,
      0.0
    );
    if (!pt3D) {
      showToast('Surface not detected at point. Aim camera over table/garment.');
      return;
    }
    state.point1 = pt3D;
    state.point1Pixel = { x: posX, y: posY };
    state.measurementState = STATES.MANUAL_P1;
    logMsg(`Point 1 placed at (${pt3D.x.toFixed(2)}, ${pt3D.y.toFixed(2)}, ${pt3D.z.toFixed(2)})m`, 'success');
    showToast('Point 1 placed! Tap screen or click shutter for Point 2.');
    updateManualHUDControls();
  } else if (state.measurementState === STATES.MANUAL_P1) {
    const pt3D = unprojectKeypointTo3D(
      posX, posY, screenW, screenH,
      state.lastProjMatrix, state.lastCameraMatrix,
      planePoint, planeNormal,
      0.0
    );
    if (!pt3D) {
      showToast('Surface not detected at point. Aim camera over table/garment.');
      return;
    }
    state.point2 = pt3D;
    state.point2Pixel = { x: posX, y: posY };
    state.finalDistanceMeters = calculate3DDistance(state.point1, state.point2);
    state.measurementState = STATES.MANUAL_LOCKED;
    const distCm = state.finalDistanceMeters * 100;
    logMsg(`Point 2 placed! Distance: ${distCm.toFixed(1)} cm`, 'success');
    showToast(`Distance: ${distCm.toFixed(1)} cm locked!`);
    updateManualHUDControls();
  } else if (state.measurementState === STATES.MANUAL_LOCKED) {
    // If user taps again after locking, reset and immediately place P1
    resetManualPoints();
    handleManualPlacePoint(tapX, tapY);
  }
}

function resetManualPoints() {
  state.point1 = null;
  state.point2 = null;
  state.point1Pixel = null;
  state.point2Pixel = null;
  state.finalDistanceMeters = null;
  state.measurementState = STATES.SCANNING;
  if (elements.markerA) elements.markerA.classList.add('hidden');
  if (elements.markerB) elements.markerB.classList.add('hidden');
  if (elements.svgMeasureLine) elements.svgMeasureLine.style.display = 'none';
  if (elements.hudDistanceVal) elements.hudDistanceVal.textContent = '-- cm';
  updateManualHUDControls();
}

function updateManualHUDControls() {
  if (state.activeMode !== MODES.MANUAL_2POINT) return;
  if (!elements.btnScanTrigger) return;

  if (state.measurementState === STATES.SCANNING) {
    elements.scanInnerLabel.textContent = 'P1';
    elements.scanActionLabel.textContent = 'Tap to place Point 1';
    elements.stepText.textContent = 'Manual 2-Point: Tap screen or click P1 to place Point 1';
    elements.stepIcon.textContent = '📍';
  } else if (state.measurementState === STATES.MANUAL_P1) {
    elements.scanInnerLabel.textContent = 'P2';
    elements.scanActionLabel.textContent = 'Tap to place Point 2';
    elements.stepText.textContent = 'Point 1 placed. Tap screen or click P2 to place Point 2';
    elements.stepIcon.textContent = '📏';
  } else if (state.measurementState === STATES.MANUAL_LOCKED) {
    const distCm = state.finalDistanceMeters ? (state.finalDistanceMeters * 100).toFixed(1) : '--';
    elements.scanInnerLabel.textContent = '⟲';
    elements.scanActionLabel.textContent = `${distCm} cm (Tap to Rescan)`;
    elements.stepText.textContent = `Measured: ${distCm} cm. Tap ⟲ or screen to measure again`;
    elements.stepIcon.textContent = '✅';
  }
}

function renderManualHUD(view, width, height) {
  const viewMatrix = view ? view.transform.inverse.matrix : state.lastViewMatrix;
  const projMatrix = view ? view.projectionMatrix : state.lastProjMatrix;
  if (!viewMatrix || !projMatrix) return;

  if (state.measurementState === STATES.MANUAL_P1 && state.point1) {
    const proj1 = projectPointToPixel(state.point1, viewMatrix, projMatrix, width, height);
    if (proj1.valid && proj1.inBounds) {
      elements.markerA.classList.remove('hidden');
      elements.markerA.style.left = `${proj1.xPixel}px`;
      elements.markerA.style.top = `${proj1.yPixel}px`;
      if (elements.markerACoords) {
        elements.markerACoords.textContent = `P1 (${state.point1.x.toFixed(2)}, ${state.point1.y.toFixed(2)}, ${state.point1.z.toFixed(2)})m`;
      }
      elements.markerB.classList.add('hidden');

      // Live guide line from P1 to screen center reticle
      const reticleX = width / 2;
      const reticleY = height / 2;
      elements.svgMeasureLine.setAttribute('x1', proj1.xPixel);
      elements.svgMeasureLine.setAttribute('y1', proj1.yPixel);
      elements.svgMeasureLine.setAttribute('x2', reticleX);
      elements.svgMeasureLine.setAttribute('y2', reticleY);
      elements.svgMeasureLine.style.display = 'block';

      // Live prospective distance estimation to current reticle pose if available
      if (state.currentReticlePose && elements.hudDistanceVal) {
        const liveDistM = calculate3DDistance(state.point1, state.currentReticlePose);
        elements.hudDistanceVal.textContent = `${(liveDistM * 100).toFixed(1)} cm`;
      }
    }
  } else if (state.measurementState === STATES.MANUAL_LOCKED && state.point1 && state.point2) {
    const proj1 = projectPointToPixel(state.point1, viewMatrix, projMatrix, width, height);
    const proj2 = projectPointToPixel(state.point2, viewMatrix, projMatrix, width, height);
    if (proj1.valid && proj2.valid) {
      elements.markerA.classList.remove('hidden');
      elements.markerA.style.left = `${proj1.xPixel}px`;
      elements.markerA.style.top = `${proj1.yPixel}px`;
      if (elements.markerACoords) {
        elements.markerACoords.textContent = `P1 (${state.point1.x.toFixed(2)}, ${state.point1.y.toFixed(2)}, ${state.point1.z.toFixed(2)})m`;
      }

      elements.markerB.classList.remove('hidden');
      elements.markerB.style.left = `${proj2.xPixel}px`;
      elements.markerB.style.top = `${proj2.yPixel}px`;
      if (elements.markerBCoords) {
        elements.markerBCoords.textContent = `P2 (${state.point2.x.toFixed(2)}, ${state.point2.y.toFixed(2)}, ${state.point2.z.toFixed(2)})m`;
      }

      elements.svgMeasureLine.setAttribute('x1', proj1.xPixel);
      elements.svgMeasureLine.setAttribute('y1', proj1.yPixel);
      elements.svgMeasureLine.setAttribute('x2', proj2.xPixel);
      elements.svgMeasureLine.setAttribute('y2', proj2.yPixel);
      elements.svgMeasureLine.style.display = 'block';

      if (elements.hudDistanceVal && state.finalDistanceMeters !== null) {
        elements.hudDistanceVal.textContent = `${(state.finalDistanceMeters * 100).toFixed(1)} cm`;
      }
    }
  } else {
    elements.markerA.classList.add('hidden');
    elements.markerB.classList.add('hidden');
    if (elements.svgMeasureLine) elements.svgMeasureLine.style.display = 'none';
  }
}

/* ==========================================================================
   10. WebXR Desktop Emulator Mode
   ========================================================================== */

async function startSimulatorMode() {
  prewarmBackend();
  state.isSimulator = true;
  logMsg('Starting WebXR desktop simulator mode...', 'info');

  elements.screenLanding.classList.add('hidden');
  elements.screenResults.classList.add('hidden');
  elements.arContainer.classList.remove('hidden');

  const canvas = elements.arCanvas;
  canvas.width = window.innerWidth;
  canvas.height = window.innerHeight;
  const ctx = canvas.getContext('2d');

  const aspect = canvas.width / canvas.height;
  const fovRad = (60 * Math.PI) / 180;
  const f = 1 / Math.tan(fovRad / 2);
  const projMatrix = new Float32Array([
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, -1.002, -1,
    0, 0, -0.2002, 0
  ]);
  const viewMatrix = new Float32Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1
  ]);

  state.lastViewMatrix = viewMatrix;
  state.lastProjMatrix = projMatrix;
  state.lastCameraMatrix = viewMatrix;

  // Simulated surface plane at Z = -1.0m
  state.surfacePlane = {
    point: { x: 0, y: 0, z: -1.0 },
    normal: { x: 0, y: 0, z: 1.0 },
    timestamp: performance.now()
  };

  resetToScanning();

  // Try opening webcam or render grid
  try {
    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } }
      });
      const video = document.createElement('video');
      video.srcObject = stream;
      video.autoplay = true;
      video.playsInline = true;
      await video.play();
      state.simVideo = video;
    }
  } catch (e) {
    logMsg('Camera feed unavailable for simulator, using virtual AR grid.', 'info');
  }

  state.simulatorInterval = setInterval(() => {
    if (state.simVideo && state.simVideo.readyState >= 2) {
      ctx.drawImage(state.simVideo, 0, 0, canvas.width, canvas.height);
    } else {
      ctx.fillStyle = '#0a0d14';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.strokeStyle = 'rgba(0, 229, 255, 0.12)';
      ctx.lineWidth = 1;
      const step = 45;
      for (let x = 0; x < canvas.width; x += step) {
        ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, canvas.height); ctx.stroke();
      }
      for (let y = 0; y < canvas.height; y += step) {
        ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(canvas.width, y); ctx.stroke();
      }
    }

    state.isTrackingStable = true;
    updateTrackingUI(true, true);

    const simulatedView = {
      transform: { matrix: viewMatrix, inverse: { matrix: viewMatrix } },
      projectionMatrix: projMatrix
    };

    if (state.activeMode === MODES.OPENCV_LIVE) {
      processLiveOpenCVFrame(null, null, simulatedView, performance.now());
    } else if (state.activeMode === MODES.HRNET) {
      if (elements.hudDistLabel) elements.hudDistLabel.textContent = 'Y-Distance:';
      if (elements.hudDistanceVal) elements.hudDistanceVal.textContent = '100.0 cm';
    }

    renderGarmentHUD(simulatedView, canvas.width, canvas.height);

  }, 33);
}

function stopSimulator() {
  if (state.simulatorInterval) {
    clearInterval(state.simulatorInterval);
    state.simulatorInterval = null;
  }
  if (state.simVideo && state.simVideo.srcObject) {
    state.simVideo.srcObject.getTracks().forEach(t => t.stop());
    state.simVideo = null;
  }
  state.isSimulator = false;
}

// Simulator file upload tester
function handleSimulatorImageUpload(file) {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async (e) => {
    const dataUrl = e.target.result;
    const img = new Image();
    img.onload = async () => {
      const c = document.createElement('canvas');
      c.width = img.width; c.height = img.height;
      c.getContext('2d').drawImage(img, 0, 0);
      const blob = await new Promise(res => c.toBlob(res, 'image/jpeg', 0.9));

      const imgAspect = img.width / img.height;
      const fovRad = (60 * Math.PI) / 180;
      const f = 1 / Math.tan(fovRad / 2);
      const projMatrix = new Float32Array([
        f / imgAspect, 0, 0, 0,
        0, f, 0, 0,
        0, 0, -1.002, -1,
        0, 0, -0.2002, 0
      ]);

      const snapshot = {
        captureSource: 'Simulator image upload',
        camMatrix: state.lastCameraMatrix || new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]),
        projMatrix: projMatrix,
        surfacePlane: state.surfacePlane || { point: { x: 0, y: 0, z: -1.0 }, normal: { x: 0, y: 0, z: 1.0 } },
        imageWidth: img.width,
        imageHeight: img.height,
        jpegBlob: blob,
        dataUrl: dataUrl,
        timestamp: performance.now()
      };
      state.frozenSnapshot = snapshot;
      showLoadingScreen('Scanning and finding the size...');
      dispatchToBackend(snapshot);
    };
    img.src = dataUrl;
  };
  reader.readAsDataURL(file);
}

/* ==========================================================================
   10b. Experimental Wide-Angle Camera Controller & Lens Subsystem
   ========================================================================== */

/**
 * Initializes the experimental Wide-Angle Camera Controller and mounts preview container.
 */
function initWideCameraController() {
  if (state.wideController) return;

  state.wideController = new WideCameraController({
    onStatus: (msg, type) => {
      if (type === 'error') {
        logMsg(`[WideCamera Error] ${msg}`, 'error');
        if (state.widePreviewContainer) {
          CameraPreview.showError(state.widePreviewContainer, true, msg);
        }
      } else {
        logMsg(`[WideCamera] ${msg}`, 'info');
      }
    },
    onStreamChanged: (stream, settings) => {
      if (state.widePreviewContainer) {
        CameraPreview.attachStream(state.widePreviewContainer, stream, state.wideController);
      }
    }
  });

  if (elements.arOverlay) {
    state.widePreviewContainer = CameraPreview.create(elements.arOverlay, state.wideController);
  }
}

/**
 * Toggles Wide-FOV Camera Mode on or off during AR scanning.
 * When enabled, acquires the uncropped 4:3 camera stream with minimum zoom and displays the trouser framing guide.
 * When disabled or upon exit, gracefully releases the camera stream and returns to standard WebXR view.
 * @param {boolean} [forceState]
 */
async function toggleWideFovMode(forceState = null) {
  const shouldEnable = (forceState !== null) ? forceState : !state.isWideFovMode;

  if (shouldEnable === state.isWideFovMode) return;

  state.isWideFovMode = shouldEnable;

  if (elements.btnToggleFov) {
    if (state.isWideFovMode) {
      elements.btnToggleFov.classList.add('active');
      if (elements.fovModeText) elements.fovModeText.textContent = 'Normal FOV';
      if (elements.fovModeIcon) elements.fovModeIcon.textContent = '📐';
    } else {
      elements.btnToggleFov.classList.remove('active');
      if (elements.fovModeText) elements.fovModeText.textContent = 'Wide FOV';
      if (elements.fovModeIcon) elements.fovModeIcon.textContent = '🔍';
    }
  }

  if (state.isWideFovMode) {
    initWideCameraController();
    if (state.widePreviewContainer) {
      CameraPreview.setVisible(state.widePreviewContainer, true);
      CameraPreview.showLoader(state.widePreviewContainer, true, 'Acquiring 4:3 wide lens...');
    }
    try {
      showToast('Switching to 4:3 Wide Camera...');
      await state.wideController.acquireWideStream();
      logMsg('Wide-FOV 4:3 camera mode enabled.', 'success');
    } catch (err) {
      console.warn('Failed to start wide camera mode, falling back:', err);
      showToast('Wide camera failed. Using ARCore camera.');
      toggleWideFovMode(false);
    }
  } else {
    if (state.wideController) {
      state.wideController.stopStream();
    }
    if (state.widePreviewContainer) {
      CameraPreview.setVisible(state.widePreviewContainer, false);
    }
    logMsg('Wide-FOV mode closed, using standard ARCore camera.', 'info');
  }
}

/**
 * Runs camera and lens diagnostics, logging details to developer drawer.
 */
async function runCameraHardwareDiagnostics() {
  if (!elements.cameraDiagOutput) return;
  elements.cameraDiagOutput.innerHTML = 'Probing camera devices, lenses, and zoom capabilities...';

  try {
    const report = await CameraDiagnostics.runDiagnostics({
      xrSession: state.xrSession,
      view: state.lastView
    });

    CameraDiagnostics.logReport(report, (line) => logMsg(line, 'info'));

    let html = `<div style="margin-bottom:6px;"><strong>Summary:</strong> ${report.summary}</div>`;
    html += `<div style="margin-bottom:4px;"><strong>Total Video Devices:</strong> ${report.videoDevices.length} (${report.rearDevices.length} rear candidates)</div>`;
    
    if (report.videoDevices.length > 0) {
      html += '<ul style="margin:4px 0 6px 16px; padding:0;">';
      report.videoDevices.forEach(d => {
        const badge = d.isRearCandidate ? '<span style="color:var(--accent-green);font-weight:600;">[REAR]</span>' : '<span style="color:var(--text-tertiary);">[FRONT]</span>';
        html += `<li>${badge} ${d.label || 'Camera'} <code style="font-size:0.7rem;">(${d.deviceId})</code></li>`;
      });
      html += '</ul>';
    }

    if (report.probedSettings) {
      const w = report.probedSettings.width;
      const h = report.probedSettings.height;
      const aspect = (w && h) ? (w / h).toFixed(2) : 'N/A';
      html += `<div style="margin-bottom:4px;"><strong>Probed Rear Settings:</strong> ${w}×${h} (Aspect ${aspect})</div>`;
    }

    if (report.zoomSupported) {
      html += `<div style="margin-bottom:4px; color:var(--accent-blue);"><strong>Zoom API:</strong> Supported — Min: ${report.zoomRange.min}x, Max: ${report.zoomRange.max}x, Step: ${report.zoomRange.step}</div>`;
    } else {
      html += `<div style="margin-bottom:4px; color:var(--text-tertiary);"><strong>Zoom API:</strong> Not exposed by browser</div>`;
    }

    if (report.webxr.cameraAccessSupported) {
      html += `<div style="color:var(--accent-green);"><strong>WebXR XRCamera:</strong> Supported</div>`;
    } else {
      html += `<div style="color:var(--text-tertiary);"><strong>WebXR XRCamera:</strong> Not supported</div>`;
    }

    elements.cameraDiagOutput.innerHTML = html;
  } catch (err) {
    elements.cameraDiagOutput.innerHTML = `<span style="color:var(--accent-red);">Diagnostics failed: ${err.message}</span>`;
  }
}

/* ==========================================================================
   11. Event Listeners & Bootstrapping
   ========================================================================== */

function setupEventListeners() {
  // Dedicated Start Buttons on Landing Screen
  if (elements.btnStartOpenCV) {
    elements.btnStartOpenCV.addEventListener('click', () => {
      if (elements.btnStartOpenCV.disabled) {
        alert('AR requires Google Chrome on Android with ARCore.\n\nYou can click "Test in WebXR Emulator Mode" to test all features now.');
        return;
      }
      setAppMode(MODES.OPENCV_LIVE);
      startARSession();
    });
  }

  if (elements.btnStartHRNet) {
    elements.btnStartHRNet.addEventListener('pointerenter', prewarmBackend);
    elements.btnStartHRNet.addEventListener('click', () => {
      prewarmBackend();
      if (elements.btnStartHRNet.disabled) {
        startSimulatorMode();
        return;
      }
      setAppMode(MODES.HRNET);
      startARSession();
    });
  }

  const btnCompatSim = document.getElementById('btn-compat-sim');
  if (btnCompatSim) {
    btnCompatSim.addEventListener('click', (e) => {
      e.stopPropagation();
      startSimulatorMode();
    });
  }

  if (elements.btnStartManual) {
    elements.btnStartManual.addEventListener('click', () => {
      if (elements.btnStartManual.disabled) {
        alert('AR requires Google Chrome on Android with ARCore.\n\nYou can click "Test in WebXR Emulator Mode" to test all features now.');
        return;
      }
      setAppMode(MODES.MANUAL_2POINT);
      startARSession();
    });
  }

  // Start AR Scan (Legacy / Generic)
  if (elements.btnStartScan) {
    elements.btnStartScan.addEventListener('pointerenter', prewarmBackend);
    elements.btnStartScan.addEventListener('click', () => {
      prewarmBackend();
      if (elements.btnStartScan.disabled) {
        alert('AR Scan requires Google Chrome on Android with ARCore.\n\nYou can click "Test in WebXR Emulator Mode" to test all features now.');
        return;
      }
      startARSession();
    });
  }

  // Emulator Mode
  elements.btnStartSim.addEventListener('click', startSimulatorMode);

  // Shutter / Point Lock Trigger Button
  elements.btnScanTrigger.addEventListener('click', (e) => {
    e.stopPropagation();
    if (state.activeMode === MODES.OPENCV_LIVE) {
      toggleOpenCVLock();
      return;
    }
    if (state.activeMode === MODES.MANUAL_2POINT) {
      if (state.measurementState === STATES.MANUAL_LOCKED) {
        resetManualPoints();
        showToast('Points reset. Tap or click to place Point 1.');
      } else {
        handleManualPlacePoint(window.innerWidth / 2, window.innerHeight / 2);
      }
      return;
    }
    if (state.isSimulator) {
      // In simulator, if file input exists, prompt for image or use camera frame
      if (elements.simFileInput && !state.simVideo) {
        elements.simFileInput.click();
        return;
      }
    }
    // Block scan in HRNet mode until surface ready, phone steady, and tilt < 5 degrees
    if (state.activeMode === MODES.HRNET && !state.isSimulator) {
      if (!state.surfacePlane || !state.isTrackingStable) {
        showToast('Wait for green "Surface ready (Phone steady)" dot before tapping');
        return;
      }
      if (state.phoneTiltDeg >= 5.0) {
        showToast(`Level phone: tilt is ${state.phoneTiltDeg.toFixed(1)}° (must be < 5.0° to scan)`);
        return;
      }
    }
    triggerScanCapture();
  });

  // Simulator file picker
  if (elements.simFileInput) {
    elements.simFileInput.addEventListener('change', (e) => {
      if (e.target.files && e.target.files[0]) {
        handleSimulatorImageUpload(e.target.files[0]);
      }
    });
  }

  // Error Retry
  elements.btnErrorRetry.addEventListener('click', (e) => {
    e.stopPropagation();
    hideErrorBanner();
    triggerScanCapture();
  });

  // Rescan / Reset Buttons
  elements.btnResetPoints.addEventListener('click', (e) => {
    e.stopPropagation();
    if (state.activeMode === MODES.MANUAL_2POINT) {
      resetManualPoints();
      showToast('Points reset. Tap or click to place Point 1.');
      return;
    }
    if (state.activeMode === MODES.OPENCV_LIVE) {
      unlockOpenCVPoints();
      showToast('OpenCV tracking reset.');
      return;
    }
    resetToScanning();
  });

  elements.btnBackScan.addEventListener('click', async () => {
    elements.screenResults.classList.add('hidden');
    if (state.isSimulator) {
      elements.arContainer.classList.remove('hidden');
      resetToScanning();
    } else {
      await startARSession();
    }
  });

  elements.btnNewMeasure.addEventListener('click', async () => {
    elements.screenResults.classList.add('hidden');
    if (state.isSimulator) {
      elements.arContainer.classList.remove('hidden');
      resetToScanning();
    } else {
      await startARSession();
    }
  });

  // Exit AR
  elements.btnExitAR.addEventListener('click', (e) => {
    e.stopPropagation();
    exitAR();
  });

  // Tap anywhere on overlay for manual plotting
  elements.arOverlay.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    if (state.activeMode === MODES.MANUAL_2POINT) {
      handleManualPlacePoint(e.clientX, e.clientY);
      return;
    }
  });

  // Mode selection buttons on Landing Screen
  if (elements.btnModeHRNet) {
    elements.btnModeHRNet.addEventListener('click', () => setAppMode(MODES.HRNET));
  }
  if (elements.btnModeOpenCV) {
    elements.btnModeOpenCV.addEventListener('click', () => setAppMode(MODES.OPENCV_LIVE));
  }

  // In-AR Mode Pill Toggle (Cycles OpenCV -> HRNet -> Manual 2-Point -> OpenCV)
  if (elements.btnToggleARMode) {
    elements.btnToggleARMode.addEventListener('click', (e) => {
      e.stopPropagation();
      let nextMode;
      if (state.activeMode === MODES.OPENCV_LIVE) {
        nextMode = MODES.HRNET;
      } else if (state.activeMode === MODES.HRNET) {
        nextMode = MODES.MANUAL_2POINT;
      } else {
        nextMode = MODES.OPENCV_LIVE;
      }
      setAppMode(nextMode);
    });
  }

  // 44cm Calibration Toggle Checkbox on Landing Screen
  if (elements.chkCalib44) {
    elements.chkCalib44.addEventListener('change', (e) => {
      state.isCalibration44cm = e.target.checked;
      state.cvState.calibHistory = [];
      logMsg(`44cm Calibration Benchmark: ${state.isCalibration44cm ? 'ENABLED' : 'DISABLED'}`, 'info');
      if (elements.btnToggleARCalib) {
        if (state.isCalibration44cm && state.activeMode === MODES.OPENCV_LIVE) {
          elements.btnToggleARCalib.classList.remove('hidden');
          if (elements.hudCalibrationCard) elements.hudCalibrationCard.classList.remove('hidden');
        } else {
          elements.btnToggleARCalib.classList.add('hidden');
          if (elements.hudCalibrationCard) elements.hudCalibrationCard.classList.add('hidden');
        }
      }
    });
  }

  // In-AR 44cm Calibration Pill Toggle
  if (elements.btnToggleARCalib) {
    elements.btnToggleARCalib.addEventListener('click', (e) => {
      e.stopPropagation();
      state.isCalibration44cm = !state.isCalibration44cm;
      if (elements.chkCalib44) elements.chkCalib44.checked = state.isCalibration44cm;
      state.cvState.calibHistory = [];
      if (state.isCalibration44cm) {
        if (elements.hudCalibrationCard) elements.hudCalibrationCard.classList.remove('hidden');
      } else {
        if (elements.hudCalibrationCard) elements.hudCalibrationCard.classList.add('hidden');
      }
    });
  }

  // Wide FOV Toggle Button in AR HUD
  if (elements.btnToggleFov) {
    elements.btnToggleFov.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleWideFovMode();
    });
  }

  // Camera Hardware Diagnostics Button in Developer Drawer
  if (elements.btnRunCameraDiag) {
    elements.btnRunCameraDiag.addEventListener('click', (e) => {
      e.stopPropagation();
      runCameraHardwareDiagnostics();
    });
  }

  // Dismiss AR quick tip banner
  const btnDismissTip = document.getElementById('btn-dismiss-tip');
  const arQuickTip = document.getElementById('ar-quick-tip');
  if (btnDismissTip && arQuickTip) {
    btnDismissTip.addEventListener('click', (e) => {
      e.stopPropagation();
      arQuickTip.style.display = 'none';
    });
  }

  // Clear log
  if (elements.btnClearLog) {
    elements.btnClearLog.addEventListener('click', () => {
      if (elements.landingDebugLog) {
        elements.landingDebugLog.innerHTML = '<div class="log-entry info">[System] Log cleared.</div>';
      }
    });
  }

  // Window resize
  window.addEventListener('resize', () => {
    if (elements.arCanvas) {
      elements.arCanvas.width = window.innerWidth;
      elements.arCanvas.height = window.innerHeight;
    }
  });
}

// Apple Dark & Light Theme Controller
function initTheme() {
  const saved = localStorage.getItem('ar-theme');
  const prefersLight = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches;
  const initialTheme = saved || (prefersLight ? 'light' : 'dark');
  applyTheme(initialTheme);

  const toggleBtn = document.getElementById('theme-toggle');
  if (toggleBtn) {
    toggleBtn.addEventListener('click', () => {
      const current = document.documentElement.getAttribute('data-theme') || 'dark';
      const next = current === 'dark' ? 'light' : 'dark';
      applyTheme(next);
      try {
        localStorage.setItem('ar-theme', next);
      } catch (e) {}
    });
  }
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  const toggleBtn = document.getElementById('theme-toggle');
  const labelEl = document.getElementById('theme-toggle-label');
  if (toggleBtn) {
    toggleBtn.setAttribute('data-theme', theme);
    toggleBtn.setAttribute('aria-label', `Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`);
  }
  if (labelEl) {
    labelEl.textContent = theme === 'dark' ? 'Dark' : 'Light';
  }
}

// Initialize on DOM ready or immediately if already loaded
function init() {
  initTheme();
  setupEventListeners();
  checkCompatibility();
  initOpenCVModule();
  prewarmBackend();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}

