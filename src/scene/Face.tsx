import { useEffect, useMemo, useRef, useState } from 'react'
import { useFrame, useThree } from '@react-three/fiber'
import * as THREE from 'three'
import type { Drive } from './Scene'

/**
 * The face.
 *
 * Where the reactor was a drawn ring, this is a person: the Lee Perry-Smith
 * head scan (CC BY 3.0 — public/face-points.CREDITS.txt) sampled into 320,000
 * light particles by scripts/bake-face.mjs. It is alive, not a statue: the
 * chest breathes, the eyes blink every few seconds, the head wanders, nods
 * along while the user speaks and works while MINO does, and the mouth
 * lip-syncs to MINO's own voice level. Moving the pointer across the face
 * scatters the particles along its path, and they drift back into place
 * behind it.
 *
 * The scatter and the body rig run entirely in the vertex shader. The CPU
 * side only keeps a short trail of recent pointer positions on the bust's
 * surface (in the bust's own space, so the disturbance turns with the head),
 * decides when a blink happens, and steers the head — the shader replays each
 * contact as an impulse that decays with age, which is what makes the return
 * journey free: when an impulse has died the particle is simply back at its
 * sampled position, with nothing to integrate and nothing to drift.
 *
 * Like the reactor before it, everything is driven by mutation from Drive —
 * nothing in here belongs in React state. The one genuine piece of state is
 * the point buffer itself, which arrives once from a fetch and then never
 * changes.
 */

/** Recent pointer contacts replayed by the shader; 12 costs 48 floats a frame. */
const TRAIL = 12
/** Seconds one contact keeps pushing. Long enough to read as a wake. */
const LIFE = 1.1
/**
 * Radius of the probe sphere the pointer is tested against, in the bust's own
 * units. Slightly inside the bounding sphere, so grazing the silhouette still
 * scatters the edge rather than empty air beside it.
 */
const PROBE_R = 1.25

