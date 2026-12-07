/* MINO phone home screen: the PC wallpaper's globe, portrait, with the
 * phone's apps orbiting it. Android supplies apps/launch/status through
 * window.MinoHome (HomeActivity.java). */
(function () {
  'use strict'
  const THREE = window.THREE
  const native = window.MinoHome || null
  const $ = (id) => document.getElementById(id)

  // -- scene ------------------------------------------------------------------
  const canvas = $('globe')
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'low-power' })
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1))
  renderer.setClearColor(0x01050a, 1)
  const scene = new THREE.Scene()
  const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 100)
  camera.position.set(0, 0.25, 7.2)
  const world = new THREE.Group()
  world.rotation.z = THREE.MathUtils.degToRad(-23.4)
  scene.add(world)
  const globe = new THREE.Group()
  world.add(globe)
  const R = 1
  const CYAN = new THREE.Color(0x5fe3ff)
  const ICE = new THREE.Color(0xd8f8ff)
  const AMBER = new THREE.Color(0xffb547)

  function latLon(lat, lon, r) {
    const phi = THREE.MathUtils.degToRad(90 - lat)
    const theta = THREE.MathUtils.degToRad(lon + 180)
    return new THREE.Vector3(-r * Math.sin(phi) * Math.cos(theta), r * Math.cos(phi), r * Math.sin(phi) * Math.sin(theta))
  }

  globe.add(new THREE.Mesh(new THREE.SphereGeometry(R * 0.985, 48, 48), new THREE.MeshBasicMaterial({ color: 0x03121c })))
  const fresnel = (inside, power, strength, alpha) => new THREE.ShaderMaterial({
    side: inside ? THREE.BackSide : THREE.FrontSide, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    uniforms: { color: { value: CYAN } },
    vertexShader: 'varying vec3 vN; varying vec3 vV; void main(){ vec4 mv = modelViewMatrix*vec4(position,1.); vN = normalize(normalMatrix*normal); vV = normalize(-mv.xyz); gl_Position = projectionMatrix*mv; }',
    fragmentShader: inside
      ? 'uniform vec3 color; varying vec3 vN; varying vec3 vV; void main(){ float i = pow(clamp(-dot(vN, vV) / 0.47, 0., 1.), 2.2); gl_FragColor = vec4(color * i * 0.6, 1.); }'
      : 'uniform vec3 color; varying vec3 vN; varying vec3 vV; void main(){ float f = pow(1. - max(dot(vN, vV), 0.), ' + power + '); gl_FragColor = vec4(color, f * ' + alpha + '); }',
  })
  scene.add(new THREE.Mesh(new THREE.SphereGeometry(R * 1.13, 48, 48), fresnel(true)))
  globe.add(new THREE.Mesh(new THREE.SphereGeometry(R * 1.001, 48, 48), fresnel(false, '3.2', 0, '.4')))

  // Graticule
  {
    const pts = []
    for (let lat = -60; lat <= 60; lat += 30) for (let lon = -180; lon < 180; lon += 4) pts.push(latLon(lat, lon, 1.002), latLon(lat, lon + 4, 1.002))
    for (let lon = -180; lon < 180; lon += 30) for (let lat = -84; lat < 84; lat += 4) pts.push(latLon(lat, lon, 1.002), latLon(lat + 4, lon, 1.002))
    globe.add(new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(pts),
      new THREE.LineBasicMaterial({ color: CYAN, transparent: true, opacity: 0.07, depthWrite: false })))
  }

  // Continents as dots
  const dotMat = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    uniforms: { time: { value: 0 }, colorA: { value: CYAN }, colorB: { value: ICE }, scale: { value: 1 } },
    vertexShader: 'attribute float seed; uniform float time; uniform float scale; varying float vA; varying float vMix;' +
      'void main(){ vec4 mv = modelViewMatrix*vec4(position,1.); vec3 n = normalize(normalMatrix*normalize(position));' +
      'float facing = dot(n, normalize(-mv.xyz)); vA = smoothstep(-0.05, 0.3, facing) * (0.75 + 0.25*sin(time*1.7 + seed*40.));' +
      'vMix = step(0.985, fract(seed*7.3 + time*0.03)); gl_PointSize = (3.4 + 2.0*vMix) * scale * (6.4 / -mv.z); gl_Position = projectionMatrix*mv; }',
    fragmentShader: 'uniform vec3 colorA; uniform vec3 colorB; varying float vA; varying float vMix;' +
      'void main(){ float d = length(gl_PointCoord - .5); if (d > .5) discard; gl_FragColor = vec4(mix(colorA, colorB, vMix)*1.15, smoothstep(.5,.05,d)*vA); }',
  })
  const LAND = window.LAND || []
  {
    const pos = new Float32Array(LAND.length * 3)
    const seed = new Float32Array(LAND.length)
    LAND.forEach(function (p, i) { latLon(p[0], p[1], 1.004).toArray(pos, i * 3); seed[i] = Math.random() })
    const g = new THREE.BufferGeometry()
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3))
    g.setAttribute('seed', new THREE.BufferAttribute(seed, 1))
    globe.add(new THREE.Points(g, dotMat))
  }

  // Home beacon: Nairobi / Dar es Salaam by time zone
  const ZONES = { 'Africa/Nairobi': [-1.29, 36.82], 'Africa/Dar_es_Salaam': [-6.79, 39.21], 'Africa/Kampala': [0.35, 32.58], 'Africa/Kigali': [-1.95, 30.06], 'Europe/London': [51.5, -0.12], 'America/New_York': [40.71, -74] }
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const homeLL = ZONES[zone] || ZONES['Africa/Nairobi']
  const home = latLon(homeLL[0], homeLL[1], 1.01)
  const beacon = new THREE.Group()
  beacon.position.copy(home)
  beacon.lookAt(home.clone().multiplyScalar(2))
  for (let i = 0; i < 3; i++) {
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.022, 0.03, 40),
      new THREE.MeshBasicMaterial({ color: AMBER, transparent: true, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending }))
    ring.userData.phase = i / 3
    beacon.add(ring)
  }
  beacon.add(new THREE.Mesh(new THREE.CircleGeometry(0.014, 20), new THREE.MeshBasicMaterial({ color: AMBER })))
  globe.add(beacon)
  const startAngle = -Math.atan2(home.x, home.z)

  // Orbit rings
  const orbitRings = []
  ;[[1.5, 74, 20, 0.25, CYAN], [1.75, 100, -30, 0.16, AMBER]].forEach(function (o) {
    const grp = new THREE.Group()
    grp.rotation.set(THREE.MathUtils.degToRad(o[1]), THREE.MathUtils.degToRad(o[2]), 0)
    const ring = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(new THREE.EllipseCurve(0, 0, o[0], o[0]).getPoints(160).map(function (p) { return new THREE.Vector3(p.x, p.y, 0) })),
      new THREE.LineDashedMaterial({ color: o[4], transparent: true, opacity: o[3], dashSize: 0.04, gapSize: 0.025, depthWrite: false }))
    ring.computeLineDistances()
    grp.add(ring)
    world.add(grp)
    orbitRings.push(grp)
  })

  // Data arcs
  const arcs = []
  function spawnArc(t) {
    if (LAND.length < 2) return
    const pick = function () { return LAND[(Math.random() * LAND.length) | 0] }
    const a0 = Math.random() < 0.5 ? homeLL : pick()
    const b0 = pick()
    const a = latLon(a0[0], a0[1], 1.005)
    const b = latLon(b0[0], b0[1], 1.005)
    const dist = a.distanceTo(b)
    if (dist < 0.25) return
    const mid = a.clone().add(b).multiplyScalar(0.5).normalize().multiplyScalar(1 + dist * 0.42)
    const pts = new THREE.QuadraticBezierCurve3(a, mid, b).getPoints(48)
    const g = new THREE.BufferGeometry().setFromPoints(pts)
    g.setAttribute('t', new THREE.BufferAttribute(Float32Array.from(pts, function (_, i) { return i / 48 }), 1))
    const line = new THREE.Line(g, new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      uniforms: { head: { value: 0 }, color: { value: Math.random() < 0.25 ? AMBER : CYAN } },
      vertexShader: 'attribute float t; varying float vT; void main(){ vT = t; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.); }',
      fragmentShader: 'uniform float head; uniform vec3 color; varying float vT; void main(){ float a = smoothstep(head-.35, head, vT)*step(vT, head); gl_FragColor = vec4(color, a); }',
    }))
    line.userData = { born: t, life: 2.6 + Math.random() * 1.2 }
    globe.add(line)
    arcs.push(line)
  }

  // Stars
  {
    const n = 900
    const pos = new Float32Array(n * 3)
    for (let i = 0; i < n; i++) new THREE.Vector3().randomDirection().multiplyScalar(18 + Math.random() * 30).toArray(pos, i * 3)
    const g = new THREE.BufferGeometry()
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3))
    scene.add(new THREE.Points(g, new THREE.PointsMaterial({ color: 0x9fdcff, size: 0.07, transparent: true, opacity: 0.5, depthWrite: false })))
  }

  function layout() {
    const w = window.innerWidth
    const h = window.innerHeight
    renderer.setSize(w, h, false)
    camera.aspect = w / h
    // Portrait: push the globe a little below centre, under the clock.
    camera.setViewOffset(w, h, 0, -h * 0.03, w, h)
    camera.updateProjectionMatrix()
    dotMat.uniforms.scale.value = Math.min(2, window.devicePixelRatio || 1)
  }
  window.addEventListener('resize', layout)
  layout()

  // -- every app on the globe ----------------------------------------------------
  // Each app is pinned to a point on the planet's surface (spread evenly with
  // a Fibonacci spiral) and turns with it, so spinning the globe brings any
  // app round to the front. Only the facing side is tappable; the one nearest
  // the middle is named underneath.
  let all = []
  const layer = $('apps')
  let nodes = []
  const SURFACE = 1.1

  function escapeHtml(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] }) }

  function launch(a) { if (native) native.launch(a.pkg, a.cls) }

  function buildNodes() {
    layer.innerHTML = ''
    const n = all.length
    nodes = all.map(function (a, i) {
      const el = document.createElement('div')
      el.className = 'app'
      el.innerHTML = '<div class="ring"><img src="' + a.icon + '" alt=""></div>'
      layer.appendChild(el)
      bindPress(el, function () { launch(a) }, function () { toast(a.label) })
      // Fibonacci sphere, kept off the very poles so nothing hides there.
      const y = (1 - 2 * (i + 0.5) / n) * 0.9
      const r = Math.sqrt(1 - y * y)
      const phi = i * 2.399963
      return { app: a, el: el, pos: new THREE.Vector3(Math.cos(phi) * r, y, Math.sin(phi) * r).multiplyScalar(SURFACE) }
    })
  }

  // A press is a tap only if the finger did not travel: a drag that starts on
  // an icon spins the globe instead of opening the app.
  function bindPress(el, onTap, onHold) {
    let timer = 0
    let fired = false
    let moved = false
    let sx = 0
    let sy = 0
    el.addEventListener('touchstart', function (e) {
      fired = false
      moved = false
      sx = e.touches[0].clientX
      sy = e.touches[0].clientY
      el.classList.add('press')
      timer = setTimeout(function () { if (!moved) { fired = true; onHold() } }, 550)
    }, { passive: true })
    el.addEventListener('touchmove', function (e) {
      if (Math.hypot(e.touches[0].clientX - sx, e.touches[0].clientY - sy) > 10) {
        moved = true
        clearTimeout(timer)
        el.classList.remove('press')
      }
    }, { passive: true })
    const end = function () { clearTimeout(timer); el.classList.remove('press') }
    el.addEventListener('touchend', function (e) { end(); if (!fired && !moved) { e.preventDefault(); onTap() } })
    el.addEventListener('touchcancel', function () { moved = true; end() })
    el.addEventListener('click', function () { if (!('ontouchstart' in window)) onTap() })
  }

  const v = new THREE.Vector3()
  const normal = new THREE.Vector3()
  const view = new THREE.Vector3()
  const focusEl = $('focus')
  let focused = null
  function placeApps() {
    const w = window.innerWidth
    const h = window.innerHeight
    const centre = new THREE.Vector3(0, 0, 0).project(camera)
    const cx = (centre.x * 0.5 + 0.5) * w
    const cy = (-centre.y * 0.5 + 0.5) * h
    let best = null
    let bestD = Infinity
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]
      v.copy(n.pos).applyMatrix4(globe.matrixWorld)
      normal.copy(v).normalize()
      view.copy(camera.position).sub(v).normalize()
      const facing = normal.dot(view)
      if (facing < 0.12) {
        if (n.shown !== false) { n.el.style.visibility = 'hidden'; n.shown = false }
        continue
      }
      if (n.shown !== true) { n.el.style.visibility = 'visible'; n.shown = true }
      const p = v.project(camera)
      const x = (p.x * 0.5 + 0.5) * w
      const y = (-p.y * 0.5 + 0.5) * h
      const s = 0.42 + facing * 0.55
      n.el.style.transform = 'translate3d(' + x.toFixed(1) + 'px,' + y.toFixed(1) + 'px,0) scale(' + s.toFixed(3) + ')'
      n.el.style.opacity = Math.min(1, 0.25 + facing).toFixed(2)
      n.el.style.zIndex = String(Math.round(facing * 100))
      const d = Math.hypot(x - cx, y - cy)
      if (d < bestD) { bestD = d; best = n }
    }
    if (best !== focused) {
      if (focused) focused.el.classList.remove('focus')
      focused = best
      if (focused) focused.el.classList.add('focus')
      focusEl.textContent = focused ? focused.app.label : ''
    }
  }

  // Kept for the drawer's star marks; the globe now carries every app.
  const favs = null
  function orbitApps() { return [] }
  function toggleFav(a) { toast(a.label) }

  // -- drawer -------------------------------------------------------------------
  const drawer = $('drawer')
  const q = $('q')
  const grid = $('grid')
  function renderGrid() {
    const term = q.value.trim().toLowerCase()
    const keys = favs || orbitApps().map(function (x) { return x.pkg })
    const list = all.filter(function (a) { return !term || a.label.toLowerCase().indexOf(term) >= 0 })
    grid.innerHTML = ''
    list.forEach(function (a) {
      const el = document.createElement('div')
      el.className = 'cell' + (keys.indexOf(a.pkg) >= 0 ? ' fav' : '')
      el.innerHTML = '<img src="' + a.icon + '" alt=""><span>' + escapeHtml(a.label) + '</span>'
      bindPress(el, function () { launch(a); closeDrawer() }, function () { toggleFav(a) })
      grid.appendChild(el)
    })
  }
  function openDrawer() { drawer.classList.add('open'); q.value = ''; renderGrid() }
  function closeDrawer() { drawer.classList.remove('open'); q.blur() }
  q.addEventListener('input', renderGrid)
  q.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { const first = all.find(function (a) { return a.label.toLowerCase().indexOf(q.value.trim().toLowerCase()) >= 0 }); if (first) { launch(first); closeDrawer() } }
  })
  $('all').addEventListener('click', openDrawer)
  $('talk').addEventListener('click', function () { if (native) native.talk() })
  $('settings').addEventListener('click', function () { if (native) native.openSettings() })
  // Wake MINO on the PC: the answer comes back through window.onPcWake.
  $('pc').addEventListener('click', function () {
    toast('Waking MINO on your PC…')
    if (native) native.wakePc()
  })
  window.onPcWake = function (msg) { toast(msg) }
  // -- touch: spin, tilt and pinch the globe; swipe up for the drawer --------
  // One finger dragging sideways spins the planet (and it coasts on after
  // you let go); dragging up/down tilts it, except a quick flick up from the
  // lower half, which opens ALL APPS like a normal launcher. Two fingers zoom.
  const spin = { yaw: 0, pitch: 0, vel: 0, zoom: 7.2, dragging: false }
  let lastTouch = 0
  let autoYaw = 0
  let touch0 = null
  let pinch0 = null
  const onControl = function (el) { return el && el.closest && el.closest('.dock, #drawer, button, input') }
  document.addEventListener('touchstart', function (e) {
    if (drawer.classList.contains('open') || onControl(e.target)) { touch0 = null; return }
    if (e.touches.length === 2) {
      pinch0 = { d: Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY), z: spin.zoom }
      touch0 = null
      return
    }
    const t = e.touches[0]
    touch0 = { x: t.clientX, y: t.clientY, lx: t.clientX, ly: t.clientY, lt: performance.now(), startY: t.clientY, time: performance.now(), mode: null }
    spin.vel = 0
  }, { passive: true })
  document.addEventListener('touchmove', function (e) {
    if (pinch0 && e.touches.length === 2) {
      const d = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY)
      spin.zoom = THREE.MathUtils.clamp(pinch0.z * pinch0.d / Math.max(20, d), 4.6, 13)
      return
    }
    if (!touch0) return
    const t = e.touches[0]
    const dx = t.clientX - touch0.lx
    const dy = t.clientY - touch0.ly
    if (!touch0.mode) {
      const ax = Math.abs(t.clientX - touch0.x)
      const ay = Math.abs(t.clientY - touch0.y)
      if (ax < 8 && ay < 8) return
      touch0.mode = 'drag'
      spin.dragging = true
    }
    const now = performance.now()
    const k = 0.006
    spin.yaw += dx * k
    spin.pitch = THREE.MathUtils.clamp(spin.pitch + dy * k * 0.6, -0.8, 0.8)
    spin.vel = (dx * k) / Math.max(8, now - touch0.lt) * 16
    touch0.lx = t.clientX
    touch0.ly = t.clientY
    touch0.lt = now
  }, { passive: true })
  document.addEventListener('touchend', function (e) {
    if (pinch0 && e.touches.length < 2) { pinch0 = null; return }
    if (!touch0) return
    const t = e.changedTouches[0]
    const up = touch0.startY - t.clientY
    const quick = performance.now() - touch0.time < 350
    // A quick upward flick that started in the lower half: the app drawer.
    if (up > 120 && quick && touch0.startY > window.innerHeight * 0.5 && Math.abs(t.clientX - touch0.x) < up) openDrawer()
    spin.dragging = false
    lastTouch = performance.now()
    touch0 = null
  })
  window.onBack = closeDrawer
  window.onHomePressed = closeDrawer

  function toast(text) {
    const t = $('toast')
    t.textContent = text
    t.classList.add('show')
    clearTimeout(toast.timer)
    toast.timer = setTimeout(function () { t.classList.remove('show') }, 1600)
  }

  window.onApps = function (list) {
    all = list || []
    buildNodes()
    if (drawer.classList.contains('open')) renderGrid()
  }
  if (native) native.requestApps()

  // -- clock and status --------------------------------------------------------------
  function tick() {
    const d = new Date()
    $('time').textContent = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
    $('date').textContent = d.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' })
    const hr = d.getHours()
    $('greet').textContent = hr < 5 ? 'Working late, sir.' : hr < 12 ? 'Good morning, sir.' : hr < 17 ? 'Good afternoon, sir.' : 'Good evening, sir.'
  }
  function status() {
    if (!native) return
    try {
      const s = JSON.parse(native.status())
      const bat = $('bat')
      bat.textContent = s.battery != null ? s.battery + '%' + (s.charging ? '+' : '') : '--'
      bat.className = s.battery != null && s.battery <= 15 && !s.charging ? 'low' : ''
      $('wifi').textContent = s.wifi ? 'ON' : s.cell ? 'DATA' : 'OFF'
    } catch (e) { /* status is decoration */ }
  }
  tick(); status()
  setInterval(tick, 1000)
  setInterval(status, 15000)
  window.onHome = function () { tick(); status(); if (native) native.requestApps() }

  // -- loop --------------------------------------------------------------------------
  const clock = new THREE.Clock()
  let visible = true
  document.addEventListener('visibilitychange', function () { visible = !document.hidden })
  let lastFrame = 0
  let nextArc = 0
  function frame(now) {
    requestAnimationFrame(frame)
    if (!visible || now - lastFrame < 33) return
    lastFrame = now
    const t = clock.getElapsedTime()
    // Coast after a flick, slowing like a real spinning globe.
    if (!spin.dragging) {
      spin.yaw += spin.vel
      spin.vel *= 0.95
      if (Math.abs(spin.vel) < 0.0004) spin.vel = 0
      spin.pitch *= 0.985 // drifts back to level when left alone
    }
    // Turns slowly on its own, but holds still while you are using it and
    // for a few seconds after.
    if (!spin.dragging && performance.now() - lastTouch > 4000 && !touch0) autoYaw += 0.0017
    globe.rotation.y = startAngle + autoYaw + spin.yaw
    world.rotation.x = spin.pitch
    camera.position.z += (spin.zoom - camera.position.z) * 0.2
    camera.position.x = Math.sin(t * 0.04) * 0.3
    camera.lookAt(0, 0, 0)
    dotMat.uniforms.time.value = t
    if (t > nextArc) { spawnArc(t); nextArc = t + 0.7 + Math.random() }
    for (let i = arcs.length - 1; i >= 0; i--) {
      const arc = arcs[i]
      const k = (t - arc.userData.born) / arc.userData.life
      arc.material.uniforms.head.value = k * 1.35
      if (k >= 1) { globe.remove(arc); arc.geometry.dispose(); arc.material.dispose(); arcs.splice(i, 1) }
    }
    beacon.children.forEach(function (r) {
      if (r.userData.phase === undefined) return
      const k = (t * 0.6 + r.userData.phase) % 1
      r.scale.setScalar(1 + k * 4)
      r.material.opacity = 1 - k
    })
    placeApps()
    renderer.render(scene, camera)
  }
  requestAnimationFrame(frame)
})()
