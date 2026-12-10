# KYC / Age-Verification Bypass Field Playbook

## Camera Trust Boundary Model

**When to use:** Any browser-based KYC, age-verification, or biometric liveness flow where the capture step relies on `getUserMedia()` and the transport is signed or proprietary (WebRTC, vendor SDK framing). Network tampering may be blocked by request signing; camera-layer injection usually is not.

| Layer | Typical controls | Assessment note |
|---|---|---|
| Transport | Signed WebSocket chunks, proprietary SDK framing, mTLS | Often impractical to tamper with |
| Capture | `getUserMedia()`, virtual camera enumeration | Weakest link on desktop web |
| Vendor SDK | AWS Rekognition Face Liveness, etc. | Consumes frames as if real webcam |
| Attestation | Play Integrity, App Attest, SE-backed provenance | Mobile only, requires real device |

---

## Preconditions

| Technique | Requires |
|---|---|
| Virtual webcam injection | Desktop Linux host, desktop browser, `v4l2loopback` loaded, OBS or FFmpeg installed, webcam device node present |
| Constraint monkeypatching | DevTools/extension/injected script running in page context before capture call |
| Mobile sensor injection | Rooted/jailbroken device, Frida installed, control of client execution environment |
| Challenge replay/generation | Recorded session samples of the active challenge set, GPU for video-to-video inference |
| Low-cost generation | Consumer GPU or hosted inference endpoint |

Confirm vendor liveness SDKs are still affected at the pinned version before testing; vendor-side challenge and attestation hardening changes results between releases.

---

## Virtual Webcam Injection (Linux, v4l2loopback)

**When to use:** Desktop-browser KYC captures video through `getUserMedia()`. Instead of attacking the network, feed forged frames as a normal camera device.

1. Load the loopback module and create a virtual device.
   ```bash
   sudo modprobe v4l2loopback
   sudo modprobe videodev
   # list existing devices and pick a free loopback index
   ls -l /dev/video*
   ```
2. Create the loopback device (choose an unused index, e.g. `card=1`).
   ```bash
   # options: card, video_nr, exclusive_caps, flip
   sudo modprobe v4l2loopback devices=1 video_nr=1 exclusive_caps=1 card=1
   ```
3. Confirm the device enumerates as a camera.
   ```bash
   v4l2-ctl --list-devices
   ffmpeg -f v4l2 -list_formats all -i /dev/video1
   ```
4. Produce or load the challenge-compliant media (challenge video from a source actor plus a victim reference image, via a video-to-video model).
5. Push the media into the loopback device with OBS (Media Source / Virtual Camera, or OBS Virtual Camera module) or FFmpeg.
   ```bash
   ffmpeg -re -i forged.mp4 -f v4l2 -pix_fmt yuv420p /dev/video1
   ```
6. In the browser, enumerate devices and select the virtual camera, then run the KYC flow.
   ```javascript
   navigator.mediaDevices.enumerateDevices()
   // filter for kind === "videoinput", read labels
   ```
7. Verify the flow accepted the session as a live capture and confirm the vendor SDK recorded the same frames.

**Verification:** Session completes as successful; captured frames on the vendor side match the injected file.

---

## Virtual Webcam Acceptance Triage

**When to use:** A desktop web flow already accepted a real webcam. Determine whether vendor/virtual camera devices are treated as ordinary peripherals.

1. List all video inputs and note manufacturer strings and labels (OBS, virtual camera drivers, vendor SDK camera).
2. Repeat the capture with each input selected in turn.
3. Test whether the page surfaces device identity to the SDK (device label, `groupId`, vendor-specific metadata) — a stable synthetic string is a signal.
4. Compare acceptance and risk-scoring outcomes between physical and virtual devices; identical scores indicate no device-provenance check.

| Signal | Physical webcam | Virtual camera |
|---|---|---|
| `deviceId` | Stable per origin | Stable per origin, synthetic |
| `groupId` | Consistent | Often empty or shared |
| Label | Manufacturer string | "OBS Virtual Camera" etc. |
| Frame timing | Minor jitter | Frame-perfect from file |

---

## Constraint Weakening via `getUserMedia` Monkeypatching

**When to use:** The page enforces exact `deviceId`, `frameRate`, `width`, `height`, or `facingMode` constraints that block injection. Strict constraint failures are client-side only.

