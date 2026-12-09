export type Locale = 'id' | 'en'

export type ThemeMode = 'system' | 'light' | 'dark'

export type ToolTabId = 'compress' | 'watermark' | 'pdf' | 'manage' | 'convert'

export type ToastKind = 'info' | 'success' | 'error'

export interface ToastItem {
  id: string
  message: string
  kind: ToastKind
}

export type StagedTarget = 'img_to_pdf'

export interface StagedEntry {
  name: string
  blob: Blob
}

export interface StagedItem extends StagedEntry {
  id: string
  target: StagedTarget
}

export type ImageFormat = 'jpeg' | 'png'

export type CompressMode = 'target' | 'manual'

export type PdfPageSize = 'a4_portrait' | 'a4_landscape' | 'f4' | 'fit'

export type DocxPdfPageSize = 'a4_portrait' | 'a4_landscape' | 'f4'

export type PdfImageQuality = 'light' | 'standard' | 'sharp'

export type WatermarkPattern = 'diagonal_repeat' | 'top' | 'bottom' | 'center' | 'corner'

export type ProcessingEngine = 'rust_wasm' | 'canvas_fallback'

export type ModuleType =
  | 'compress'
  | 'watermark'
  | 'img_to_pdf'
  | 'pdf_merge'
  | 'pdf_manage'
  | 'pdf_to_img'
  | 'pdf_to_word'
  | 'word_to_pdf'

export type DbStoreName =
  | 'app_settings'
  | 'compression_presets'
  | 'watermark_presets'
  | 'processing_jobs'
  | 'job_file_metrics'
  | 'staged_transfers'
  | 'benchmark_runs'

export interface AppSettings {
  id: string
  theme: ThemeMode
  default_image_format: ImageFormat
  default_target_kb: number
  strip_exif_default: boolean
  default_pdf_page_size: PdfPageSize
  default_pdf_margin_mm: number
  save_local_history: boolean
  updated_at?: number
}

export interface CompressionPreset {
  id: string
  name: string
  mode: CompressMode
  output_format?: ImageFormat
  format: ImageFormat
  target_kb: number | null
  quality: number
  max_dim: number
  strip_exif?: boolean
  is_system_default?: boolean
  created_at?: number
}

export interface WatermarkConfig {
  id?: string
  name?: string
  text: string
  append_date: boolean
  pattern: WatermarkPattern
  angle: number
  opacity: number
  font_size: number
  color: string
  spacing: number
  created_at?: number
}

export interface WatermarkPreset extends WatermarkConfig {
  id: string
  name: string
}

export interface WasmCompressOptions {
  format?: ImageFormat
  quality?: number
  max_dim?: number
  target_kb?: number
}

export interface WasmWatermarkOptions {
  text: string
  pattern: WatermarkPattern
  angle_deg: number
  opacity: number
  font_size: number
  color_hex: string
  spacing: number
}

export interface WasmImagesToPdfOptions {
  page_size: PdfPageSize
  margin_mm: number
  quality: PdfImageQuality
}

export interface WasmDocxToPdfOptions {
  page_size: DocxPdfPageSize
  margin_mm: number
}

export interface WasmProcessMeta {
  width: number
  height: number
  format: string
  finalQuality: number
  originalBytes: number
  outputBytes: number
  targetMet: boolean
  engine: ProcessingEngine
}

export interface WasmProcessResponse {
  bytes: Uint8Array
  meta: WasmProcessMeta
  ms: number
}

export interface WasmBytesResponse {
  bytes: Uint8Array
  ms: number
}

export interface PdfInspectMeta {
  page_count: number
  is_encrypted: boolean
  file_size: number
}

export interface WasmInspectPdfResponse {
  meta: PdfInspectMeta
  ms: number
}

export interface PdfTransformStep {
  page: number
  rotate: number
}

export interface ProcessResult {
  blob: Blob
  url: string
  size: number
  width: number
  height: number
  format: string
  quality: number
  targetMet: boolean
  engine: ProcessingEngine
  ms: number
}

export type BatchItemStatus = 'queued' | 'working' | 'done' | 'error'

export interface BatchItem<TResult = ProcessResult> {
  id: string
  file: File
  name: string
  origSize: number
  origUrl: string
  status: BatchItemStatus
  error: string
  result: TResult | null
}

export interface BatchProgress {
  done: number
  total: number
}

export interface ProgressState {
  active: boolean
  percent: number
  label: string
  done: boolean
}

