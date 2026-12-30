import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  // Absolute base: the app has real addresses (/stock/NABIL), and a relative
  // base would make a refresh there look for its files under /stock/. To serve
  // from a sub-path, set VITE_BASE, e.g. VITE_BASE=/repo-name/.
  base: process.env.VITE_BASE || '/',
  plugins: [react()],
  // No dev-server proxy anymore: the frontend now talks to the backend
  // over a real absolute URL (VITE_API_BASE, see .env) with the backend's
  // own CORS allowlist (see backend/src/app.js) rather than opaque
  // same-origin proxying. Set VITE_API_BASE to wherever `npm run dev` in
  // backend/ is listening.
})