1. Identify the capture call and the constraint object it receives.
   ```javascript
   const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
   navigator.mediaDevices.getUserMedia = async (c) => {
     console.log('getUserMedia constraints', JSON.stringify(c));
     return orig(c);
   };
   ```
2. Replace strict constraints with permissive ranges.
   ```javascript
   navigator.mediaDevices.getUserMedia = async (c) => {
     const relaxed = {
       ...c,
       video: {
         width: { ideal: 1280 },
         height: { ideal: 720 },
         frameRate: { ideal: 30, min: 1, max: 60 },
       },
     };
     delete relaxed.video.deviceId;
     delete relaxed.video.facingMode;
     delete relaxed.video.exact;
     return orig(relaxed);
   };
   ```
3. Handle the `OverconstrainedError` path explicitly so the fallback device is still opened.
   ```javascript
   navigator.mediaDevices.getUserMedia = async (c) => {
     try { return await orig(c); }
     catch (e) {
       if (e && e.name === 'OverconstrainedError') {
         return orig({ video: true, audio: false });
       }
       throw e;
     }
   };
   ```
4. Also patch `enumerateDevices` if the page picks the device by label match.
5. Re-run the flow and record whether the loosened capture still satisfies the server-side checks.

**Note:** Frame rate, resolution, and aspect-ratio mismatches are often re-validated server side; constraint relaxation alone usually unblocks the *client*, not the verdict.

---

## Low-Cost Generation and Post-Processing

**When to use:** Expensive high-quality generation is unnecessary. Test whether cheap output passes capture and liveness quality gates.

1. Generate at the lowest acceptable resolution (e.g. 512–720p, 24–30 fps).
2. Upscale to the required resolution.
   ```bash
   ffmpeg -i low.mp4 -vf "scale=1280:720:flags=lanczos" -pix_fmt yuv420p upscaled.mp4
   ```
3. Interpolate frames to hit the required frame rate.
   ```bash
   ffmpeg -i upscaled.mp4 -vf "minterpolate=fps=30" -pix_fmt yuv420p interp.mp4
   ```
4. Match the container/codec the browser prefers (VP8/VP9 in WebRTC via MediaRecorder, H.264 in file-based paths) and re-verify capture.
5. Compare acceptance rate and risk score against a high-quality reference to see whether the vendor quality gate is threshold-based or marginal.

| Stage | Tool | Goal |
|---|---|---|
| Generation | video-to-video model | Challenge-compliant motion + victim likeness |
| Upscale | FFmpeg `scale` | Resolution floor |
| Interpolation | FFmpeg `minterpolate` | Frame-rate floor |
| Normalize | FFmpeg `fps`, `yuv420p` | Container/format compatibility |

---

## Challenge Predictability and Replay

**When to use:** The flow issues a fixed or small set of challenges (head turn, blink, light flash, nod, read a phrase). Fixed challenges can be pre-recorded once and replayed.

1. Record full sessions across multiple accounts and times; tabulate the challenge sequence per step.
2. Determine whether the sequence is static, seeded per session, or drawn from a small pool.
   - Static or small pool → pre-record a superset of movements.
   - Seeded and observable → replay the requested prompt with a responsive actor/puppet.
3. For text prompts, note whether the expected phrase is OCR'd from video or matched via a template.
4. Feed the recorded challenge performance into the generation pipeline so output motion matches the request.
5. Measure per-step pass rates for a static-superset replay versus a live actor.

**Objective:** Determine whether the challenge set adds real entropy or only interaction theatre.

---

## Weak Replay Detection

**When to use:** The liveness check compares frames for similarity without motion/geometry reasoning. Perturbing a valid recording may pass.

1. Establish a baseline: replay a known-good successful recording unmodified.
2. Apply single perturbations, one per attempt.
   ```bash
   # crop / reposition
   ffmpeg -i good.mp4 -vf "crop=iw*0.9:ih*0.9" -pix_fmt yuv420p pert_crop.mp4
   # overlay perturbation
   ffmpeg -i good.mp4 -vf "drawbox=x=10:y=10:w=40:h=40:color=black@0.5" -pix_fmt yuv420p pert_overlay.mp4
   # brightness / scene shift
   ffmpeg -i good.mp4 -vf "eq=brightness=0.08" -pix_fmt yuv420p pert_bright.mp4
   ```
