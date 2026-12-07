/**
 * MINO's live wallpaper: a holographic Earth of glowing land dots inside an
 * atmosphere, with orbit rings, satellites and data arcs flying between
 * continents, and a HUD of live system state fed by the desktop shell.
 *
 * It runs behind the desktop icons all day, so it is deliberately frugal:
 * capped at 30 fps, pixel ratio 1, and it stops drawing entirely while the
 * desktop is covered (the shell sends `visible: false`).
 */

import * as THREE from 'three'

/** 'wallpaper' behind the icons, or 'launcher' over everything on Ctrl+Alt+G. */
const LAUNCHER = new URLSearchParams(location.search).get('mode') === 'launcher'
if (LAUNCHER) document.body.classList.add('launcher')

const canvas = document.getElementById('globe')
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: LAUNCHER, powerPreference: 'low-power' })
renderer.setPixelRatio(1)
renderer.setClearColor(0x01050a, LAUNCHER ? 0 : 1)

const scene = new THREE.Scene()
const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 100)
camera.position.set(0, 0.35, 6.4)

const world = new THREE.Group()
world.rotation.z = THREE.MathUtils.degToRad(-23.4) // Earth's tilt
scene.add(world)
const globe = new THREE.Group()
world.add(globe)

const R = 1
const CYAN = new THREE.Color(0x5fe3ff)
const ICE = new THREE.Color(0xd8f8ff)
const AMBER = new THREE.Color(0xffb547)

function latLon(lat, lon, r = R) {
  const phi = THREE.MathUtils.degToRad(90 - lat)
  const theta = THREE.MathUtils.degToRad(lon + 180)
  return new THREE.Vector3(-r * Math.sin(phi) * Math.cos(theta), r * Math.cos(phi), r * Math.sin(phi) * Math.sin(theta))
}

// -- the planet ---------------------------------------------------------------

// A dark core so the far side's dots are hidden, not seen through the globe.
globe.add(new THREE.Mesh(
  new THREE.SphereGeometry(R * 0.985, 64, 64),
  new THREE.MeshBasicMaterial({ color: 0x03121c }),
))

// Fresnel atmosphere, drawn on the back faces of a larger sphere.
scene.add(new THREE.Mesh(
  new THREE.SphereGeometry(R * 1.13, 64, 64),
  new THREE.ShaderMaterial({
    side: THREE.BackSide, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    uniforms: { color: { value: CYAN } },
    vertexShader: `varying vec3 vN; varying vec3 vV;
      void main(){ vec4 mv = modelViewMatrix * vec4(position,1.); vN = normalize(normalMatrix*normal); vV = normalize(-mv.xyz); gl_Position = projectionMatrix*mv; }`,
    fragmentShader: `uniform vec3 color; varying vec3 vN; varying vec3 vV;
      void main(){ float i = pow(clamp(-dot(vN, vV) / 0.47, 0., 1.), 2.2); gl_FragColor = vec4(color * i * 0.6, 1.); }`,
  }),
))

// Rim glow on the planet itself.
globe.add(new THREE.Mesh(
  new THREE.SphereGeometry(R * 1.001, 64, 64),
  new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    uniforms: { color: { value: CYAN } },
    vertexShader: `varying vec3 vN; varying vec3 vV;
      void main(){ vec4 mv = modelViewMatrix * vec4(position,1.); vN = normalize(normalMatrix*normal); vV = normalize(-mv.xyz); gl_Position = projectionMatrix*mv; }`,
    fragmentShader: `uniform vec3 color; varying vec3 vN; varying vec3 vV;
      void main(){ float f = pow(1. - max(dot(vN, vV), 0.), 3.2); gl_FragColor = vec4(color, f * .4); }`,
  }),
))

