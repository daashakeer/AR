/**
 * Slyte AI Fit Assistant (Waist-Entry Based System)
 * Replaces the WebXR AR measurement flow with Name + Flat-Laid Pant Image + Waist Size entry
 * powered by dashgaming/slyte (SAM3 + HRNet AI).
 */

const HF_SPACE_ID = "dashgaming/slyte";
const SAVED_FITS_KEY = "slyteFitResult";

// ── FAST PRE-WARMING (Gradio & Background Compression) ───────────────────────
let prewarmedClientPromise = null;
function getHfApp() {
  if (!prewarmedClientPromise) {
    prewarmedClientPromise = (async () => {
      const { client } = await import("https://cdn.jsdelivr.net/npm/@gradio/client/dist/index.min.js");
      return await client(HF_SPACE_ID);
    })().catch((err) => {
      console.warn("[ai-fit] Pre-warming HF client failed:", err);
      prewarmedClientPromise = null;
      throw err;
    });
  }
  return prewarmedClientPromise;
}

if (typeof requestIdleCallback === "function") {
  requestIdleCallback(() => getHfApp().catch(() => {}));
} else {
  setTimeout(() => getHfApp().catch(() => {}), 800);
}

let precompressedFilePromise = null;
function triggerBackgroundCompression(file) {
  if (!file) return;
  precompressedFilePromise = compressImageFile(file, 800, 0.75).catch((err) => {
    console.warn("[ai-fit] Background compression fallback:", err);
    return file;
  });
}

// ── STATE ────────────────────────────────────────────────────────────────────
let uploadedFile = null;
let capturedBlob = null;

// ── MOBILE DETECTION ─────────────────────────────────────────────────────────
const isMobile =
  /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent) ||
  (navigator.maxTouchPoints > 1 && window.screen.width < 1024);

// ── UPLOAD ZONE ──────────────────────────────────────────────────────────────
const uploadZone = document.getElementById("upload-zone");
const uploadPreview = document.getElementById("upload-preview");
const uploadSuccessBadge = document.getElementById("upload-success-badge");
const fileInput = document.getElementById("file-input");
const fileInputCamera = document.getElementById("file-input-camera");

function handleUploadZoneTrigger() {
  if (isMobile) {
    openPicker();
  } else {
    fileInput.click();
  }
}

uploadZone.addEventListener("click", handleUploadZoneTrigger);
uploadZone.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    handleUploadZoneTrigger();
  }
});

function showPreviewFromUrl(url) {
  uploadPreview.src = url;
  uploadPreview.style.display = "block";
  uploadZone.querySelector(".upload-arrow").style.display = "none";
  uploadZone.querySelector(".upload-label").style.display = "none";
  uploadZone.querySelector(".upload-hint").style.display = "none";
  uploadSuccessBadge.style.display = "inline-block";
}

function showUploadPreview(file) {
  showPreviewFromUrl(URL.createObjectURL(file));
}

function showBlobPreview(blob) {
  showPreviewFromUrl(URL.createObjectURL(blob));
  try {
    triggerBackgroundCompression(new File([blob], "captured.jpg", { type: "image/jpeg" }));
  } catch (e) {}
}

fileInput.addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (!file) return;
  uploadedFile = file;
  capturedBlob = null;
  triggerBackgroundCompression(file);
  showUploadPreview(file);
  fileInput.value = "";
});

fileInputCamera.addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (!file) return;
  uploadedFile = file;
  capturedBlob = null;
  triggerBackgroundCompression(file);
  showUploadPreview(file);
  fileInputCamera.value = "";
  closePicker();
});

// ── PICKER SHEET ─────────────────────────────────────────────────────────────
const pickerSheet = document.getElementById("picker-sheet");
const pickerOverlay = document.getElementById("picker-overlay");

function openPicker() {
  pickerSheet.classList.add("open");
  pickerOverlay.classList.add("open");
}

function closePicker() {
  pickerSheet.classList.remove("open");
  pickerOverlay.classList.remove("open");
}

