import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import tailwindcss from '@tailwindcss/vite'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

/** Injects the exact list of built dist/ files into dist/sw.js so Offline Mode works immediately on first load. */
function pwaPrecache() {
  let outDir = 'dist'
  return {
    name: 'localdoc-pwa-precache',
    apply: 'build',
    configResolved(cfg) {
      outDir = path.resolve(cfg.root, cfg.build.outDir)
    },
    closeBundle() {
      const swPath = path.join(outDir, 'sw.js')
      if (!fs.existsSync(swPath)) return
      const urls = ['./']
      const walk = (dir, rel = '') => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const r = rel ? `${rel}/${entry.name}` : entry.name
          if (entry.isDirectory()) walk(path.join(dir, entry.name), r)
          else if (entry.name !== 'sw.js' && entry.name !== '.htaccess') urls.push(`./${r}`)
        }
      }
      walk(outDir)
      urls.sort()
      const hash = crypto.createHash('sha1').update(urls.join('\n')).digest('hex').slice(0, 8)
      const sw = fs
        .readFileSync(swPath, 'utf8')
        .replace('__LOCALDOC_CACHE__', `localdoc-${hash}`)
        .replace('/*__LOCALDOC_PRECACHE__*/[]', JSON.stringify(urls, null, 2))
      fs.writeFileSync(swPath, sw)
    },
  }
}

export default defineConfig({
  plugins: [vue(), tailwindcss(), pwaPrecache()],
  base: './',
  worker: { format: 'es' },
  build: { target: 'es2022', chunkSizeWarningLimit: 1500 },
})
