// Camera barcode scanner.
// Uses Chrome's built-in BarcodeDetector on Android when it supports EAN codes,
// otherwise a ZXing WebAssembly build (vendored, so it also works offline).

import { isValidGtin } from './nutrition.js';

const FORMATS = ['ean_13', 'ean_8', 'upc_a', 'upc_e'];
const SIZE = { width: { ideal: 1280 }, height: { ideal: 720 } };
let detectorPromise;

async function loadPonyfill() {
  if (!window.BarcodeDetectionAPI) {
    await new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = new URL('../vendor/barcode-detector-ponyfill.js', import.meta.url).href;
      s.onload = resolve;
      s.onerror = () => reject(new Error('Could not load the barcode reader.'));
      document.head.appendChild(s);
    });
  }
  const api = window.BarcodeDetectionAPI;
  api.prepareZXingModule({
    overrides: {
      locateFile: (path, prefix) =>
        path.endsWith('.wasm') ? new URL('../vendor/zxing_reader.wasm', import.meta.url).href : prefix + path,
    },
    fireImmediately: true,
  });
  return new api.BarcodeDetector({ formats: FORMATS });
}

async function createDetector() {
  if ('BarcodeDetector' in window) {
    try {
      const supported = await window.BarcodeDetector.getSupportedFormats();
      if (supported.includes('ean_13')) {
        return new window.BarcodeDetector({ formats: FORMATS.filter((f) => supported.includes(f)) });
      }
    } catch { /* fall through to WASM */ }
  }
  return loadPonyfill();
}

export function getDetector() {
  if (!detectorPromise) detectorPromise = createDetector();
  return detectorPromise;
}

/** UPC-A codes are EAN-13 codes with a leading 0 – OFF stores the 13-digit form. */
function normaliseCode(raw) {
  const code = String(raw).replace(/\D/g, '');
  return code.length === 12 ? `0${code}` : code;
}

export class Scanner {
  constructor(video, { onDetected, onError }) {
    this.video = video;
    this.onDetected = onDetected;
    this.onError = onError;
    this.stream = null;
    this.running = false;
    this.lastCode = null;
    this.hits = 0;
  }

  async start() {
    const detector = await getDetector();
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, ...SIZE },
    });
    await this.attach();
    // Phones with several back cameras: Chrome may open one without a flash.
    // If so, look for a back camera that has one.
    if (!this.torchSupported) await this.findTorchCamera().catch(() => {});
    this.running = true;
    this.lastCode = null;
    this.hits = 0;
    this.loop(detector);
  }

  async attach() {
    this.video.srcObject = this.stream;
    await this.video.play();
    // Some Android phones only report the flash once the camera is delivering frames.
    if (!this.torchSupported) await new Promise((r) => setTimeout(r, 300));
  }

  get track() { return this.stream?.getVideoTracks()[0]; }

  /** Opens the other back cameras one by one and keeps the first with a flash. */
  async findTorchCamera() {
    const current = this.track?.getSettings?.().deviceId;
    const cams = (await navigator.mediaDevices.enumerateDevices())
      .filter((d) => d.kind === 'videoinput' && d.deviceId && d.deviceId !== current)
      .filter((d) => !/front|user|face/i.test(d.label));
    for (const cam of cams) {
      this.stream.getTracks().forEach((t) => t.stop());
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { deviceId: { exact: cam.deviceId }, ...SIZE } });
      } catch { continue; }
      const caps = stream.getVideoTracks()[0]?.getCapabilities?.() || {};
      if (caps.torch || caps.fillLightMode?.includes?.('flash')) {
        this.stream = stream;
        await this.attach();
        return true;
      }
      stream.getTracks().forEach((t) => t.stop());
    }
    // None had a flash: go back to the camera Chrome picked.
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: current ? { deviceId: { exact: current }, ...SIZE } : { facingMode: { ideal: 'environment' }, ...SIZE },
    });
    await this.attach();
    return false;
  }

  async loop(detector) {
    while (this.running) {
      try {
        if (this.video.readyState >= 2) {
          const results = await detector.detect(this.video);
          const code = results.map((r) => normaliseCode(r.rawValue)).find(isValidGtin);
          if (code) {
            // Require two identical reads in a row to rule out misreads.
            this.hits = code === this.lastCode ? this.hits + 1 : 1;
            this.lastCode = code;
            if (this.hits >= 2) {
              if (navigator.vibrate) navigator.vibrate(80);
              this.stop();
              this.onDetected(code);
              return;
            }
          }
        }
      } catch (err) {
        this.stop();
        this.onError(err);
        return;
      }
      await new Promise((r) => setTimeout(r, 120));
    }
  }

  get torchSupported() {
    const caps = this.track?.getCapabilities?.() || {};
    return !!caps.torch;
  }

  /** True if the camera reports the flash in the wanted state (or doesn't say). */
  torchIs(on) {
    const t = this.track?.getSettings?.().torch;
    return t === undefined ? null : t === on;
  }

  /**
   * Turns the flash on or off. Android Chrome differs between phones, so this tries
   * the standard way, then the plain constraint, then wakes the camera's photo
   * settings (some phones ignore the flash until ImageCapture has been asked).
   * Returns true when it worked.
   */
  async setTorch(on) {
    const track = this.track;
    if (!track) return false;
    const attempts = [
      () => track.applyConstraints({ advanced: [{ torch: on }] }),
      () => track.applyConstraints({ torch: on }),
      async () => {
        if (!('ImageCapture' in window)) throw new Error('no ImageCapture');
        const ic = new window.ImageCapture(track);
        await ic.getPhotoCapabilities().catch(() => {});
        await ic.getPhotoSettings?.().catch(() => {});
        await track.applyConstraints({ advanced: [{ torch: on }] });
      },
    ];
    let lastErr;
    for (const attempt of attempts) {
      try {
        await attempt();
        await new Promise((r) => setTimeout(r, 150));
        const ok = this.torchIs(on);
        if (ok !== false) return true;
      } catch (err) { lastErr = err; }
    }
    if (lastErr && !on) throw lastErr;
    return false;
  }

  stop() {
    this.running = false;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.video.srcObject = null;
  }
}