pickerOverlay.addEventListener("click", closePicker);

document.getElementById("pick-files").addEventListener("click", () => {
  closePicker();
  fileInput.click();
});

document.getElementById("pick-camera").addEventListener("click", () => {
  closePicker();
  openTiltCamera();
});

// ── TILT CAMERA ──────────────────────────────────────────────────────────────
const tiltScreen = document.getElementById("tilt-screen");

class TSCameraManager {
  constructor() {
    this.videoEl = document.getElementById("camera-feed");
    this.stream = null;
    this.isActive = false;
    this.onErrorCallback = null;
    this.onSuccessCallback = null;
  }

  async init() {
    if (!navigator.mediaDevices?.getUserMedia) {
      this._error(new Error("Camera not supported."));
      return false;
    }
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: false
      });
      this._attach();
      return true;
    } catch (e) {
      try {
        this.stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        this._attach();
        return true;
      } catch (e2) {
        this._error(e2);
        return false;
      }
    }
  }

  _attach() {
    if (!this.videoEl || !this.stream) return;
    this.videoEl.srcObject = this.stream;
    this.videoEl.setAttribute("playsinline", "true");
    this.videoEl.muted = true;
    this.videoEl
      .play()
      .then(() => {
        this.isActive = true;
        this.onSuccessCallback?.();
      })
      .catch((e) => this._error(e));
  }

  stop() {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.isActive = false;
  }

  takeSnapshot() {
    if (!this.videoEl || !this.isActive) return null;
    const c = document.createElement("canvas");
    c.width = this.videoEl.videoWidth || 1280;
    c.height = this.videoEl.videoHeight || 720;
    c.getContext("2d").drawImage(this.videoEl, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", 0.95);
  }

  _error(e) {
    console.error("Camera:", e);
    this.isActive = false;
    this.onErrorCallback?.(e);
  }
}

class TSSensorManager {
  constructor() {
    this.rawBeta = 0;
    this.rawGamma = 0;
    this.pitchOffset = 0;
    this.rollOffset = 0;
    this.filteredPitch = 0;
    this.filteredRoll = 0;
    this.smoothingAlpha = 0.2;
    this.isSupported = false;
    this.onUpdateCallback = null;
    this.onPermissionRequiredCallback = null;
    this.onSensorUnavailableCallback = null;
    this._handler = this._handle.bind(this);
  }

  async init() {
    if (!window.DeviceOrientationEvent) {
      this.isSupported = false;
      this.onSensorUnavailableCallback?.();
      return false;
    }
    this.isSupported = true;
    if (typeof DeviceOrientationEvent.requestPermission === "function") {
      this.onPermissionRequiredCallback?.();
      return false;
    }
    this._start();
    return true;
  }

  async requestIOSPermission() {
    if (typeof DeviceOrientationEvent.requestPermission !== "function") return true;
    try {
      const r = await DeviceOrientationEvent.requestPermission();
      if (r === "granted") {
        this._start();
        return true;
      }
      this.onSensorUnavailableCallback?.();
      return false;
    } catch {
      this.onSensorUnavailableCallback?.();
      return false;
    }
  }

  _start() {
    window.addEventListener("deviceorientation", this._handler, true);
  }

  stop() {
    window.removeEventListener("deviceorientation", this._handler, true);
  }

  calibrate() {
    this.pitchOffset = this.rawBeta;
    this.rollOffset = this.rawGamma;
    this.filteredPitch = 0;
    this.filteredRoll = 0;
  }

  resetCalibration() {
    this.pitchOffset = 0;
    this.rollOffset = 0;
  }

  _handle(e) {
    if (e.beta === null || e.gamma === null) return;
    this.rawBeta = e.beta;
    this.rawGamma = e.gamma;
    const p = e.beta - this.pitchOffset;
    const r = e.gamma - this.rollOffset;
    this.filteredPitch += (p - this.filteredPitch) * this.smoothingAlpha;
    this.filteredRoll += (r - this.filteredRoll) * this.smoothingAlpha;
    this.onUpdateCallback?.(this._payload());
  }