// Latitude and longitude graticule.
{
  const pts = []
  for (let lat = -60; lat <= 60; lat += 30) {
    for (let lon = -180; lon < 180; lon += 3) pts.push(latLon(lat, lon, R * 1.002), latLon(lat, lon + 3, R * 1.002))
  }
  for (let lon = -180; lon < 180; lon += 30) {
    for (let lat = -84; lat < 84; lat += 3) pts.push(latLon(lat, lon, R * 1.002), latLon(lat + 3, lon, R * 1.002))
  }
  globe.add(new THREE.LineSegments(
    new THREE.BufferGeometry().setFromPoints(pts),
    new THREE.LineBasicMaterial({ color: CYAN, transparent: true, opacity: 0.07, depthWrite: false }),
  ))
}

// Continents as dots, twinkling, brighter toward the lit edge.
const pointMaterial = new THREE.ShaderMaterial({
  transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
  uniforms: { time: { value: 0 }, colorA: { value: CYAN }, colorB: { value: ICE } },
  vertexShader: `attribute float seed; uniform float time; varying float vA; varying float vMix;
    void main(){
      vec4 mv = modelViewMatrix * vec4(position, 1.);
      vec3 n = normalize(normalMatrix * normalize(position));
      float facing = dot(n, normalize(-mv.xyz));
      vA = smoothstep(-0.05, 0.3, facing) * (0.75 + 0.25 * sin(time * 1.7 + seed * 40.));
      vMix = step(0.985, fract(seed * 7.3 + time * 0.03));
      gl_PointSize = (3.6 + 2.2 * vMix) * (6.4 / -mv.z);
      gl_Position = projectionMatrix * mv;
    }`,
  fragmentShader: `uniform vec3 colorA; uniform vec3 colorB; varying float vA; varying float vMix;
    void main(){ vec2 c = gl_PointCoord - .5; float d = length(c); if (d > .5) discard;
      float glow = smoothstep(.5, .05, d); gl_FragColor = vec4(mix(colorA, colorB, vMix) * 1.15, glow * vA); }`,
})

let landPoints = []
fetch('land-dots.json').then((r) => r.json()).then((dots) => {
  landPoints = dots
  const pos = new Float32Array(dots.length * 3)
  const seed = new Float32Array(dots.length)
  dots.forEach(([lat, lon], i) => {
    latLon(lat, lon, R * 1.004).toArray(pos, i * 3)
    seed[i] = Math.random()
  })
  const g = new THREE.BufferGeometry()
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3))
  g.setAttribute('seed', new THREE.BufferAttribute(seed, 1))
  globe.add(new THREE.Points(g, pointMaterial))
})

// -- home beacon --------------------------------------------------------------

/** Roughly where this PC is, from its time zone; no location request. */
const ZONES = {
  'Africa/Nairobi': [-1.29, 36.82, 'NAIROBI'], 'Africa/Dar_es_Salaam': [-6.79, 39.21, 'DAR ES SALAAM'],
  'Africa/Kampala': [0.35, 32.58, 'KAMPALA'], 'Africa/Kigali': [-1.95, 30.06, 'KIGALI'], 'Africa/Lagos': [6.52, 3.38, 'LAGOS'],
  'Africa/Johannesburg': [-26.2, 28.05, 'JOHANNESBURG'], 'Africa/Cairo': [30.04, 31.24, 'CAIRO'], 'Europe/London': [51.5, -0.12, 'LONDON'],
  'Europe/Paris': [48.86, 2.35, 'PARIS'], 'Europe/Berlin': [52.52, 13.4, 'BERLIN'], 'America/New_York': [40.71, -74, 'NEW YORK'],
  'America/Chicago': [41.88, -87.63, 'CHICAGO'], 'America/Los_Angeles': [34.05, -118.24, 'LOS ANGELES'], 'Asia/Dubai': [25.2, 55.27, 'DUBAI'],
  'Asia/Kolkata': [28.61, 77.21, 'NEW DELHI'], 'Asia/Tokyo': [35.68, 139.69, 'TOKYO'], 'Asia/Shanghai': [31.23, 121.47, 'SHANGHAI'],
  'Australia/Sydney': [-33.87, 151.21, 'SYDNEY'],
}
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
const home = ZONES[zone] ? latLon(ZONES[zone][0], ZONES[zone][1], R * 1.01) : null
const homeLabel = document.getElementById('home')
let beacon = null
if (home) {
  beacon = new THREE.Group()
  beacon.position.copy(home)
  beacon.lookAt(home.clone().multiplyScalar(2))
  const ringMat = new THREE.MeshBasicMaterial({ color: AMBER, transparent: true, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending })
  for (let i = 0; i < 3; i++) {
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.02, 0.026, 48), ringMat.clone())
    ring.userData.phase = i / 3
    beacon.add(ring)
  }
  const core = new THREE.Mesh(new THREE.CircleGeometry(0.012, 24), new THREE.MeshBasicMaterial({ color: AMBER }))
  beacon.add(core)
  const spikeGeo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, 0.22)])
  beacon.add(new THREE.Line(spikeGeo, new THREE.LineBasicMaterial({ color: AMBER, transparent: true, opacity: 0.8 })))
  globe.add(beacon)
  homeLabel.textContent = `${ZONES[zone][2]}  ${ZONES[zone][0].toFixed(2)} ${ZONES[zone][1].toFixed(2)}`
}