const vertex = /* glsl */ `
  uniform float uClock;
  uniform float uPhase;
  uniform float uLevel;
  uniform float uSpeak;
  uniform float uBlink;
  uniform float uOpen;
  uniform float uSize;
  uniform vec4 uTrail[${TRAIL}];

  attribute float aSeed;

  varying float vA;
  varying float vHot;

  vec3 hash3(float n) {
    return fract(sin(vec3(n, n + 17.13, n + 31.7)) * vec3(43758.5453, 22578.1459, 19642.3490)) * 2.0 - 1.0;
  }

  void main() {
    vec3 jitter = hash3(aSeed * 91.7);
    vec3 p = position;

    // The surface is never wholly still: a whisper of per-particle drift.
    p += jitter * 0.006 * sin(uPhase * 1.4 + aSeed * 43.0);

    // Scatter. Each trail point is an impulse centred where the pointer was,
    // pushed outward along (roughly) the vector from the contact, with a
    // per-particle spread so the cloud bursts rather than translating.
    // Impulses stack — a fast sweep parks a dozen of them on the same patch —
    // so the total displacement is capped below, not allowed to sum.
    vec3 disp = vec3(0.0);
    float scatter = 0.0;
    for (int i = 0; i < ${TRAIL}; i++) {
      float born = uTrail[i].w;
      if (born < 0.0) continue;
      float age = uClock - born;
      float life = 1.0 - clamp(age / ${LIFE.toFixed(2)}, 0.0, 1.0);
      vec3 d = position - uTrail[i].xyz;
      float infl = smoothstep(0.4, 0.0, length(d)) * life * life;
      vec3 dir = normalize(d + jitter * 0.5 + vec3(1e-4));
      disp += dir * infl * (0.10 + 0.16 * fract(aSeed * 7.31));
      scatter += infl;
    }
    float dispMag = length(disp);
    if (dispMag > 1e-4) p += disp / dispMag * min(dispMag, 0.35);
    scatter = min(scatter, 1.2);

    // The body breathes: chest and shoulders swell and settle on a slow
    // cycle, always — the bust is a person at rest, not a statue. The chest
    // mask ramps in below the neck so the head never takes part.
    float chest = smoothstep(-0.30, -0.75, position.y);
    float breath = sin(uClock * 1.35) * 0.5 + 0.5;
    p.xz *= 1.0 + chest * breath * 0.022;
    p.y += chest * breath * 0.014;

    // The blink. The eye band folds shut toward its centre line and reopens —
    // the compressed particles read as the closed lid itself. Timed on the
    // CPU (a blink is a decision, not a wave) and delivered through uBlink.
    float eyeBand = smoothstep(0.38, 0.46, position.y)
                  * (1.0 - smoothstep(0.64, 0.72, position.y))
                  * smoothstep(0.05, 0.18, abs(position.x))
                  * (1.0 - smoothstep(0.48, 0.62, abs(position.x)))
                  * smoothstep(-0.05, 0.15, position.z);
    float lid = uBlink * eyeBand;
    p.y = mix(p.y, 0.55, lid * 0.85);

    // The voice swells the whole head a little, the way the ring breathed.
    p *= 1.0 + uLevel * 0.03;

    // The jaw. uSpeak is MINO's own voice level, so the mouth lip-syncs: it
    // opens with each syllable and closes in the gaps instead of holding a
    // frozen gape. The swing rotates around a hinge just above the mouth
    // line — displacement grows with distance below the hinge, like a real
    // jaw — and the masks keep it on the front of the face, fading across
    // the cheeks and under the jawline. A slow flutter keeps a held level
    // from freezing the mouth mid-word, and the lips part around the mouth
    // line as the jaw opens.
    float jawMask = (1.0 - smoothstep(0.30, 0.55, abs(position.x)))
                  * smoothstep(-0.10, 0.20, position.z)
                  * smoothstep(-0.50, -0.30, position.y);
    float jawDrop = max(0.28 - position.y, 0.0) * jawMask;
    float jawOpen = clamp(uSpeak * 1.4, 0.0, 1.0) * (0.9 + 0.1 * sin(uClock * 11.0));
    p.y -= jawOpen * jawDrop * 0.40;
    p.z -= jawOpen * jawDrop * 0.08;
    float lip = (1.0 - smoothstep(0.10, 0.30, abs(position.x)))
              * smoothstep(0.20, 0.35, position.z)
              * (1.0 - smoothstep(0.0, 0.16, abs(position.y - 0.14)));
    p.y += sign(position.y - 0.14) * lip * jawOpen * 0.045;

    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mv;
    gl_PointSize = uSize * (1.0 + scatter * 0.5 + uLevel * 0.10) * (6.2 / -mv.z);

    // Power-up reveal: the face condenses out of the dark centre-first.
    float reveal = smoothstep(0.0, 0.5, uOpen - length(position) * 0.6);

    // The level's share of alpha and size is deliberately small: the face must
    // stay a face while it speaks, not swell into a white balloon. The closed
    // lid dims a touch too, so the blink reads as shadow, not light.
    vA = reveal
       * (0.55 + 0.45 * sin(uPhase * 1.2 + aSeed * 61.0))
       * (0.75 + uLevel * 0.15)
       * (1.0 - lid * 0.4);
    // A disturbance lifts the particle a little — it must not flash white:
    // the scatter should read as grains of the face flying, not a torch.
    vHot = clamp(scatter * 0.4, 0.0, 0.6);
  }
`

const fragment = /* glsl */ `
  uniform vec3 uColor;
  uniform vec3 uHot;
  uniform float uIntensity;

  varying float vA;
  varying float vHot;

  void main() {
    vec2 c = gl_PointCoord - 0.5;
    float d = length(c);
    if (d > 0.5) discard;
    float glow = smoothstep(0.5, 0.05, d);
    // Scattered particles run hot: the disturbance reads as light, not motion.
    // Kept just under 1.0: pushed past it, the dense front of the face adds up
    // to a solid wash and the features — the whole point of the bust — drown.
    vec3 col = mix(uColor, uHot, vHot);
    gl_FragColor = vec4(col * 0.92, glow * vA * uIntensity);
  }
`

const WHITE = new THREE.Color('#ffffff')