  _color(p, r) {
    const e = Math.max(Math.abs(p), Math.abs(r));
    return e <= 5 ? "green" : e <= 8 ? "yellow" : "red";
  }

  _status(c) {
    return c === "green" ? "🟢 Ready" : c === "yellow" ? "🟡 Adjust" : "🔴 Tilt Phone";
  }

  _guidance(p, r) {
    if (Math.abs(p) <= 5 && Math.abs(r) <= 5) return "✓ Ready";
    if (Math.abs(p) >= Math.abs(r)) {
      return p > 5 ? "Tilt phone slightly forward" : "Tilt phone slightly backward";
    }
    return r > 5 ? "Rotate slightly left" : "Rotate slightly right";
  }

  _payload() {
    const p = this.filteredPitch;
    const r = this.filteredRoll;
    const c = this._color(p, r);
    return {
      filteredPitch: p,
      filteredRoll: r,
      colorState: c,
      statusText: this._status(c),
      guidanceText: this._guidance(p, r),
      isReady: c === "green"
    };
  }
}

class TSTiltIndicator {
  constructor() {
    this.pill = document.getElementById("status-pill");
    this.dot = document.getElementById("status-dot");
    this.label = document.getElementById("status-label");
    this.pantPath = document.getElementById("ts-pant-path");
    this.hLine = document.getElementById("ts-horizon-line");
    this.capBtn = document.getElementById("ts-capture-btn");
  }

  update({ filteredRoll, colorState, statusText, isReady }) {
    if (this.pill) this.pill.className = `status-pill state-${colorState}`;
    if (this.label) this.label.textContent = statusText;
    if (this.hLine) {
      const a = Math.max(-45, Math.min(45, filteredRoll)) * (30 / 45);
      this.hLine.style.transform = `rotate(${a}deg)`;
      this.hLine.classList.toggle("is-level", isReady);
    }
    if (this.pantPath) this.pantPath.classList.toggle("is-ready", isReady);
    if (this.capBtn) this.capBtn.classList.toggle("is-ready", isReady);
  }
}

class TSUIManager {
  constructor() {
    this.pill = document.getElementById("ts-instruction-pill");
    this.icon = document.getElementById("ts-instruction-icon");
    this.text = document.getElementById("ts-instruction-text");
    this.permBanner = document.getElementById("ts-permission-banner");
    this.sensorBanner = document.getElementById("ts-sensor-unavailable-banner");
    this.settingsMenu = document.getElementById("ts-settings-menu");
  }

  updateTelemetry({ guidanceText, isReady }, custom = null) {
    const g = custom || guidanceText;
    if (this.pill) {
      if (isReady && !custom) {
        this.pill.classList.add("is-ready");
        return;
      }
      this.pill.classList.remove("is-ready");
    }
    if (!this.text || !this.icon) return;
    if (custom === "Hold Still") {
      this.icon.textContent = "🔒";
      this.text.textContent = "Hold still";
      return;
    }
    if (g.includes("forward")) {
      this.icon.textContent = "↑";
      this.text.textContent = "Tilt phone forward";
    } else if (g.includes("backward")) {
      this.icon.textContent = "↓";
      this.text.textContent = "Tilt phone backward";
    } else if (g.includes("left")) {
      this.icon.textContent = "←";
      this.text.textContent = "Rotate slightly left";
    } else if (g.includes("right")) {
      this.icon.textContent = "→";
      this.text.textContent = "Rotate slightly right";
    } else if (g === "✓ Ready") {
      this.icon.textContent = "✓";
      this.text.textContent = "Perfect — ready to shoot";
    } else {
      this.icon.textContent = "↑";
      this.text.textContent = g;
    }
  }

  setPermissionBannerVisible(v) {
    this.permBanner?.classList.toggle("ts-hidden", !v);
  }

  showSensorUnavailableBanner() {
    this.sensorBanner?.classList.remove("ts-hidden");
  }

