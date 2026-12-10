// Copies MediaPipe's WASM runtime out of node_modules and fetches the face model, so the app
// serves everything from its own origin (no third-party CDN at runtime).
import { mkdir, copyFile, access, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const wasmSrc = join(root, 'node_modules/@mediapipe/tasks-vision/wasm');
const wasmDst = join(root, 'public/mediapipe');
const modelDst = join(root, 'public/models/face_landmarker.task');
const MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';

await mkdir(wasmDst, { recursive: true });
for (const f of ['vision_wasm_internal.js', 'vision_wasm_internal.wasm']) await copyFile(join(wasmSrc, f), join(wasmDst, f));

try {
  await access(modelDst);
} catch {
  await mkdir(dirname(modelDst), { recursive: true });
  const res = await fetch(MODEL_URL);
  if (!res.ok) throw new Error(`model download failed: ${res.status}`);
  await writeFile(modelDst, Buffer.from(await res.arrayBuffer()));
  console.log('downloaded face_landmarker.task');
}
console.log('assets ready');
