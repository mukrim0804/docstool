// LocalDocDB (IndexedDB) — presets, settings and anonymous local stats only.
// Raw files are NEVER persisted. Sensitive file names are never stored.
const DB_NAME = 'LocalDocDB'
const DB_VERSION = 1
const STORES = [
  'app_settings',
  'compression_presets',
  'watermark_presets',
  'processing_jobs',
  'job_file_metrics',
  'staged_transfers',
  'benchmark_runs',
]
const MAX_JOBS = 50

let dbp
function open() {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION)
      req.onupgradeneeded = () => {
        const db = req.result
        for (const s of STORES) {
          if (!db.objectStoreNames.contains(s)) db.createObjectStore(s, { keyPath: 'id' })
        }
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
  }
  return dbp
}

async function tx(store, mode, fn) {
  const db = await open()
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode)
    const s = t.objectStore(store)
    let result
    Promise.resolve(fn(s)).then((r) => (result = r))
    t.oncomplete = () => resolve(result)
    t.onerror = () => reject(t.error)
    t.onabort = () => reject(t.error)
  })
}

const wrap = (req) =>
  new Promise((res, rej) => {
    req.onsuccess = () => res(req.result)
    req.onerror = () => rej(req.error)
  })

export const uid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random())

export const db = {
  all: (store) => tx(store, 'readonly', (s) => wrap(s.getAll())),
  get: (store, id) => tx(store, 'readonly', (s) => wrap(s.get(id))),
  put: (store, value) => tx(store, 'readwrite', (s) => wrap(s.put(value))),
  del: (store, id) => tx(store, 'readwrite', (s) => wrap(s.delete(id))),
  clear: (store) => tx(store, 'readwrite', (s) => wrap(s.clear())),
}

export async function logJob(job, files = []) {
  try {
    const settings = await db.get('app_settings', 'default')
    if (settings && settings.save_local_history === false) return
    const id = uid()
    await db.put('processing_jobs', { id, created_at: Date.now(), status: 'success', engine: 'rust_wasm', ...job })
    for (const f of files) await db.put('job_file_metrics', { id: uid(), job_id: id, ...f })
    const jobs = (await db.all('processing_jobs')).sort((a, b) => b.created_at - a.created_at)
    for (const old of jobs.slice(MAX_JOBS)) {
      await db.del('processing_jobs', old.id)
      const metrics = (await db.all('job_file_metrics')).filter((m) => m.job_id === old.id)
      for (const m of metrics) await db.del('job_file_metrics', m.id)
    }
  } catch (e) {
    console.warn('history not saved', e)
  }
}

export async function getSettings() {
  const s = await db.get('app_settings', 'default')
  return {
    id: 'default',
    theme: 'system',
    default_image_format: 'jpeg',
    default_target_kb: 200,
    strip_exif_default: true,
    default_pdf_page_size: 'a4_portrait',
    default_pdf_margin_mm: 10,
    save_local_history: true,
    ...(s || {}),
  }
}

export async function saveSettings(patch) {
  try {
    const cur = await getSettings()
    await db.put('app_settings', { ...cur, ...patch, id: 'default', updated_at: Date.now() })
  } catch (e) {
    console.warn('settings not saved', e)
  }
}

export async function clearHistory() {
  await db.clear('processing_jobs')
  await db.clear('job_file_metrics')
  await db.clear('benchmark_runs')
}