  openSettings() {
    this.settingsMenu?.classList.remove("ts-hidden");
  }

  closeSettings() {
    this.settingsMenu?.classList.add("ts-hidden");
  }
}

class TSCaptureManager {
  constructor(cam) {
    this.cam = cam;
    this.capBtn = document.getElementById("ts-capture-btn");
    this.ringFill = document.getElementById("ts-progress-ring-fill");
    this.holdLabel = document.getElementById("ts-hold-label");
    this.cdOverlay = document.getElementById("ts-countdown-overlay");
    this.cdNumber = document.getElementById("ts-countdown-number");
    this.flash = document.getElementById("ts-success-flash");
    this.toast = document.getElementById("ts-success-toast");
    this.errToast = document.getElementById("ts-tilt-error-toast");
    this.modal = document.getElementById("ts-capture-modal");
    this.capturedImg = document.getElementById("ts-captured-image-view");
    this.retakeBtn = document.getElementById("ts-retake-btn");
    this.continueBtn = document.getElementById("ts-continue-btn");
    this.isAuto = true;
    this.isCaptured = false;
    this.isReady = false;
    this.levelHoldStart = null;
    this.holdDuration = 1200;
    this.ringCirc = 239;
    this.isCountingDown = false;
    this.cdTimer = null;
    this._initEvents();
  }

  _initEvents() {
    this.capBtn?.addEventListener("click", () =>
      this.isReady ? this._triggerCapture() : this._showTiltError()
    );
    this.retakeBtn?.addEventListener("click", () => this._closeModal());
    this.continueBtn?.addEventListener("click", () => {
      const img = this.capturedImg;
      if (!img?.src) return;
      fetch(img.src)
        .then((r) => r.blob())
        .then((blob) => {
          capturedBlob = blob;
          uploadedFile = null;
          this._closeModal();
          closeTiltCamera();
          showBlobPreview(blob);
        });
    });
  }

  evaluateTelemetry({ isReady }) {
    if (this.isCaptured) return false;
    this.isReady = isReady;
    if (!this.isAuto) {
      this._resetRing();
      return false;
    }
    if (isReady) {
      const now = performance.now();
      if (!this.levelHoldStart) this.levelHoldStart = now;
      const p = Math.min(1, (now - this.levelHoldStart) / this.holdDuration);
      this._setRing(p);
      if (p >= 1 && !this.isCountingDown) this._startCountdown();
    } else {
      this._resetRing();
      if (this.isCountingDown) this._cancelCountdown();
    }
    return this.isCountingDown;
  }

  get isAutoCaptureEnabled() {
    return this.isAuto;
  }

  set isAutoCaptureEnabled(v) {
    this.isAuto = v;
    this._resetRing();
  }

  resetAutoCaptureProgress() {
    this._resetRing();
    if (this.isCountingDown) this._cancelCountdown();
  }

  _setRing(r) {
    if (this.ringFill) this.ringFill.style.strokeDashoffset = this.ringCirc * (1 - r);
  }

  _resetRing() {
    this.levelHoldStart = null;
    this._setRing(0);
    this.holdLabel?.classList.add("ts-hidden");
  }

  _startCountdown() {
    this.isCountingDown = true;
    let v = 3;
    this.holdLabel?.classList.remove("ts-hidden");
    this.cdOverlay?.classList.remove("ts-hidden");
    if (this.cdNumber) this.cdNumber.textContent = "3";
    this.cdTimer = setInterval(() => {
      v--;
      if (v > 0) {
        if (this.cdNumber) {
          this.cdNumber.style.animation = "none";
          void this.cdNumber.offsetWidth;
          this.cdNumber.style.animation = "";
          this.cdNumber.textContent = v;
        }
      } else {
        clearInterval(this.cdTimer);
        this.cdTimer = null;
        this._cancelCountdown();
        this._triggerCapture();
      }
    }, 1000);
  }

