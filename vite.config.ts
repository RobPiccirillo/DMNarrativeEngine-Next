import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import packageJson from './package.json'

// Absolute, forward-slashed glob for a folder directly under the project root.
// The watcher matches absolute paths, so root-anchored globs are the only way
// to ignore `<root>/data` without also ignoring `src/data`.
const projectRoot = fileURLToPath(new URL('.', import.meta.url)).replace(/\\/g, '/').replace(/\/$/, '')
const rootGlob = (dir: string) => `${projectRoot}/${dir}/**`

// Match fileStore's process-environment semantics (relative DATA_DIR uses cwd).
// Deny both the lexical path and the filesystem-resolved alias, even when the
// final directory has not been created yet. This does not initialize persistence.
function realPrivatePath(value: string): string {
  if (fs.existsSync(value)) return fs.realpathSync.native(value)
  const parent = path.dirname(value)
  return parent === value ? value : path.join(realPrivatePath(parent), path.basename(value))
}
function privatePersistenceGuard(roots: string[]): Plugin {
  const comparable = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value
  const privatePaths = roots.flatMap(value => [path.resolve(value), realPrivatePath(path.resolve(value))]).map(comparable)
  return {
    name: 'private-persistence-guard',
    configureServer(server) {
      // Vite's public-directory middleware bypasses server.fs checks. Also
      // resolve filesystem aliases here before either static middleware runs.
      server.middlewares.use((req, res, next) => {
        let url: string
        try { url = decodeURIComponent((req.url || '/').split(/[?#]/)[0]) }
        catch { res.statusCode = 400; res.end(); return }
        const candidates = url.startsWith('/@fs/') ? [path.resolve(url.slice(5))] : [
          path.resolve(server.config.root, '.' + url),
          ...(server.config.publicDir ? [path.resolve(server.config.publicDir, '.' + url)] : []),
        ]
        const denied = candidates.some(file => {
          const resolved = comparable(realPrivatePath(file))
          return privatePaths.some(root => resolved === root || resolved.startsWith(root.endsWith(path.sep) ? root : root + path.sep))
        })
        if (denied) { res.statusCode = 403; res.end('Private persistence is not served'); return }
        next()
      })
    },
  }
}
export default defineConfig(() => {
  const privateRoot = path.resolve(process.env.DATA_DIR || path.join(projectRoot, 'data'))
  const privateGlobs = [...new Set([privateRoot, realPrivatePath(privateRoot)])]
    .map(value => value.replace(/\\/g, '/').replace(/\/$/, '').replace(/[()[\]{}!+@]/g, '\\$&') + '/**')
  return {
  plugins: [privatePersistenceGuard([path.join(projectRoot, 'data'), privateRoot]), react(), tailwindcss()],
  define: {
    __APP_VERSION__: JSON.stringify(packageJson.version),
  },
  // Use relative asset paths so index.html works when loaded via Electron's
  // loadFile() (file:// protocol). Without this, Vite emits /assets/... which
  // resolves to the filesystem root, not the dist folder.
  base: './',
  server: {
    host: process.env.HOST || '127.0.0.1',
    // The dev server serves any file under the project root, and `data/` is
    // under the project root: settings.json, apikeys.vault, embeddings.db and
    // every campaign were reachable at http://localhost:5173/data/… (with a
    // directory listing). Harmless on loopback, not under `npm run dev:lan`.
    // A user-supplied `deny` REPLACES Vite's defaults, so they are restated.
    // Anchored to the root so `src/data/` (imported by the app) stays served.
    fs: {
      deny: [
        '.env', '.env.*', '*.{crt,pem,key,p12,pfx,cer,der}', '.npmrc', '.yarnrc.yml', '**/.git/**',
        rootGlob('data'),
        ...privateGlobs,
      ],
    },
    // Non-app folders live inside the project root (planning docs, campaign
    // JSON the server writes at runtime, tool output). Editing anything in
    // them would otherwise trigger a full page reload mid-session. Anchored to
    // the project root so nested app folders (e.g. src/data) still hot-reload.
    watch: {
      ignored: [
        rootGlob('Upgrade'),
        rootGlob('TRASH'),
        rootGlob('graphify-out'),
        rootGlob('data'),
        rootGlob('playwright-report'),
        rootGlob('.claude'),
      ],
    },
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true,
      },
      '/assets': {
        target: 'http://localhost:3001',
        changeOrigin: true,
      },
    },
  },
  }
})
