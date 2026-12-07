/**
 * One face at a time.
 *
 * Every open page is a complete MINO: its own microphone loop, its own speaker,
 * its own socket to the bridge. Two windows therefore do not merely look wrong,
 * they both hear the wake word and both say the answer, on top of each other,
 * and both race to send the same question to the brain. Launching the desktop
 * shortcut twice is enough to get there, and once it has happened the symptom is
 * a voice conflict with nothing in either page's own code to explain it.
 *
 * So the pages elect one of themselves. Newest wins, which is what a person
 * expects: the window they have just opened is the one they are looking at. The
 * others stand down — microphone stopped, speaker silent — and take over again
 * if the leader goes away, so closing the front window does not leave MINO deaf.
 *
 * BroadcastChannel rather than localStorage: it delivers to every other page on
 * this origin without a storage event race, and a heartbeat over it is what makes
 * a closed or crashed leader detectable at all.
 */

type Peer = { stamp: number; nonce: number; heard: number }

const CHANNEL = 'mino.face'

/** How often a page announces itself. */
const BEAT_MS = 1200
/** A leader silent for this long is gone, and the next page takes over. */
const LOST_MS = 4000

/**
 * Claim a place in the election. `onLeaderChange` fires only when this page's
 * own standing changes. Returns the teardown.
 */
export function claimFace(onLeaderChange: (leader: boolean) => void): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {}

  // A timestamp is the whole of the "newest wins" rule; the nonce separates two
  // pages that opened inside the same millisecond.
  const stamp = Date.now()
  const nonce = Math.floor(Math.random() * 1e9)
  const peers = new Map<string, Peer>()
  const channel = new BroadcastChannel(CHANNEL)
  let leading = true
  let timer: ReturnType<typeof setInterval> | null = null

  const evaluate = () => {
    const now = Date.now()
    for (const [key, p] of peers) if (now - p.heard > LOST_MS) peers.delete(key)

    let best = { stamp, nonce }
    for (const p of peers.values()) {
      if (p.stamp > best.stamp || (p.stamp === best.stamp && p.nonce > best.nonce)) {
        best = { stamp: p.stamp, nonce: p.nonce }
      }
    }

    const leader = best.stamp === stamp && best.nonce === nonce
    if (leader !== leading) {
      leading = leader
      onLeaderChange(leader)
    }
  }

  const beat = () => {
    try {
      channel.postMessage({ stamp, nonce })
    } catch {
      /* a closed channel means this page is going away anyway */
    }
  }

  channel.onmessage = (e: MessageEvent) => {
    const msg = (e.data ?? {}) as {
      stamp?: number
      nonce?: number
      gone?: { stamp: number; nonce: number }
    }
    if (msg.gone) {
      peers.delete(`${msg.gone.stamp}:${msg.gone.nonce}`)
      evaluate()
      return
    }
    if (typeof msg.stamp !== 'number' || typeof msg.nonce !== 'number') return
    peers.set(`${msg.stamp}:${msg.nonce}`, {
      stamp: msg.stamp,
      nonce: msg.nonce,
      heard: Date.now(),
    })
    evaluate()
  }

  // Announced at once rather than waiting for the first tick: the pages already
  // open should stand down the moment this window exists, not 1.2s later.
  beat()
  timer = setInterval(() => {
    beat()
    evaluate()
  }, BEAT_MS)

  const leave = () => {
    try {
      channel.postMessage({ gone: { stamp, nonce } })
    } catch {
      /* nothing left to say it to */
    }
  }
  window.addEventListener('pagehide', leave)

  return () => {
    if (timer) clearInterval(timer)
    timer = null
    window.removeEventListener('pagehide', leave)
    leave()
    channel.close()
  }
}