  _cancelCountdown() {
    if (this.cdTimer) {
      clearInterval(this.cdTimer);
      this.cdTimer = null;
    }
    this.isCountingDown = false;
    this.cdOverlay?.classList.add("ts-hidden");
    this.holdLabel?.classList.add("ts-hidden");
  }

  _showTiltError() {
    if (!this.errToast) return;
    this.capBtn?.classList.remove("shake");
    void this.capBtn?.offsetWidth;
    this.capBtn?.classList.add("shake");
    this.capBtn?.addEventListener("animationend", () => this.capBtn?.classList.remove("shake"), {
      once: true
    });
    this.errToast.classList.remove("ts-hidden");
    this.errToast.classList.add("show");
    clearTimeout(this._errTimer);
    this._errTimer = setTimeout(() => {
      this.errToast.classList.remove("show");
      setTimeout(() => this.errToast.classList.add("ts-hidden"), 250);
    }, 1800);
  }

  _triggerCapture() {
    if (!this.cam || this.isCaptured) return;
    const url = this.cam.takeSnapshot();
    if (!url) return;
    this.isCaptured = true;
    if (this.flash) {
      this.flash.classList.remove("ts-hidden");
      this.flash.classList.add("flash-anim");
      this.flash.addEventListener(
        "animationend",
        () => {
          this.flash.classList.add("ts-hidden");
          this.flash.classList.remove("flash-anim");
        },
        { once: true }
      );
    }
    if (this.toast) {
      this.toast.classList.remove("ts-hidden");
      this.toast.classList.add("show");
      setTimeout(() => {
        this.toast.classList.remove("show");
        setTimeout(() => {
          this.toast.classList.add("ts-hidden");
          this._showModal(url);
        }, 300);
      }, 1400);
    } else {
      this._showModal(url);
    }
  }

  _showModal(url) {
    if (this.capturedImg) this.capturedImg.src = url;
    this.modal?.classList.remove("ts-hidden");
  }

  _closeModal() {
    this.modal?.classList.add("ts-hidden");
    if (this.capturedImg) this.capturedImg.src = "";
    this.isCaptured = false;
    this._resetRing();
  }
}

const tsCamera = new TSCameraManager();
const tsSensors = new TSSensorManager();
const tsTilt = new TSTiltIndicator();
const tsUI = new TSUIManager();
const tsCapture = new TSCaptureManager(tsCamera);

async function openTiltCamera() {
  tiltScreen.classList.add("open");
  document.body.style.overflow = "hidden";

  tsCamera.onErrorCallback = (err) => {
    const fb = document.getElementById("camera-fallback");
    const msg = document.getElementById("fallback-message");
    if (msg) msg.textContent = err.message || "Camera permission denied.";
    fb?.classList.remove("ts-hidden");
  };
  tsCamera.onSuccessCallback = () => {
    document.getElementById("camera-fallback")?.classList.add("ts-hidden");
  };
  await tsCamera.init();

  tsSensors.onUpdateCallback = (tel) => {
    tsTilt.update(tel);
    const holdingStill = tsCapture.evaluateTelemetry(tel);
    tsUI.updateTelemetry(tel, holdingStill ? "Hold Still" : null);
  };
  tsSensors.onPermissionRequiredCallback = () => tsUI.setPermissionBannerVisible(true);
  tsSensors.onSensorUnavailableCallback = () => {
    tsUI.setPermissionBannerVisible(false);
    tsUI.showSensorUnavailableBanner();
    // Allow manual capture when motion sensors are unavailable
    tsCapture.isReady = true;
  };
  await tsSensors.init();
}

function closeTiltCamera() {
  tiltScreen.classList.remove("open");
  document.body.style.overflow = "";
  tsSensors.stop();
  tsCamera.stop();
  tsCapture.resetAutoCaptureProgress();
}

