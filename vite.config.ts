import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { networkInterfaces } from 'node:os'

/**
 * Every non-loopback IPv4 address on this machine.
 *
 * Vite refuses a request whose Host header is neither localhost nor an address
 * it was told about. The phone reaches this server by the machine's LAN
 * address, which the router can re-lease at any time, so the list is read here
 * rather than pinned in a config. Naming only the live addresses keeps the
 * check doing its job — a name that resolves to this machine from outside the
 * network is still refused.
 */
const lanAddresses = Object.values(networkInterfaces())
  .flat()
  .filter((i) => i && i.family === 'IPv4' && !i.internal)
  .map((i) => i!.address)

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    // Honour PORT so a second instance can run alongside the first. The bridge
    // only accepts sockets from localhost:5173-5199, so stay inside that range
    // or set JARVIS_ALLOWED_ORIGINS to match.
    port: Number(process.env.PORT) || 5173,
    // The phone is not this machine, so this cannot be loopback-only.
    host: true,
    allowedHosts: ['localhost', ...lanAddresses],
    watch: {
      /**
       * `.mino` holds the MINO Chrome profile and the bridge's working files,
       * and it is inside the project. Vite watches the project, so it walks in
       * there — and Chrome holds its cookie and cache files open, which makes
       * the watcher throw EBUSY and takes the whole dev server down with it.
       * The symptom is the interface dying a minute or two after MINO opens a
       * browser, with a stack trace about `Cookies`, which reads as unrelated.
       * Nothing in that directory is source.
       */
      ignored: ['**/.mino/**'],
    },
    proxy: {
      /**
       * The bridge, by way of this server.
       *
       * A page served over TLS cannot open a plain ws:// socket — the browser
       * blocks it as mixed content — and the phone's face has to be served over
       * TLS or the microphone is never granted. So the phone addresses the
       * bridge as its own origin, and something must forward /mino-bridge to
       * 8787. That is bridge/face-tls.mjs on the TLS port; this rule is the
       * same door for a bare-http visit from another device, so a phone that
       * has not accepted the certificate yet still has a working interface.
       */
      '/mino-bridge': {
        target: 'http://127.0.0.1:8787',
        ws: true,
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/mino-bridge/, '') || '/',
      },
    },
  },
  optimizeDeps: {
    // kokoro-js pulls in `phonemizer`, which carries espeak-ng as inline WASM.
    // Vite's dependency pre-bundler rewrites that initialisation and the
    // language table ends up empty — the symptom is
    // `Invalid language identifier: "en". Should be one of: .` at generate()
    // time, long after the model has loaded successfully. Serving these
    // untouched fixes it.
    exclude: ['kokoro-js', 'phonemizer', '@huggingface/transformers'],
  },
})