// -- data arcs ----------------------------------------------------------------

const arcs = []
const arcMaterial = () => new THREE.ShaderMaterial({
  transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
  uniforms: { head: { value: 0 }, color: { value: Math.random() < 0.25 ? AMBER : CYAN } },
  vertexShader: `attribute float t; varying float vT; void main(){ vT = t; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.); }`,
  fragmentShader: `uniform float head; uniform vec3 color; varying float vT;
    void main(){ float tail = head - 0.35; float a = smoothstep(tail, head, vT) * step(vT, head); gl_FragColor = vec4(color, a); }`,
})

function spawnArc() {
  if (landPoints.length < 2) return
  const pick = () => landPoints[(Math.random() * landPoints.length) | 0]
  const [aLat, aLon] = home && Math.random() < 0.45 ? [ZONES[zone][0], ZONES[zone][1]] : pick()
  const [bLat, bLon] = pick()
  const a = latLon(aLat, aLon, R * 1.005)
  const b = latLon(bLat, bLon, R * 1.005)
  const dist = a.distanceTo(b)
  if (dist < 0.25) return
  const mid = a.clone().add(b).multiplyScalar(0.5).normalize().multiplyScalar(R + dist * 0.42)
  const curve = new THREE.QuadraticBezierCurve3(a, mid, b)
  const points = curve.getPoints(64)
  const g = new THREE.BufferGeometry().setFromPoints(points)
  g.setAttribute('t', new THREE.BufferAttribute(Float32Array.from(points, (_, i) => i / 64), 1))
  const line = new THREE.Line(g, arcMaterial())
  line.userData = { born: clock.elapsedTime, life: 2.6 + Math.random() * 1.4, end: b }
  globe.add(line)
  arcs.push(line)
}

// Landing ripples where an arc arrives.
const ripples = []
function ripple(at) {
  const m = new THREE.Mesh(
    new THREE.RingGeometry(0.01, 0.016, 40),
    new THREE.MeshBasicMaterial({ color: CYAN, transparent: true, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending }),
  )
  m.position.copy(at.clone().multiplyScalar(1.002))
  m.lookAt(at.clone().multiplyScalar(2))
  m.userData.born = clock.elapsedTime
  globe.add(m)
  ripples.push(m)
}

// -- orbits and satellites ----------------------------------------------------