document.getElementById("tilt-back")?.addEventListener("click", closeTiltCamera);
document.getElementById("retry-camera-btn")?.addEventListener("click", () => tsCamera.init());
document.getElementById("ts-request-permission-btn")?.addEventListener("click", async () => {
  const ok = await tsSensors.requestIOSPermission();
  if (ok) tsUI.setPermissionBannerVisible(false);
});
document.getElementById("ts-settings-btn")?.addEventListener("click", () => tsUI.openSettings());
document.getElementById("ts-menu-close-btn")?.addEventListener("click", () => tsUI.closeSettings());
document.getElementById("ts-settings-menu")?.addEventListener("click", (e) => {
  if (e.target === e.currentTarget) tsUI.closeSettings();
});

const modeAuto = document.getElementById("ts-mode-auto-btn");
const modeManual = document.getElementById("ts-mode-manual-btn");
modeAuto?.addEventListener("click", () => {
  tsCapture.isAutoCaptureEnabled = true;
  tsCapture.resetAutoCaptureProgress();
  modeAuto.classList.add("active");
  modeAuto.setAttribute("aria-pressed", "true");
  modeManual.classList.remove("active");
  modeManual.setAttribute("aria-pressed", "false");
});
modeManual?.addEventListener("click", () => {
  tsCapture.isAutoCaptureEnabled = false;
  tsCapture.resetAutoCaptureProgress();
  modeManual.classList.add("active");
  modeManual.setAttribute("aria-pressed", "true");
  modeAuto.classList.remove("active");
  modeAuto.setAttribute("aria-pressed", "false");
});

document.getElementById("ts-calibrate-btn")?.addEventListener("click", () => {
  tsSensors.calibrate();
  tsUI.closeSettings();
});
document.getElementById("ts-reset-calibration-btn")?.addEventListener("click", () => {
  tsSensors.resetCalibration();
  tsUI.closeSettings();
});

// ── ANALYZE ──────────────────────────────────────────────────────────────────
const analyzeBtn = document.getElementById("analyze-btn");
const spinner = document.getElementById("spinner");
const spinnerLabel = document.getElementById("spinner-label");
const resultSection = document.getElementById("result-section");
const errorToast = document.getElementById("error-toast");

analyzeBtn.addEventListener("click", async () => {
  const name = document.getElementById("name-input").value.trim();
  const waist = parseFloat(document.getElementById("waist-input").value);

  if (!name) {
    showError("Please enter your name.");
    return;
  }
  if (!uploadedFile && !capturedBlob) {
    showError("Please upload or capture a pant image.");
    return;
  }
  if (!waist || waist < 24 || waist > 60) {
    showError("Please enter a waist size between 24 and 60.");
    return;
  }

  hideError();
  setLoading(true, "Analyzing with SAM3 + HRNet AI…");

  try {
    const hfAppPromise = getHfApp();
    const token = "";

    const rawFile = uploadedFile
      ? uploadedFile
      : new File([capturedBlob], "captured.jpg", { type: "image/jpeg" });
    const imageFile = precompressedFilePromise
      ? await precompressedFilePromise
      : await compressImageFile(rawFile, 800, 0.75);

    setLoading(true, "Connecting to AI model…");
    const hfApp = await hfAppPromise;
    setLoading(true, `Uploading image (${(imageFile.size / 1024).toFixed(0)} KB)…`);

    const response = await hfApp.predict("/analyze_json", [name, waist, imageFile, token]);

    const data = response.data[0];
    if (data.error) {
      throw new Error(data.error);
    }

    // Convert lay-flat ankle width to circumference if returned below 11 in
    if (data.ankle) {
      const a = parseFloat(data.ankle);
      if (!isNaN(a) && a < 11) {
        data.ankle = Math.round(a * 2 * 10) / 10;
      }
    }

    showResults(data, name);
    emitFitData(data, name);
  } catch (err) {
    showError(`Error: ${err.message}`);
  } finally {
    setLoading(false);
  }
});

function setLoading(on, label = "") {
  analyzeBtn.disabled = on;
  spinner.classList.toggle("active", on);
  if (on) {
    resultSection.classList.remove("show");
  }
  if (label) spinnerLabel.textContent = label;
}

