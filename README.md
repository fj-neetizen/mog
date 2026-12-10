# MOGPIT

Private webcam face-off lobbies. Create a lobby, send the 5-character code (or invite link) to friends, and
everyone gets scanned for 10 seconds. On-device facial geometry analysis produces a score, a head-to-head
"mog" verdict with a win probability, and an ELO rating change.

- **Private lobbies only.** There's no random matchmaking: 2–6 players join by code.
- **Peer-to-peer.** Audio and video go directly between lobby members over WebRTC. Face analysis runs in each
  player's browser and nothing is uploaded or stored. The only server is the PeerJS signalling broker that
  introduces peers.
- **Solo scan** to try it alone.

## Run locally

```bash
npm install
npm run dev        # copies the MediaPipe WASM, downloads the face model, starts Vite
npm test           # scoring-engine unit tests
```

For offline multiplayer testing, run a local signalling server with `npm run peer`, then open
`http://localhost:5173/?signal=127.0.0.1:9000`. The `signal` override is ignored on any non-localhost domain.

## Deploy (Vercel)

It's a static Vite app. `vercel.json` sets the build (`npm run build`, output `dist`) and the camera/mic
permissions policy. The build fetches `face_landmarker.task` from Google's MediaPipe model bucket and copies the
WASM runtime from `node_modules`, so at runtime everything is served from your own origin.

## The math (`src/scoring.js`)

**Per video frame**

1. **Landmarks.** MediaPipe Face Landmarker gives 478 points. The 468 mesh points are converted to pixel-space 3D.
2. **Head frame.** `tools/gen_pairs.py` derives **220 bilateral mirror pairs** and 28 midline points from
   MediaPipe's canonical face mesh, which is extracted from the model bundle by `tools/extract_canonical.py`.
   - The symmetry-plane normal is the normalised sum of (left − right) over all pairs:
     `x̂ = Σ(Pₗ − Pᵣ) / ‖Σ(Pₗ − Pᵣ)‖`.
   - "Up" is chin→forehead, Gram–Schmidt orthogonalised: `ŷ = u − (u·x̂)x̂`.
   - Out of the face: `ẑ = x̂ × ŷ`.
   - Every point is re-expressed in that frame, which cancels yaw, pitch, roll, translation and camera distance.
     The unit tests rotate, scale, translate and mirror the mesh and check that every metric stays unchanged.
3. **Ten metrics**, each scale-free:

| Metric | Definition | Weight |
|---|---|---|
| Symmetry | mean ‖reflect(Pᵣ) − Pₗ‖ over 220 pairs (+ midline offsets) ÷ inter-eye distance | 18% |
| Canthal tilt | atan2(Δy, \|Δx\|) of inner→outer eye corner, averaged over both eyes | 12% |
| Midface ratio | inter-eye distance ÷ (eye line → upper lip) | 12% |
| fWHR | bizygomatic width ÷ (upper eyelid → upper lip) | 10% |
| ESR | inter-eye distance ÷ bizygomatic width | 10% |
| Jaw width | bigonial ÷ bizygomatic width | 10% |
| Facial thirds | (glabella → subnasale) ÷ (subnasale → menton) | 10% |
| Chin : lip | (stomion → menton) ÷ (subnasale → stomion) | 6% |
| Mouth : nose | mouth width ÷ alar width (φ ideal) | 6% |
| Eye spacing | intercanthal gap ÷ eye width (rule of fifths) | 6% |

Each raw value x is scored as `s = 10·exp(−½((x − μ)/σ)²)`. The composite is the weighted sum (0–10).

**Calibration.** MediaPipe's mesh points sit in slightly different places from anthropometric skin landmarks
(for example, mesh "zygion" lies on the outer face contour), so literature ideals can't be applied raw. Each
metric is anchored on MediaPipe's own canonical (population-mean) mesh and shifted by the literature's ideal-vs-mean gap:

- ratios: `μ = canon × ideal/popMean` and `σ = 0.6 × tol × canon/popMean`
- angles: `μ = canon + (ideal − popMean)` and `σ = 0.6 × tol`

The 0.6 tolerance scale puts the mean face, with typical 2% real-world asymmetry, at about 5.5/10, which is the
middle of the scale.

**Per round**

- Frames with |yaw| > 15° or |pitch| > 18° are rejected. A scan needs at least 8 valid frames.
- Each metric is the **20% trimmed mean** over the valid frames.
- The standard error is the frame-to-frame SD of the composite ÷ √(n/3). Consecutive frames are correlated,
  so the effective sample size is about n/3.
- The host re-derives every score from the submitted raw metrics, so everyone is judged by the same math.

**Head-to-head**

- Gap: Δ = S_A − S_B.
- Win probability: P(A truly mogs B) = Φ(Δ / √(SE_A² + SE_B²)), using the normal CDF (A&S 7.1.26).
- Tiers by |Δ|:

| Gap | Tier |
|---|---|
| < 0.05 | Dead even (counts as a tie for ELO and stamps too) |
| 0.05 – 0.25 | Razor-thin edge |
| 0.25 – 0.75 | Slight edge |
| 0.75 – 1.5 | Mog |
| 1.5 – 2.5 | Hard mog |
| ≥ 2.5 | Total frame mog |

**ELO**

- Every pair in the lobby plays one game: `E = 1/(1 + 10^((R_b − R_a)/400))`.
- K = 32 is split across the n − 1 opponents.
- A margin-of-victory multiplier `1 + min(|Δ|, 3)/3` scales each change.
- Updates are symmetric, so the lobby's total ELO is conserved. A 2-player lobby reduces to classic ELO.
- Invalid scans don't change anyone's ELO.

**Tiers.** Every score gets a tier with its own badge icon (`src/tierIcons.js`; standalone SVGs in `public/tiers/`).
Each band includes its lower bound, so a score of exactly 8.1 is ChadLite:

| Score | Tier |
|---|---|
| 0.0 – 5.0 | LTN |
| 5.0 – 8.1 | HTN |
| 8.1 – 8.8 | ChadLite |
| 8.8 – 9.2 | Chad |
| 9.2 – 10 | Ultimate Chad |

## Disclaimer

This is for fun. Facial geometry is not a measure of anyone's worth. Lighting, lens distortion, expression and
distance from the camera all move the numbers.