const orbits = []
;[
  { r: 1.42, tiltX: 72, tiltY: 18, speed: 0.22, color: CYAN, opacity: 0.32 },
  { r: 1.62, tiltX: 104, tiltY: -30, speed: -0.14, color: CYAN, opacity: 0.2 },
  { r: 1.86, tiltX: 86, tiltY: 52, speed: 0.09, color: AMBER, opacity: 0.16 },
].forEach((o) => {
  const group = new THREE.Group()
  group.rotation.set(THREE.MathUtils.degToRad(o.tiltX), THREE.MathUtils.degToRad(o.tiltY), 0)
  const ring = new THREE.LineLoop(
    new THREE.BufferGeometry().setFromPoints(new THREE.EllipseCurve(0, 0, o.r, o.r).getPoints(180).map((p) => new THREE.Vector3(p.x, p.y, 0))),
    new THREE.LineDashedMaterial({ color: o.color, transparent: true, opacity: o.opacity, dashSize: 0.04, gapSize: 0.025, depthWrite: false }),
  )
  ring.computeLineDistances()
  group.add(ring)
  const sat = new THREE.Mesh(new THREE.SphereGeometry(0.018, 12, 12), new THREE.MeshBasicMaterial({ color: o.color }))
  const halo = new THREE.Mesh(
    new THREE.SphereGeometry(0.05, 12, 12),
    new THREE.MeshBasicMaterial({ color: o.color, transparent: true, opacity: 0.18, depthWrite: false, blending: THREE.AdditiveBlending }),
  )
  sat.add(halo)
  group.add(sat)
  world.add(group)
  orbits.push({ ...o, sat, angle: Math.random() * Math.PI * 2 })
})

// -- stars --------------------------------------------------------------------

{
  const n = 1800
  const pos = new Float32Array(n * 3)
  for (let i = 0; i < n; i++) {
    const v = new THREE.Vector3().randomDirection().multiplyScalar(18 + Math.random() * 30)
    v.toArray(pos, i * 3)
  }
  const g = new THREE.BufferGeometry()
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3))
  scene.add(new THREE.Points(g, new THREE.PointsMaterial({ color: 0x9fdcff, size: 0.06, transparent: true, opacity: 0.55, depthWrite: false })))
}

// -- layout -------------------------------------------------------------------

// Start with home turned toward the viewer, a little east of centre.
const startAngle = home ? -Math.atan2(home.x, home.z) - 0.35 : 0

const rings = document.getElementById('rings')
const project = new THREE.Vector3()
let laidOut = ''
function layout() {
  const w = window.innerWidth
  const h = window.innerHeight
  // A window that is not shown yet has no size; laying out then gives NaN
  // and the rings are never placed. frame() retries until it has one.
  if (!w || !h) return
  laidOut = w + 'x' + h
  renderer.setSize(w, h, false)
  camera.aspect = w / h
  // The globe sits right of centre, leaving the left third to the HUD.
  camera.setViewOffset(w, h, -w * 0.14, 0, w, h)
  camera.updateProjectionMatrix()
  // Aim before measuring: before the first frame the camera still looks
  // down its own axis and the globe's centre projects to NaN.
  camera.lookAt(0, 0, 0)
  camera.updateMatrixWorld()
  project.set(0, 0, 0).project(camera)
  const cx = (project.x * 0.5 + 0.5) * w
  const cy = (-project.y * 0.5 + 0.5) * h
  const edge = new THREE.Vector3(0, R * 1.32, 0).project(camera)
  const radius = Math.abs((-edge.y * 0.5 + 0.5) * h - cy)
  rings.style.left = `${cx}px`
  rings.style.top = `${cy}px`
  rings.style.width = rings.style.height = `${radius * 2.1}px`
}
window.addEventListener('resize', layout)
layout()

// -- loop -----------------------------------------------------------------------

const clock = new THREE.Clock()
let visible = !LAUNCHER // the launcher draws only while shown
let lastFrame = 0
let nextArc = 0
const FRAME = 1000 / 24