export function Face({ drive }: { drive: Drive }) {
  const group = useRef<THREE.Group>(null)
  const pts = useRef<THREE.Points>(null)
  const mat = useRef<THREE.ShaderMaterial>(null)

  const [positions, setPositions] = useState<Float32Array | null>(null)
  useEffect(() => {
    let alive = true
    fetch('/face-points.bin')
      .then((r) => r.arrayBuffer())
      .then((buf) => {
        if (alive) setPositions(new Float32Array(buf))
      })
      // A missing bake is not worth taking the scene down for: the face never
      // mounts and the rest of the interface carries on without it.
      .catch((err) => console.warn('[jarvis] face-points.bin failed to load', err))
    return () => {
      alive = false
    }
  }, [])

  const seeds = useMemo(() => {
    if (!positions) return null
    const s = new Float32Array(positions.length / 3)
    for (let i = 0; i < s.length; i++) s[i] = Math.random()
    return s
  }, [positions])

  const uniforms = useMemo(
    () => ({
      uClock: { value: 0 },
      uPhase: { value: 0 },
      uLevel: { value: 0 },
      uSpeak: { value: 0 },
      uBlink: { value: 0 },
      uOpen: { value: 0 },
      uSize: { value: 2.6 },
      uColor: { value: new THREE.Color('#19c4c4') },
      uHot: { value: new THREE.Color('#c9fdff') },
      uIntensity: { value: 1 },
      uTrail: {
        value: Array.from({ length: TRAIL }, () => new THREE.Vector4(0, 0, 0, -1)),
      },
    }),
    [],
  )

  // -- the pointer trail --------------------------------------------------------
  const anim = useRef({
    rotY: 0,
    tiltX: 0,
    scale: 0,
    clock: 0,
    trail: 0,
    pointerY: 0,
    blinkAt: -1,
    nextBlink: 2.5,
  })
  const ray = useMemo(() => new THREE.Raycaster(), [])
  const probe = useMemo(
    () => new THREE.Sphere(new THREE.Vector3(0, 0, 0), PROBE_R),
    [],
  )
  const scratch = useMemo(
    () => ({ ndc: new THREE.Vector2(), hit: new THREE.Vector3(), inv: new THREE.Matrix4(), hot: new THREE.Color() }),
    [],
  )

  // The store's getter rather than a captured camera: the handler outlives any
  // one render, and get().camera is always the camera the Canvas renders with.
  const get = useThree((s) => s.get)
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const g = group.current
      if (!g || !g.visible) return
      const a = anim.current
      a.pointerY = (e.clientY / window.innerHeight) * 2 - 1
      scratch.ndc.set(
        (e.clientX / window.innerWidth) * 2 - 1,
        -a.pointerY,
      )
      ray.setFromCamera(scratch.ndc, get().camera)
      // The probe lives in world space; the trail lives in the bust's space.
      probe.radius = PROBE_R * a.scale
      if (!ray.ray.intersectSphere(probe, scratch.hit)) return
      g.updateMatrixWorld()
      scratch.inv.copy(g.matrixWorld).invert()
      scratch.hit.applyMatrix4(scratch.inv)
      // The probe is a balloon around the bust, so a shell contact can sit half
      // a unit from the nearest particle — outside the impulse's reach, and
      // the scatter silently never happens. Pull the contact in among the
      // particles; bursts then radiate from the bust's core, which is also the
      // better look.
      scratch.hit.clampLength(0, 0.72)
      // Through the live material, not the captured uniforms object: if the two
      // ever drift apart (HMR swapping the mesh under a stale listener), the
      // trail still lands where the shader reads it.
      const trailArr = (mat.current?.uniforms.uTrail.value ?? uniforms.uTrail.value) as THREE.Vector4[]
      // Hovering still must not pile energy: twelve impulses stacked on one
      // point read as a white torch, not a wake. A contact that lands where
      // the previous one just was only REFRESHES it — the burst comes from
      // moving across the face, never from standing on it.
      const last = trailArr[(a.trail + TRAIL - 1) % TRAIL]
      const dx = last.x - scratch.hit.x
      const dy = last.y - scratch.hit.y
      const dz = last.z - scratch.hit.z
      if (last.w >= 0 && a.clock - last.w < 0.3 && dx * dx + dy * dy + dz * dz < 0.0625) {
        last.set(scratch.hit.x, scratch.hit.y, scratch.hit.z, a.clock)
        return
      }
      const v = trailArr[a.trail % TRAIL]
      v.set(scratch.hit.x, scratch.hit.y, scratch.hit.z, a.clock)
      a.trail++
    }
    window.addEventListener('pointermove', onMove)
    return () => window.removeEventListener('pointermove', onMove)
  }, [ray, probe, scratch, uniforms, get])

  useFrame((state, dt) => {
    if (!mat.current || !group.current || !pts.current) return
    const u = mat.current.uniforms
    const a = anim.current
    const r = drive.reactor

    group.current.visible = r.visible

    // Framing mirrors the old ring's contract: the face's height is a fixed
    // share of the SHORTER viewport axis, so a portrait window reframes it
    // rather than cropping it.
    const fit = Math.min(state.viewport.width, state.viewport.height)
    const want = ((fit * 0.62) / 2.3) * r.scale
    a.scale += (want - a.scale) * Math.min(1, dt * 5)
    group.current.scale.setScalar(a.scale)

    // The slow turntable. drive.spin is the phase's effort level, so thinking
    // visibly works harder than listening; r.spin stays the manual override.
    // DEV only: __faceFreeze pins the angle from the console for visual tests.
    const freeze = import.meta.env.DEV
      ? (window as unknown as { __faceFreeze?: number }).__faceFreeze
      : undefined
    if (typeof freeze === 'number') a.rotY = freeze
    else a.rotY += dt * (0.15 + drive.spin * 0.12) * r.spin
    // A live head is never on rails. Two slow drifts wander the gaze around
    // the turntable, a hint of roll keeps the neck alive, and a small nod
    // toward the pointer keeps the bust aware without ever turning its back
    // on the viewer. While MINO speaks, a rhythmic nod and a tiny vertical
    // bob ride on top; while the USER speaks, it nods along a touch — the
    // head works the way a listener's does, and never stops being mostly
    // upright.
    const swayY = 0.16 * Math.sin(a.clock * 0.21) + 0.07 * Math.sin(a.clock * 0.077 + 1.7)
    const rollZ = 0.028 * Math.sin(a.clock * 0.17 + 0.6)
    const speakNod = drive.speak * (0.06 + 0.045 * Math.sin(a.clock * 3.1))
    const listenNod = Math.max(0, u.uLevel.value - u.uSpeak.value) * 0.06
    a.tiltX += (a.pointerY * 0.1 + speakNod + listenNod - a.tiltX) * Math.min(1, dt * 2)
    group.current.rotation.set(a.tiltX, a.rotY + (typeof freeze === 'number' ? 0 : swayY), rollZ)
    group.current.position.y = drive.speak * 0.03 * Math.sin(a.clock * 7.3)

    // Blinking is decided here, not in the shader: a blink is an event with a
    // schedule (every couple of seconds, never metronomic), and the shader
    // only performs the fold. A full blink takes a fifth of a second.
    if (a.clock >= a.nextBlink) {
      a.blinkAt = a.clock
      a.nextBlink = a.clock + 2.2 + Math.random() * 3.6
    }
    const blinkT = (a.clock - a.blinkAt) / 0.22
    // DEV only: __faceBlink pins the lid from the console for visual tests.
    const blinkOverride = import.meta.env.DEV
      ? (window as unknown as { __faceBlink?: number }).__faceBlink
      : undefined
    u.uBlink.value = typeof blinkOverride === 'number'
      ? blinkOverride
      : blinkT >= 0 && blinkT < 1
        ? Math.sin(blinkT * Math.PI)
        : 0

    a.clock = state.clock.elapsedTime
    u.uClock.value = a.clock
    // Accumulated like the reactor's phase, for the same reason: scaling the
    // clock itself would rewrite all the shimmer that has already happened.
    u.uPhase.value += dt * (0.5 + u.uLevel.value * 0.7) * r.spin
    u.uLevel.value += (drive.level - u.uLevel.value) * Math.min(1, dt * 8)
    // Already smoothed in Rig, so assigned rather than eased again here.
    u.uSpeak.value = drive.speak
    u.uOpen.value += (drive.open - u.uOpen.value) * Math.min(1, dt * 1.6)
    u.uIntensity.value = r.intensity
    u.uSize.value = 2.6 * state.viewport.dpr
    const k = Math.min(1, dt * 2.5)
    ;(u.uColor.value as THREE.Color).lerp(r.color, k)
    ;(u.uHot.value as THREE.Color).lerp(scratch.hot.copy(r.color).lerp(WHITE, 0.25), k)
  })

  // Until the bake arrives there is nothing to draw.
  if (!positions || !seeds) return null

  return (
    <group ref={group}>
      <points ref={pts} frustumCulled={false}>
        <bufferGeometry>
          <bufferAttribute attach="attributes-position" args={[positions, 3]} />
          <bufferAttribute attach="attributes-aSeed" args={[seeds, 1]} />
        </bufferGeometry>
        <shaderMaterial
          ref={mat}
          uniforms={uniforms}
          vertexShader={vertex}
          fragmentShader={fragment}
          transparent
          blending={THREE.AdditiveBlending}
          depthWrite={false}
        />
      </points>
    </group>
  )
}
