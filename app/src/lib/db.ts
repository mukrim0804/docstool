import type {
  AppSettings,
  BenchmarkEntry,
  CompressionPreset,
  DbStoreName,
  HistoryEntry,
  JobFileMetric,
  NewHistoryJob,
  WatermarkPreset,
} from '../types/localdoc'

// LocalDocDB (IndexedDB) — presets, settings and anonymous local stats only.
// Raw files are NEVER persisted. Sensitive file names are never stored.
const DB_NAME = 'LocalDocDB'
const DB_VERSION = 1
const STORES: readonly DbStoreName[] = [
  'app_settings',
  'compression_presets',
  'watermark_presets',
  'processing_jobs',
  'job_file_metrics',
  'staged_transfers',
  'benchmark_runs',
]
const MAX_JOBS = 50

export interface DbStoreMap {
  app_settings: AppSettings
  compression_presets: CompressionPreset
  watermark_presets: WatermarkPreset
  processing_jobs: HistoryEntry
  job_file_metrics: JobFileMetric & { id: string; job_id: string }
  staged_transfers: { id: string; [key: string]: unknown }
  benchmark_runs: BenchmarkEntry
}

let dbp: Promise<IDBDatabase> | undefined
function open(): Promise<IDBDatabase> {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION)
      req.onupgradeneeded = () => {
        const database = req.result
        for (const s of STORES) {
          if (!database.objectStoreNames.contains(s)) database.createObjectStore(s, { keyPath: 'id' })
        }
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
  }
  return dbp
}

async function tx<T>(store: DbStoreName, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => Promise<T>): Promise<T> {
  const database = await open()
  return new Promise<T>((resolve, reject) => {
    const t = database.transaction(store, mode)
    const s = t.objectStore(store)
    let result: T
    Promise.resolve(fn(s)).then((r) => {
      result = r
    })
    t.oncomplete = () => resolve(result)
    t.onerror = () => reject(t.error)
    t.onabort = () => reject(t.error)
  })
}

const wrap = <T>(req: IDBRequest<T>): Promise<T> =>
  new Promise<T>((res, rej) => {
    req.onsuccess = () => res(req.result)
    req.onerror = () => rej(req.error)
  })

export const uid = (): string => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random())

export const db = {
  all: <K extends DbStoreName>(store: K): Promise<DbStoreMap[K][]> =>
    tx(store, 'readonly', (s) => wrap(s.getAll() as IDBRequest<DbStoreMap[K][]>)),
  get: <K extends DbStoreName>(store: K, id: IDBValidKey): Promise<DbStoreMap[K] | undefined> =>
    tx(store, 'readonly', (s) => wrap(s.get(id) as IDBRequest<DbStoreMap[K] | undefined>)),
  put: <K extends DbStoreName>(store: K, value: DbStoreMap[K]): Promise<IDBValidKey> =>
    tx(store, 'readwrite', (s) => wrap(s.put(value))),
  del: (store: DbStoreName, id: IDBValidKey): Promise<undefined> =>
    tx(store, 'readwrite', (s) => wrap(s.delete(id))),
  clear: (store: DbStoreName): Promise<undefined> =>
    tx(store, 'readwrite', (s) => wrap(s.clear())),
}

export async function logJob(job: NewHistoryJob, files: JobFileMetric[] = []): Promise<void> {
  try {
    const settings = await db.get('app_settings', 'default')
    if (settings && settings.save_local_history === false) return
    const id = uid()
    await db.put('processing_jobs', {
      id,
      created_at: Date.now(),
      status: 'success',
      engine: 'rust_wasm',
      ...job,
    })
    for (const f of files) {
      await db.put('job_file_metrics', { ...f, id: uid(), job_id: id })
    }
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

export async function getSettings(): Promise<AppSettings> {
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

export async function saveSettings(patch: Partial<AppSettings>): Promise<void> {
  try {
    const cur = await getSettings()
    await db.put('app_settings', { ...cur, ...patch, id: 'default', updated_at: Date.now() })
  } catch (e) {
    console.warn('settings not saved', e)
  }
}

export async function clearHistory(): Promise<void> {
  await db.clear('processing_jobs')
  await db.clear('job_file_metrics')
  await db.clear('benchmark_runs')
}