3. Add subtle motion: shake, speed ramp, or frame insertion.
   ```bash
   ffmpeg -i good.mp4 -vf "crop=iw*0.98:ih*0.98,rotate=0.4*PI/180:fillcolor=black" -pix_fmt yuv420p pert_rot.mp4
   ```
4. Record which perturbations break detection — that defines the anti-replay sensitivity boundary.
5. Extend toward single-frame or short-clip injection if frame-level checks dominate.

**Note:** If detection is defeated by a 2–5% crop, the check is a perceptual-similarity heuristic, not a liveness proof.

---

## Mobile Camera-API Redirection (Frida)

**When to use:** Native app flows. Requires root/jailbreak and control of the client execution environment — assess together with device-integrity and attestation signals.

1. Confirm the target app and OS versions; check whether the capture stack uses the vendor SDK or a proprietary camera path.
2. Enumerate the app's camera native methods and frames.
   ```bash
   frida-ps -Uai
   frida-trace -U -p <pid> -n "*camera*" -i "open*"
   ```
3. Hook the buffer-returning calls and substitute frames decoded from an MP4.
   ```javascript
   Java.perform(function () {
     const C = Java.use('com.android.hardware.camera2.CameraCaptureSession');
     // also target the proprietary capture class if present
   });
   ```
4. Feed the hooked buffers from a local MP4 or an emulator-backed virtual camera.
5. Compare the app's own integrity checks (root detection, Play Integrity / App Attest verdicts, emulator detection) with the outcome — an instrumented device usually fails app-side attestation even when the video passes.

| Signal | Typical outcome on instrumented device |
|---|---|
| Root/jailbreak detection | Fail |
| Play Integrity / App Attest | Fail (device not Play Protect certified) |
| Emulator detection | Fail |
| Camera redirect | May succeed, but verdict downgraded server-side |

---

## Mobile vs. Desktop Trust Comparison

**When to use:** Choosing the cheapest path. Desktop web flows generally lack a camera chain of trust.

| Capability | Desktop web | Native mobile |
|---|---|---|
| Hardware-backed provenance | Absent | SE-backed evidence, where exposed |
| Execution integrity | Absent | Play Integrity, App Attest |
| Motion correlation | Absent | Video vs accelerometer/gyroscope |
| Virtual camera injection | Straightforward | Requires instrumentation |
| Server-side enforcement | Usually light | Usually stronger |

Desktop web is the path of least resistance: patch `getUserMedia`, inject a virtual camera, complete the flow.

---

## Desktop Fallback Abuse

**When to use:** A mobile-only threat model that the product allows to be bypassed with a desktop browser.

1. Complete the flow in a desktop browser end to end.
2. Compare server-side risk scores and required evidence between mobile and desktop sessions.
3. Check whether the desktop session requires fewer steps, no motion telemetry, and no attestation.
4. Verify whether the workflow can be retried on desktop after failing on mobile — retry-path downgrade.
5. Attempt bulk desktop completion with distinct device fingerprints to test whether the fallback path is rate-limited separately.

---

## Defensive Review Checklist

| Check | Red flag when |
|---|---|
| Desktop fallback | Present for a mobile-threat-modelled workflow |
| Liveness handling | Algorithmic only, no human escalation on suspicious sessions |
| Challenge design | Static or predictable, pre-recordable |
| Monkeypatch detection | Absent for `getUserMedia`, `enumerateDevices` |
| Virtual camera detection | Absent for OBS, v4l2loopback, vendor virtual cameras |
| Hardware telemetry | Inconsistent browser/device data not cross-checked |
| Attestation | Not required, or result not bound to the captured session |
| Motion correlation | Missing on mobile capture |
| Replay detection | Defeated by crop, brightness, or overlay perturbation |

---

## Reporting Findings

Structure each finding as: attack path (transport vs. capture layer), preconditions, reproduction steps with exact commands, observed server-side verdict, and remediation tied to the specific layer broken.

| Layer | Remediation |
|---|---|
| Capture | Enumerate device properties, detect virtual camera drivers, bind attestation to session |
| Client | Detect `getUserMedia`/`enumerateDevices` tampering, enforce challenge entropy |
| Vendor SDK | Liveness model sensitivity tuning, motion correlation on mobile |
| Attestation | Require Play Integrity / App Attest verdict for the session |
| Flow | Remove desktop fallback or apply desktop-specific risk scoring |
| Anti-replay | Geometry-aware and motion-aware checks, challenge nonce + random prompt set |