function frame(now) {
  requestAnimationFrame(frame)
  if (!visible || now - lastFrame < FRAME) return
  lastFrame = now
  const t = clock.getElapsedTime()

  if (laidOut !== window.innerWidth + 'x' + window.innerHeight) layout()
  applySpin()
  camera.position.x = Math.sin(t * 0.03) * 0.5
  camera.position.y = 0.35 + Math.sin(t * 0.05) * 0.12
  camera.lookAt(0, 0, 0)
  pointMaterial.uniforms.time.value = t

  for (const o of orbits) {
    o.angle += o.speed * (FRAME / 1000)
    o.sat.position.set(Math.cos(o.angle) * o.r, Math.sin(o.angle) * o.r, 0)
  }

  if (t > nextArc) {
    spawnArc()
    nextArc = t + 0.5 + Math.random() * 0.9
  }
  for (let i = arcs.length - 1; i >= 0; i--) {
    const arc = arcs[i]
    const k = (t - arc.userData.born) / arc.userData.life
    arc.material.uniforms.head.value = k * 1.35
    if (k > 0.74 && !arc.userData.landed) {
      arc.userData.landed = true
      ripple(arc.userData.end)
    }
    if (k >= 1) {
      globe.remove(arc)
      arc.geometry.dispose()
      arc.material.dispose()
      arcs.splice(i, 1)
    }
  }
  for (let i = ripples.length - 1; i >= 0; i--) {
    const r = ripples[i]
    const k = (t - r.userData.born) / 1.6
    r.scale.setScalar(1 + k * 5)
    r.material.opacity = 1 - k
    if (k >= 1) {
      globe.remove(r)
      r.geometry.dispose()
      r.material.dispose()
      ripples.splice(i, 1)
    }
  }

  if (beacon) {
    for (const ring of beacon.children) {
      if (ring.userData.phase === undefined) continue
      const k = (t * 0.6 + ring.userData.phase) % 1
      ring.scale.setScalar(1 + k * 4)
      ring.material.opacity = 1 - k
    }
    // Label follows the beacon, hidden when it turns to the far side.
    const p = home.clone().applyMatrix4(globe.matrixWorld)
    const facing = p.clone().normalize().dot(camera.position.clone().sub(p).normalize())
    const s = p.project(camera)
    homeLabel.hidden = facing < 0.15
    homeLabel.style.left = `${(s.x * 0.5 + 0.5) * window.innerWidth}px`
    homeLabel.style.top = `${(-s.y * 0.5 + 0.5) * window.innerHeight}px`
  }

  placeApps()
  renderer.render(scene, camera)
}
requestAnimationFrame(frame)

// -- programs on the globe -----------------------------------------------------

/**
 * Every program sits on the planet's surface (spread evenly on a Fibonacci
 * spiral) and turns with it, so dragging the globe brings any of them round.
 * Only the facing side can be clicked; the one under the pointer, or nearest
 * the middle, is named underneath. On the desktop the mouse reaches the page
 * only through the shell's forwarded events; in the launcher window it is
 * ordinary mouse input. Both feed the same drag.
 */
const appLayer = document.getElementById('apps')
let nodes = []
let snapshot = { orbit: [], all: [] }
let hovered = null
const SURFACE = 1.1
const glyph = (name) => `<div class="glyph">${escapeHtml((name.match(/[A-Za-z0-9]/) || ['?'])[0].toUpperCase())}</div>`
const iconHtml = (a) => (a.icon ? `<img src="data:image/png;base64,${a.icon}" alt="">` : glyph(a.name))

const focusEl = document.createElement('div')
focusEl.id = 'app-focus'
document.body.appendChild(focusEl)

function buildNodes() {
  appLayer.innerHTML = ''
  const list = snapshot.all
  const n = list.length
  nodes = list.map((a, i) => {
    const el = document.createElement('div')
    el.className = 'app'
    el.innerHTML = iconHtml(a)
    appLayer.appendChild(el)
    const y = (1 - 2 * (i + 0.5) / n) * 0.9
    const r = Math.sqrt(1 - y * y)
    const phi = i * 2.399963
    return { app: a, el, pos: new THREE.Vector3(Math.cos(phi) * r, y, Math.sin(phi) * r).multiplyScalar(SURFACE), x: -1e4, y: -1e4, size: 0, hidden: true }
  })
}

