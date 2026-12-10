// On-device face tracking: MediaPipe Face Landmarker (WASM, runs locally — frames never leave the browser).
import { FaceLandmarker, FilesetResolver } from '@mediapipe/tasks-vision';
import { toPoints, analyzeFrame, POSE_LIMITS } from './scoring.js';

const BASE = import.meta.env.BASE_URL;
let landmarkerPromise = null;

export function loadFaceModel() {
  if (!landmarkerPromise) {
    landmarkerPromise = (async () => {
      const fileset = await FilesetResolver.forVisionTasks(`${BASE}mediapipe`);
      const options = (delegate) => ({
        baseOptions: { modelAssetPath: `${BASE}models/face_landmarker.task`, delegate },
        runningMode: 'VIDEO',
        numFaces: 1,
        minFaceDetectionConfidence: 0.5,
        minFacePresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
      });
      try {
        return await FaceLandmarker.createFromOptions(fileset, options('GPU'));
      } catch (e) {
        console.warn('GPU delegate unavailable, using CPU', e);
        return FaceLandmarker.createFromOptions(fileset, options('CPU'));
      }
    })();
    landmarkerPromise.catch(() => { landmarkerPromise = null; });
  }
  return landmarkerPromise;
}

const LINES = [
  [33, 133], [263, 362], // canthal tilt
  [234, 454], // bizygomatic
  [172, 397], // bigonial
  [61, 291], // mouth
  [129, 358], // alar
  [10, 152], // midline
];
const JAW = [234, 93, 132, 58, 172, 136, 150, 149, 176, 148, 152, 377, 400, 378, 379, 365, 397, 288, 361, 323, 454];

export class FaceTracker {
  constructor(video, canvas) {
    this.video = video;
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.frames = [];
    this.recording = false;
    this.latest = null;
    this.lastTime = -1;
    this.scanProgress = 0;
  }

  async start() {
    this.landmarker = await loadFaceModel();
    this.running = true;
    const loop = () => {
      if (!this.running) return;
      this.tick();
      this.raf = requestAnimationFrame(loop);
    };
    loop();
  }

  stop() {
    this.running = false;
    cancelAnimationFrame(this.raf);
  }

  beginScan() { this.frames = []; this.recording = true; }
  endScan() { this.recording = false; return this.frames; }

  tick() {
    const v = this.video;
    if (v.readyState < 2 || !v.videoWidth || v.currentTime === this.lastTime) return;
    this.lastTime = v.currentTime;
    const w = v.videoWidth;
    const h = v.videoHeight;
    if (this.canvas.width !== w) { this.canvas.width = w; this.canvas.height = h; }
    let res;
    try {
      res = this.landmarker.detectForVideo(v, performance.now());
    } catch (e) {
      console.warn(e);
      return;
    }
    const lm = res.faceLandmarks?.[0];
    if (!lm) {
      this.latest = null;
      this.draw(null, w, h);
      return;
    }
    const pts = toPoints(lm, w, h);
    const a = analyzeFrame(pts);
    this.latest = a;
    if (this.recording) this.frames.push({ pose: a.pose, raw: a.raw, composite: a.composite });
    this.draw(pts, w, h, a);
  }

  /** Guidance text for the player during a scan. */
  hint() {
    const a = this.latest;
    if (!a) return 'No face detected';
    if (Math.abs(a.pose.yaw) > POSE_LIMITS.yaw) return 'Face the camera (turn your head)';
    if (Math.abs(a.pose.pitch) > POSE_LIMITS.pitch) return 'Level your chin';
    return 'Locked on';
  }

  draw(pts, w, h, a) {
    const c = this.ctx;
    c.clearRect(0, 0, w, h);
    const s = w / 640;
    if (this.recording) {
      const y = (this.scanProgress * 2 % 1) * h;
      const g = c.createLinearGradient(0, y - 60 * s, 0, y);
      g.addColorStop(0, 'rgba(200,255,46,0)');
      g.addColorStop(1, 'rgba(200,255,46,0.28)');
      c.fillStyle = g;
      c.fillRect(0, y - 60 * s, w, 60 * s);
      c.fillStyle = 'rgba(200,255,46,0.9)';
      c.fillRect(0, y, w, 2 * s);
    }
    if (!pts) return;
    const good = a && Math.abs(a.pose.yaw) <= POSE_LIMITS.yaw && Math.abs(a.pose.pitch) <= POSE_LIMITS.pitch;
    const col = good ? '200,255,46' : '255,51,85';
    c.fillStyle = `rgba(${col},0.55)`;
    const r = 1.3 * s;
    for (let i = 0; i < 468; i++) c.fillRect(pts[i][0] - r / 2, pts[i][1] - r / 2, r, r);
    c.strokeStyle = `rgba(${col},0.9)`;
    c.lineWidth = 1.5 * s;
    c.beginPath();
    for (const [i, j] of LINES) { c.moveTo(pts[i][0], pts[i][1]); c.lineTo(pts[j][0], pts[j][1]); }
    c.stroke();
    c.setLineDash([4 * s, 4 * s]);
    c.beginPath();
    JAW.forEach((i, k) => (k ? c.lineTo(pts[i][0], pts[i][1]) : c.moveTo(pts[i][0], pts[i][1])));
    c.stroke();
    c.setLineDash([]);
  }
}
