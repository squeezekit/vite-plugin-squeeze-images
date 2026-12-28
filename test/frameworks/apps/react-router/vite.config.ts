import { reactRouter } from '@react-router/dev/vite'
import { defineConfig } from 'vite'
import { plugins } from '../../plugins.ts'

export default defineConfig({
  plugins: [reactRouter(), plugins()],
})