const v3 = new THREE.Vector3()
const nrm = new THREE.Vector3()
const viewDir = new THREE.Vector3()
let named = null
function placeApps() {
  if (!nodes.length) return
  const w = window.innerWidth
  const h = window.innerHeight
  const centre = new THREE.Vector3(0, 0, 0).project(camera)
  const cx = (centre.x * 0.5 + 0.5) * w
  const cy = (-centre.y * 0.5 + 0.5) * h
  let nearest = null
  let nearestD = Infinity
  for (const n of nodes) {
    v3.copy(n.pos).applyMatrix4(globe.matrixWorld)
    nrm.copy(v3).normalize()
    viewDir.copy(camera.position).sub(v3).normalize()
    const facing = nrm.dot(viewDir)
    n.hidden = facing < 0.12
    if (n.hidden) {
      if (n.shown !== false) { n.el.style.visibility = 'hidden'; n.shown = false }
      continue
    }
    if (n.shown !== true) { n.el.style.visibility = 'visible'; n.shown = true }
    const p = v3.project(camera)
    n.x = (p.x * 0.5 + 0.5) * w
    n.y = (-p.y * 0.5 + 0.5) * h
    const scale = 0.45 + facing * 0.6
    n.size = 26 * scale
    n.el.style.transform = `translate3d(${n.x.toFixed(1)}px, ${n.y.toFixed(1)}px, 0) scale(${scale.toFixed(3)})`
    n.el.style.opacity = Math.min(1, 0.25 + facing).toFixed(2)
    n.el.style.zIndex = String(Math.round(facing * 100) + (n === hovered ? 200 : 0))
    n.el.style.pointerEvents = 'none'
    const d = Math.hypot(n.x - cx, n.y - cy)
    if (d < nearestD) { nearestD = d; nearest = n }
  }
  const show = hovered && !hovered.hidden ? hovered : nearest
  if (show !== named) {
    named = show
    focusEl.textContent = show ? show.app.name : ''
    focusEl.style.left = `${cx}px`
  }
  focusEl.style.top = `${cy + (R * 1.32) * (h / 2) / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) / camera.position.length() + 26}px`
}

function hitTest(x, y) {
  let best = null
  for (const n of nodes) {
    if (n.hidden) continue
    const d = Math.hypot(n.x - x, n.y - y)
    if (d < n.size + 6 && (!best || d < best.d)) best = { n, d }
  }
  return best?.n ?? null
}

function setHot(node) {
  if (hovered === node) return
  hovered?.el.classList.remove('hot')
  hovered = node
  node?.el.classList.add('hot')
}

function open(node) {
  node.el.classList.remove('launching')
  void node.el.offsetWidth
  node.el.classList.add('launching')
  window.minoWallpaper?.launch(node.app.key)
}

// -- dragging the globe ----------------------------------------------------------
const spin = { yaw: 0, pitch: 0, vel: 0, dragging: false }
let press = null
let lastTouch = 0
let autoYaw = 0

function pointerDown(x, y) {
  press = { x, y, lx: x, ly: y, lt: performance.now(), moved: false }
  spin.vel = 0
}
function pointerMove(x, y) {
  if (!press) {
    setHot(hitTest(x, y))
    return
  }
  if (!press.moved && Math.hypot(x - press.x, y - press.y) > 6) {
    press.moved = true
    spin.dragging = true
    setHot(null)
  }
  if (!press.moved) return
  const now = performance.now()
  const dx = x - press.lx
  const dy = y - press.ly
  spin.yaw += dx * 0.005
  spin.pitch = THREE.MathUtils.clamp(spin.pitch + dy * 0.003, -0.7, 0.7)
  spin.vel = ((dx * 0.005) / Math.max(8, now - press.lt)) * 40
  press.lx = x
  press.ly = y
  press.lt = now
}
function pointerUp(x, y) {
  if (press && !press.moved) {
    const node = hitTest(x, y)
    if (node) open(node)
  }
  press = null
  spin.dragging = false
  lastTouch = performance.now()
}

