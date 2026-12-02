<script setup>
import { ref, onMounted } from 'vue'
import { db, clearHistory } from '../lib/db'
import { fmtBytes } from '../lib/files'
import { useUi } from '../stores/app'

const ui = useUi()
const jobs = ref([])
const saveHistory = ref(true)
const LABEL = {
  compress: 'Kompres Foto',
  watermark: 'Watermark Picture',
  img_to_pdf: 'Foto → PDF',
  pdf_merge: 'Gabung PDF',
  pdf_manage: 'Kelola PDF',
  pdf_to_img: 'PDF → Gambar',
  pdf_to_word: 'PDF → Word',
  word_to_pdf: 'Word → PDF',
}

async function load() {
  jobs.value = (await db.all('processing_jobs')).sort((a, b) => b.created_at - a.created_at)
  const s = await db.get('app_settings', 'default')
  saveHistory.value = s ? s.save_local_history !== false : true
}
onMounted(load)

async function toggle() {
  const s = (await db.get('app_settings', 'default')) || { id: 'default' }
  await db.put('app_settings', { ...s, save_local_history: saveHistory.value, updated_at: Date.now() })
}
async function wipe() {
  if (!confirm('Hapus semua riwayat lokal (statistik & benchmark)? Preset tersimpan tidak ikut terhapus.')) return
  await clearHistory()
  jobs.value = []
  ui.toast('Riwayat lokal dihapus', 'success')
}
const totalSaved = () => jobs.value.reduce((s, j) => s + Math.max(0, j.total_input_bytes - j.total_output_bytes), 0)
</script>

<template>
  <div class="fixed inset-0 z-50 flex justify-end bg-stone-950/50 backdrop-blur-[1px]" @click.self="ui.historyOpen = false">
    <aside class="h-full w-full max-w-md space-y-4 overflow-y-auto bg-[#F8F7F4] p-5 shadow-xl dark:bg-[#141413]">
      <div class="flex items-center justify-between">
        <h2 class="text-lg font-bold">Riwayat Lokal</h2>
        <button class="btn-ghost" @click="ui.historyOpen = false">Tutup</button>
      </div>
      <p class="text-xs leading-relaxed text-stone-500 dark:text-stone-400">
        Hanya menyimpan statistik ringan (jumlah file &amp; ukuran) di browser Anda. Nama file &amp; isi dokumen
        <b>tidak pernah</b> disimpan. Maksimal 50 catatan terakhir.
      </p>
      <label class="flex items-center gap-2 text-sm"><input v-model="saveHistory" type="checkbox" class="accent-teal-700" @change="toggle" /> Simpan catatan statistik lokal</label>
      <div class="card text-center">
        <p class="text-xs text-stone-500 dark:text-stone-400">Total ruang yang dihemat</p>
        <p class="mt-1 text-2xl font-bold text-teal-700 dark:text-teal-400">{{ fmtBytes(totalSaved()) }}</p>
      </div>
      <ul class="space-y-2 text-xs">
        <li v-for="j in jobs" :key="j.id" class="flex justify-between rounded-xl border border-stone-200 bg-white px-3.5 py-2.5 dark:border-stone-800 dark:bg-[#1C1B19]">
          <span class="font-medium">{{ LABEL[j.module_type] || j.module_type }} · {{ j.file_count }} file</span>
          <span class="text-stone-500">{{ fmtBytes(j.total_input_bytes) }} → {{ fmtBytes(j.total_output_bytes) }} · {{ j.duration_ms }} ms</span>
        </li>
        <li v-if="!jobs.length" class="py-8 text-center text-stone-400">Belum ada riwayat proses.</li>
      </ul>
      <button class="btn-danger w-full border border-rose-200 dark:border-rose-900" @click="wipe">Hapus Semua Riwayat Lokal</button>
    </aside>
  </div>
</template>