function showResults(data, name) {
  document.getElementById("result-greeting").textContent = `Hello ${name},`;
  document.getElementById("result-size").textContent = data.recommended_size;
  document.getElementById("result-waist").textContent = `${data.waist}in`;
  document.getElementById("result-outseam").textContent = `${data.outseam}in`;
  document.getElementById("result-inseam").textContent = `${data.inseam}in`;
  document.getElementById("result-ankle").textContent = `${data.ankle}in`;
  document.getElementById("result-image").src = `data:image/jpeg;base64,${data.result_image_b64}`;

  const pantTypeEl = document.getElementById("result-pant-type");
  if (pantTypeEl) {
    if (data.pant_type && data.pant_type !== "Pant" && data.pant_type !== "Other") {
      pantTypeEl.textContent = `👖 ${data.pant_type}`;
      pantTypeEl.style.display = "block";
    } else {
      pantTypeEl.style.display = "none";
    }
  }

  document.getElementById("gpu-footer").textContent =
    `⏱️ ZeroGPU Time: ${data.gpu_time}s (Cumulative: ${data.cumulative_gpu_time}s)`;

  const syncBadge = document.getElementById("sync-badge");
  if (data.sync_status === "saved") {
    syncBadge.textContent = "✅ Measurements saved successfully!";
    syncBadge.className = "sync-badge";
    syncBadge.style.display = "inline-block";
  } else if (!data.sync_status || data.sync_status === "not_logged_in") {
    syncBadge.style.display = "none";
  } else {
    syncBadge.textContent = `⚠️ ${data.sync_status}`;
    syncBadge.className = "sync-badge error";
    syncBadge.style.display = "inline-block";
  }

  resultSection.classList.add("show");
  resultSection.scrollIntoView({ behavior: "smooth", block: "start" });
}

function emitFitData(data, name) {
  const payload = {
    type: "dashFitResult",
    name,
    waist: data.waist,
    outseam: data.outseam,
    inseam: data.inseam,
    ankle: data.ankle,
    recommendedSize: data.recommended_size,
    saved_at: data.saved_at
  };
  try {
    window.top.postMessage(payload, "*");
  } catch (e) {}
  try {
    window.parent.postMessage(payload, "*");
  } catch (e) {}

  saveFitToLocalStorage(payload);
}

function saveFitToLocalStorage(fitData) {
  const existing = JSON.parse(localStorage.getItem(SAVED_FITS_KEY) || "[]");
  const list = Array.isArray(existing) ? existing : existing ? [existing] : [];
  list.unshift({
    name: fitData.name || "User",
    waist: fitData.waist,
    outseam: fitData.outseam,
    inseam: fitData.inseam,
    ankle: fitData.ankle,
    recommendedSize: fitData.recommendedSize,
    saved_at: fitData.saved_at || new Date().toISOString()
  });
  localStorage.setItem(SAVED_FITS_KEY, JSON.stringify(list));
}

function showError(msg) {
  const clean =
    typeof msg === "string"
      ? msg.replace(/<[^>]*>?/gm, " ").replace(/\s+/g, " ").replace(/^Error:\s*/i, "").trim()
      : msg;
  errorToast.textContent = clean;
  errorToast.classList.add("show");
}

function hideError() {
  errorToast.classList.remove("show");
}

/** Resize + compress an image File to maxDim x maxDim at jpegQuality before upload */
async function compressImageFile(file, maxDim = 800, jpegQuality = 0.75) {
  return new Promise((resolve) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      let { width: w, height: h } = img;
      if (Math.max(w, h) > maxDim) {
        const scale = maxDim / Math.max(w, h);
        w = Math.round(w * scale);
        h = Math.round(h * scale);
      }
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      canvas.getContext("2d").drawImage(img, 0, 0, w, h);
      canvas.toBlob(
        (blob) => {
          resolve(new File([blob], file.name, { type: "image/jpeg" }));
        },
        "image/jpeg",
        jpegQuality
      );
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(file);
    };
    img.src = url;
  });
}

if (!isMobile) {
  document.getElementById("pick-camera").style.display = "none";
}
