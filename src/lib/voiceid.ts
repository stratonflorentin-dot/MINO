import { BRIDGE_HTTP_URL } from '../config'

export type VoiceVerdict = { owner: boolean | null; score?: number; enrolled?: number | 'done' }

/**
 * Voice ID, face side: decode one recorded segment to 16 kHz mono PCM and ask
 * the bridge whether it is the owner speaking. Runs in parallel with /stt, so
 * it adds no wait. Any failure resolves to null — "let it through" — because a
 * broken check must never make MINO deaf.
 */
export async function checkVoice(blob: Blob): Promise<VoiceVerdict | null> {
  try {
    // decodeAudioData resamples to the context's rate, so this yields 16 kHz.
    const ctx = new OfflineAudioContext(1, 16000, 16000)
    const audio = await ctx.decodeAudioData(await blob.arrayBuffer())
    const pcm = audio.getChannelData(0)
    const res = await fetch(`${BRIDGE_HTTP_URL}/voiceid`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: pcm.slice().buffer,
    })
    return res.ok ? ((await res.json()) as VoiceVerdict) : null
  } catch {
    return null
  }
}
