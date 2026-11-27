import { defineConfig } from 'vite'

// A fixed port: if it is busy, fail loudly instead of moving to another port,
// because the simulator script points at this exact URL.
export default defineConfig({
  server: { host: true, port: 5180, strictPort: true },
  build: { target: 'esnext' },
})