// The wallpaper never gets the mouse itself; the shell forwards what happens
// over the bare desktop, in this page's pixels.
window.minoWallpaper?.onPointer(({ type, x, y }) => {
  if (type === 'down') pointerDown(x, y)
  else if (type === 'move') pointerMove(x, y)
  else if (type === 'up') pointerUp(x, y)
})
if (LAUNCHER) {
  window.addEventListener('mousedown', (e) => {
    if (e.button === 0 && !e.target.closest('#search')) pointerDown(e.clientX, e.clientY)
  })
  window.addEventListener('mousemove', (e) => pointerMove(e.clientX, e.clientY))
  window.addEventListener('mouseup', (e) => { if (e.button === 0) pointerUp(e.clientX, e.clientY) })
  window.addEventListener('contextmenu', (e) => {
    const node = hitTest(e.clientX, e.clientY)
    if (node) { e.preventDefault(); window.minoWallpaper?.favourite(node.app.key) }
  })
}
// Scroll to zoom, in the launcher (the desktop's wheel belongs to Explorer).
let zoom = null
if (LAUNCHER) {
  window.addEventListener('wheel', (e) => {
    if (e.target.closest('#search')) return
    zoom = THREE.MathUtils.clamp((zoom ?? camera.position.length()) * (e.deltaY > 0 ? 1.08 : 0.92), 3.2, 12)
  }, { passive: true })
}

/** Called every frame: inertia, idle spin, and the zoom easing. */
function applySpin() {
  if (!spin.dragging) {
    spin.yaw += spin.vel
    spin.vel *= 0.94
    if (Math.abs(spin.vel) < 0.0003) spin.vel = 0
    spin.pitch *= 0.99
  }
  if (!spin.dragging && !press && performance.now() - lastTouch > 4000) autoYaw += 0.0019
  globe.rotation.y = startAngle + autoYaw + spin.yaw
  world.rotation.x = spin.pitch
  if (zoom) camera.position.setLength(camera.position.length() + (zoom - camera.position.length()) * 0.2)
}

function applyApps(s) {
  snapshot = s || { orbit: [], all: [] }
  buildNodes()
  if (LAUNCHER) renderResults()
}
window.minoWallpaper?.onApps(applyApps)
window.minoWallpaper?.apps().then(applyApps)

// -- launcher search -------------------------------------------------------------

const q = document.getElementById('q')
const results = document.getElementById('results')
let selected = 0
let matches = []

function renderResults() {
  const term = q.value.trim().toLowerCase()
  if (!term) {
    results.innerHTML = ''
    matches = []
    return
  }
  matches = snapshot.all
    .filter((a) => a.name.toLowerCase().includes(term))
    .sort((a, b) => (b.name.toLowerCase().startsWith(term) - a.name.toLowerCase().startsWith(term)) || a.name.localeCompare(b.name))
    .slice(0, 18)
  selected = Math.min(selected, Math.max(0, matches.length - 1))
  results.innerHTML = matches
    .map((a, i) => `<button data-i="${i}" class="${i === selected ? 'sel' : ''}" title="${escapeHtml(a.name)}">${iconHtml(a)}<span>${a.fav ? '&#9733; ' : ''}${escapeHtml(a.name)}</span></button>`)
    .join('')
}

if (LAUNCHER) {
  q.addEventListener('input', () => { selected = 0; renderResults() })
  results.addEventListener('click', (e) => {
    const b = e.target.closest('button')
    if (b) window.minoWallpaper?.launch(matches[Number(b.dataset.i)].key)
  })
  results.addEventListener('contextmenu', (e) => {
    const b = e.target.closest('button')
    if (!b) return
    e.preventDefault()
    window.minoWallpaper?.favourite(matches[Number(b.dataset.i)].key)
  })
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (q.value) { q.value = ''; renderResults() } else window.minoWallpaper?.hide()
    } else if (e.key === 'Enter' && matches[selected]) {
      window.minoWallpaper?.launch(matches[selected].key)
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      selected = Math.min(matches.length - 1, selected + 1); renderResults(); e.preventDefault()
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      selected = Math.max(0, selected - 1); renderResults(); e.preventDefault()
    } else if (document.activeElement !== q && e.key.length === 1) {
      q.focus()
    }
  })
  // Clicking empty space closes it, like any launcher.
  document.addEventListener('mousedown', (e) => {
    if (!e.target.closest('.app, #search')) window.minoWallpaper?.hide()
  })
  window.minoWallpaper?.onState((s) => {
    if (s.opened) { q.value = ''; renderResults(); setTimeout(() => q.focus(), 30) }
  })
}