export interface PdfPageItem {
  id: string
  src: number
  rotate: number
  thumb: string
}

export interface PdfMergeFile {
  id: string
  name: string
  size: number
  buffer: ArrayBuffer
  pages: number
  error: string
}

export interface LoadedPdfDoc {
  name: string
  buffer: ArrayBuffer
  count: number
  size: number
}

export interface LoadedDocxFile {
  name: string
  size: number
  buffer: ArrayBuffer
}

export interface ImagePageItem {
  id: string
  name: string
  blob: Blob
  url: string
}

export interface RenderedPdfImage {
  id: string
  page: number
  url: string
  blob: Blob
  width: number
  height: number
  size: number
  ext: 'jpg' | 'png'
}

export interface DeviceLimits {
  isMobile: boolean
  maxFiles: number
  maxMb: number
  concurrency: number
}

export interface DrawableImage {
  source: ImageBitmap | HTMLImageElement
  width: number
  height: number
  close: () => void
}

export interface HistoryEntry {
  id: string
  created_at: number
  status: 'success' | 'error'
  engine: ProcessingEngine
  module_type: ModuleType
  file_count: number
  total_input_bytes: number
  total_output_bytes: number
  saved_percent: number
  duration_ms: number
}

export type NewHistoryJob = Omit<HistoryEntry, 'id' | 'created_at' | 'status' | 'engine'> & {
  status?: 'success' | 'error'
  engine?: ProcessingEngine
}

export interface JobFileMetric {
  id?: string
  job_id?: string
  file_extension: string
  input_bytes: number
  output_bytes: number
  final_quality?: number
  page_count?: number
  exif_stripped: boolean
  duration_ms: number
}

export interface BenchmarkEntry {
  id: string
  operation: string
  image_pixels: number
  iterations: number
  rust_wasm_ms: number
  pure_js_ms: number
  speedup_ratio: number
  created_at: number
}

export type TextAlign = 'left' | 'center' | 'right' | 'both'

export interface DocxTextRun {
  text: string
  bold: boolean
  italic: boolean
  size_pt: number
  font: string
  color: string
  tab_before: boolean
}

export interface DocxTabStop {
  align: 'left' | 'right'
  pos_pt: number
}

export interface DocxParagraphBlock {
  kind: 'paragraph'
  runs: DocxTextRun[]
  align: TextAlign
  indent_left_pt: number
  space_before_pt: number
  space_after_pt: number
  line_spacing_pt: number
  bottom_border: boolean
  border_color: string
  tabs: DocxTabStop[]
  _yTop?: number
  _yBot?: number
}

export interface DocxTableCell {
  text: string
  runs: DocxTextRun[]
  align: 'left' | 'center' | 'right'
  is_header: boolean
}

export interface DocxTableBlock {
  kind: 'table'
  rows: DocxTableCell[][]
  col_widths_pt: number[]
  align: 'left' | 'center'
  has_vertical_borders: boolean
  space_before_pt: number
  space_after_pt: number
  _yTop?: number
  _yBot?: number
}

export interface DocxImageBlock {
  kind: 'image'
  image_index: number
  width_pt: number
  height_pt: number
  align: 'left' | 'center' | 'right'
  _yTop?: number
  _yBot?: number
  _previewUrl?: string
}

export type DocxPageBlock = DocxParagraphBlock | DocxTableBlock | DocxImageBlock

export interface FigureBox {
  x1: number
  y1: number
  x2: number
  y2: number
  width: number
  height: number
}

export interface ExtractedPageLayout {
  width_pt: number
  height_pt: number
  margin_left_pt: number
  margin_right_pt: number
  margin_top_pt: number
  margin_bottom_pt: number
  paragraphs: DocxParagraphBlock[]
  blocks: DocxPageBlock[]
  figureBoxes: FigureBox[]
  charCount: number
}

export interface DocxPagePayload {
  width_pt: number
  height_pt: number
  margin_left_pt: number
  margin_right_pt: number
  margin_top_pt: number
  margin_bottom_pt: number
  blocks: Array<Omit<DocxParagraphBlock, '_yTop' | '_yBot'> | Omit<DocxTableBlock, '_yTop' | '_yBot'> | Omit<DocxImageBlock, '_yTop' | '_yBot' | '_previewUrl'>>
  image_index?: number
  image_width?: number
  image_height?: number
}

export interface DocxDocumentPayload {
  pages: DocxPagePayload[]
}
