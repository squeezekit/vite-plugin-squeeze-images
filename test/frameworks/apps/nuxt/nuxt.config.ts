import { plugins } from '../../plugins.ts'

export default defineNuxtConfig({
  compatibilityDate: '2026-12-01',
  telemetry: false,
  css: ['~/assets/main.css'],
  nitro: { prerender: { routes: ['/'] } },
  vite: { plugins: [plugins()] },
})