// -- HUD ----------------------------------------------------------------------

const $ = (id) => document.getElementById(id)
function tickClock() {
  const d = new Date()
  $('time').firstChild.nodeValue = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
  $('sec').textContent = String(d.getSeconds()).padStart(2, '0')
  $('date').textContent = d.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
  const h = d.getHours()
  $('greet').textContent = h < 5 ? 'Working late, sir.' : h < 12 ? 'Good morning, sir.' : h < 17 ? 'Good afternoon, sir.' : 'Good evening, sir.'
}
setInterval(tickClock, 1000)
tickClock()

function bar(id, pct) {
  const el = $(id)
  el.querySelector('i').style.width = `${Math.max(0, Math.min(100, pct))}%`
  el.classList.toggle('warn', pct >= 70 && pct < 90)
  el.classList.toggle('hot', pct >= 90)
}
function dot(id, state) {
  $(id).className = `dot ${state === true ? 'on' : state === false ? 'off' : ''}`
}
const fmtUptime = (s) => {
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  return `${d ? d + 'D ' : ''}${String(h).padStart(2, '0')}H ${String(m).padStart(2, '0')}M`
}
const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])

window.minoWallpaper?.onState((s) => {
  if ('visible' in s) {
    visible = s.visible
    document.body.classList.toggle('paused', !visible)
  }
  if (s.host) $('host').textContent = s.host
  if (s.cpu != null) { $('cpu').textContent = `${s.cpu}%`; bar('cpuBar', s.cpu) }
  if (s.mem != null) { $('mem').textContent = `${s.mem}%`; bar('memBar', s.mem) }
  if (s.disk != null) { $('disk').textContent = `${s.disk}%`; bar('diskBar', s.disk) }
  if (s.uptime != null) $('uptime').textContent = fmtUptime(s.uptime)
  if (s.brain) { $('brain').textContent = s.brain.toUpperCase(); dot('brainDot', /online/.test(s.brain) ? true : /offline|fail|lost/.test(s.brain) ? false : null) }
  if (s.voice) { $('voice').textContent = s.voice.toUpperCase(); dot('voiceDot', s.voice !== 'system') }
  if (s.phone !== undefined) { $('phone').textContent = s.phone ? s.phone.toUpperCase() : 'NOT PAIRED'; dot('phoneDot', Boolean(s.phone)) }
  if (s.net) { $('net').textContent = s.net.toUpperCase(); dot('netDot', s.net !== 'offline') }
  if (s.activity) {
    $('log').innerHTML = s.activity.slice(-6).map((a) => `<div class="${a.kind}">${a.kind === 'you' ? '&gt; ' : a.kind === 'task' ? '&#9670; ' : '&lt; '}${escapeHtml(a.text)}</div>`).join('')
  }
})

// A slow telemetry ticker for texture: real numbers where there are some.
setInterval(() => {
  const hex = () => Math.floor(Math.random() * 0xffff).toString(16).toUpperCase().padStart(4, '0')
  $('ticker').innerHTML =
    `ORBIT <b>${orbits.map((o) => ((o.angle * 57.3) % 360).toFixed(0).padStart(3, '0')).join('·')}</b><br>` +
    `UPLINK <b>${hex()}-${hex()}</b> · ARCS <b>${String(arcs.length).padStart(2, '0')}</b><br>` +
    `GRID <b>${zone.toUpperCase()}</b>`
}, 1200)
