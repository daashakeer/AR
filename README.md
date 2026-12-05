# Slyte AI Fit Assistant

A client-side web application for finding your custom trouser fit using a **waist-entry + flat-laid pant image** workflow powered by **SAM3 + HRNet AI** (`dashgaming/slyte`).

Built with **pure HTML5, CSS3, and modern ES6 JavaScript** — zero build-time framework dependencies.

---

## 1. How It Works

1. **Step 1 — Enter Your Name**:
   - Personalizes your sizing result card and saved fit profile.

2. **Step 2 — Upload or Capture a Flat-Laid Pant Image**:
   - On desktop, select a flat-laid pant photo from your files.
   - On mobile, choose **Take Photo** (launches the guided level-tilt camera with pant outline overlay and auto-capture) or **Choose from Gallery**.
   - Images are compressed in the background (`800px` max dimension, JPEG) before upload.

3. **Step 3 — Enter Waist Size**:
   - Enter your waist size (`24`–`60` inches).

4. **Analyze & View Results**:
   - Sends `[name, waist, imageFile, token]` to the `dashgaming/slyte` `/analyze_json` endpoint.
   - Displays the AI detection overlay, **Recommended Size**, **Waist**, **Outseam**, **Inseam**, **Ankle**, and **Pant Type**.
   - Emits `dashFitResult` via `window.postMessage` and saves the result to `localStorage` (`slyteFitResult`).

---

## 2. Local Testing & Deployment

### Quick Local Test
```bash
npx serve .
```
Or with Python:
```bash
python -m http.server 8080
```
Open `http://localhost:8080` in your browser.

### Build & Deploy (Cloudflare Pages / Static Hosting)
```bash
npm run build
```
This copies `index.html`, `style.css`, `app.js`, `README.md`, and `images/` into `dist/`.
