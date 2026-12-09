/**
 * High-fidelity PDF layout extractor for PDF -> Word (.docx).
 * Preserves:
 *  - Exact page size & margins
 *  - Native Word tables (<w:tbl>) via vertical/horizontal PDF lines + column X-band clustering
 *    (handles both full-grid tables and borderless/academic horizontal-rule tables)
 *  - Per-run font family, size, bold, italic
 *  - Alignment (center/right/left), left indentation, right-aligned tab stops (CV dates)
 *  - Horizontal divider borders (<w:pBdr>)
 *  - Embedded images & vector chart figure regions (e.g. above "Gambar X." captions)
 */
import type { PDFPageProxy } from 'pdfjs-dist'
import type { TextItem, TextStyle } from 'pdfjs-dist/types/src/display/api'
import type {
  DocxPageBlock,
  DocxParagraphBlock,
  DocxTabStop,
  DocxTableBlock,
  DocxTextRun,
  ExtractedPageLayout,
  FigureBox,
  TextAlign,
} from '../types/localdoc'

type Matrix6 = [number, number, number, number, number, number]

interface HLine {
  y: number
  x1: number
  x2: number
  color: string
}

interface VLine {
  x: number
  y1: number
  y2: number
}

interface FontInfo {
  font: string
  bold: boolean
  italic: boolean
}

interface RawTextItem {
  str: string
  x0: number
  x1: number
  y: number
  size: number
  font: string
  bold: boolean
  italic: boolean
}

interface VisualLine {
  y: number
  size: number
  items: RawTextItem[]
  minX: number
  maxX: number
}

interface LineSegment {
  x0: number
  x1: number
  cx: number
  items: RawTextItem[]
  text: string
}

interface ColBand {
  x0: number
  x1: number
}

interface DetectedTable {
  startIdx: number
  endIdx: number
  colBands: ColBand[]
  hasVerticalBorders: boolean
  align: 'left' | 'center'
  yTop: number
  yBot: number
}

interface InternalParagraphBlock extends DocxParagraphBlock {
  _lastY: number
  _lastMaxX: number
  _size: number
  _bold: boolean
  _italic: boolean
}

type InternalBlock = InternalParagraphBlock | DocxTableBlock

interface PdfOpsMap {
  save: number
  restore: number
  transform: number
  setStrokeRGBColor: number
  setFillRGBColor: number
  setStrokeGray: number
  setFillGray: number
  paintImageXObject: number
  paintInlineImageXObject: number
  paintJpegXObject?: number
  constructPath: number
  moveTo: number
  lineTo: number
  rectangle: number
  curveTo: number
  curveTo2: number
  curveTo3: number
}

interface PdfFontObj {
  name?: string
  bold?: boolean
  italic?: boolean
}

function mulMat(m1: Matrix6, m2: readonly number[]): Matrix6 {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ]
}

function applyMat(m: Matrix6, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]
}

function rgbToHex(r: number, g: number, b: number): string {
  const c = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v <= 1 ? v * 255 : v)))
      .toString(16)
      .padStart(2, '0')
  return `${c(r)}${c(g)}${c(b)}`.toUpperCase()
}

/** Extract horizontal lines, vertical lines, and embedded image bboxes from pdf.js operator list. */
function extractGraphics(
  opList: { fnArray: number[]; argsArray: unknown[] },
  OPS: PdfOpsMap,
  pageW: number,
  pageH: number,
): { hLines: HLine[]; vLines: VLine[]; imageBoxes: FigureBox[] } {
  const hLines: HLine[] = []
  const vLines: VLine[] = []
  const imageBoxes: FigureBox[] = []
  let ctm: Matrix6 = [1, 0, 0, 1, 0, 0]
  const stack: Matrix6[] = []
  let strokeColor = '1E293B'
  let fillColor = '1E293B'

  const pushH = (x1: number, y1: number, x2: number, y2: number, color: string) => {
    const dx = Math.abs(x2 - x1)
    const dy = Math.abs(y2 - y1)
    if (dx >= 35 && dy <= 3.5) {
      const y = (y1 + y2) / 2
      const lx = Math.min(x1, x2)
      const rx = Math.max(x1, x2)
      if (!hLines.some((r) => Math.abs(r.y - y) < 2.2 && Math.abs(r.x1 - lx) < 8 && Math.abs(r.x2 - rx) < 8)) {
        hLines.push({ y, x1: lx, x2: rx, color })
      }
    }
  }

  const pushV = (x1: number, y1: number, x2: number, y2: number) => {
    const dx = Math.abs(x2 - x1)
    const dy = Math.abs(y2 - y1)
    if (dy >= 10 && dx <= 3.5) {
      const x = (x1 + x2) / 2
      const by = Math.min(y1, y2)
      const ty = Math.max(y1, y2)
      if (!vLines.some((r) => Math.abs(r.x - x) < 2.2 && Math.abs(r.y1 - by) < 6 && Math.abs(r.y2 - ty) < 6)) {
        vLines.push({ x, y1: by, y2: ty })
      }
    }
  }

  const pushRect = (x: number, y: number, w: number, h: number, color: string) => {
    const p1 = applyMat(ctm, x, y)
    const p2 = applyMat(ctm, x + w, y + h)
    const lx = Math.min(p1[0], p2[0])
    const rx = Math.max(p1[0], p2[0])
    const by = Math.min(p1[1], p2[1])
    const ty = Math.max(p1[1], p2[1])
    const bw = rx - lx
    const bh = ty - by
    if (bw >= 35 && bh <= 4.5) {
      pushH(lx, (by + ty) / 2, rx, (by + ty) / 2, color)
    } else if (bh >= 10 && bw <= 4.5) {
      pushV((lx + rx) / 2, by, (lx + rx) / 2, ty)
    } else if (bw >= 24 && bh >= 10 && bh <= pageH * 0.45) {
      // Cell box: register all 4 edges
      pushH(lx, by, rx, by, color)
      pushH(lx, ty, rx, ty, color)
      pushV(lx, by, lx, ty)
      pushV(rx, by, rx, ty)
    }
  }

  let curX = 0
  let curY = 0
  const fns = opList.fnArray
  const args = opList.argsArray

  for (let i = 0; i < fns.length; i++) {
    const fn = fns[i]
    const a = args[i] as number[] | [number[], number[]] | undefined
    if (fn === OPS.save) {
      stack.push([...ctm])
    } else if (fn === OPS.restore) {
      const prev = stack.pop()
      if (prev) ctm = prev
    } else if (fn === OPS.transform && Array.isArray(a) && a.length === 6) {
      ctm = mulMat(ctm, a as number[])
    } else if (fn === OPS.setStrokeRGBColor && Array.isArray(a) && a.length >= 3) {
      const rgb = a as number[]
      strokeColor = rgbToHex(rgb[0], rgb[1], rgb[2])
    } else if (fn === OPS.setFillRGBColor && Array.isArray(a) && a.length >= 3) {
      const rgb = a as number[]
      fillColor = rgbToHex(rgb[0], rgb[1], rgb[2])
    } else if (fn === OPS.setStrokeGray && Array.isArray(a) && a.length >= 1) {
      const gray = (a as number[])[0]
      strokeColor = rgbToHex(gray, gray, gray)
    } else if (fn === OPS.setFillGray && Array.isArray(a) && a.length >= 1) {
      const gray = (a as number[])[0]
      fillColor = rgbToHex(gray, gray, gray)
    } else if (
      fn === OPS.paintImageXObject ||
      fn === OPS.paintInlineImageXObject ||
      (OPS.paintJpegXObject !== undefined && fn === OPS.paintJpegXObject)
    ) {
      // Images in PDF occupy unit square [0..1] x [0..1] in current CTM
      const corners = [
        applyMat(ctm, 0, 0),
        applyMat(ctm, 1, 0),
        applyMat(ctm, 0, 1),
        applyMat(ctm, 1, 1),
      ]
      const xs = corners.map((c) => c[0])
      const ys = corners.map((c) => c[1])
      const x1 = Math.max(0, Math.min(...xs))
      const x2 = Math.min(pageW, Math.max(...xs))
      const y1 = Math.max(0, Math.min(...ys))
      const y2 = Math.min(pageH, Math.max(...ys))
      const bw = x2 - x1
      const bh = y2 - y1
      if (bw >= 55 && bh >= 35 && !(bw > pageW * 0.94 && bh > pageH * 0.94)) {
        if (!imageBoxes.some((b) => Math.abs(b.x1 - x1) < 8 && Math.abs(b.y1 - y1) < 8 && Math.abs(b.x2 - x2) < 8)) {
          imageBoxes.push({ x1, y1, x2, y2, width: bw, height: bh })
        }
      }
    } else if (fn === OPS.constructPath && Array.isArray(a) && Array.isArray(a[0]) && Array.isArray(a[1])) {
      const subOps = a[0]
      const coords = a[1]
      let ci = 0
      let sx = 0
      let sy = 0
      for (let j = 0; j < subOps.length; j++) {
        const so = subOps[j]
        if (so === OPS.moveTo) {
          sx = coords[ci++]
          sy = coords[ci++]
        } else if (so === OPS.lineTo) {
          const nx = coords[ci++]
          const ny = coords[ci++]
          const p1 = applyMat(ctm, sx, sy)
          const p2 = applyMat(ctm, nx, ny)
          pushH(p1[0], p1[1], p2[0], p2[1], strokeColor)
          pushV(p1[0], p1[1], p2[0], p2[1])
          sx = nx
          sy = ny
        } else if (so === OPS.rectangle) {
          const rx = coords[ci++]
          const ry = coords[ci++]
          const rw = coords[ci++]
          const rh = coords[ci++]
          pushRect(rx, ry, rw, rh, fillColor)
        } else if (so === OPS.curveTo) {
          sx = coords[ci + 4]
          sy = coords[ci + 5]
          ci += 6
        } else if (so === OPS.curveTo2 || so === OPS.curveTo3) {
          sx = coords[ci + 2]
          sy = coords[ci + 3]
          ci += 4
        }
      }
    } else if (fn === OPS.moveTo && Array.isArray(a) && a.length >= 2) {
      const nums = a as number[]
      curX = nums[0]
      curY = nums[1]
    } else if (fn === OPS.lineTo && Array.isArray(a) && a.length >= 2) {
      const nums = a as number[]
      const p1 = applyMat(ctm, curX, curY)
      const p2 = applyMat(ctm, nums[0], nums[1])
      pushH(p1[0], p1[1], p2[0], p2[1], strokeColor)
      pushV(p1[0], p1[1], p2[0], p2[1])
      curX = nums[0]
      curY = nums[1]
    } else if (fn === OPS.rectangle && Array.isArray(a) && a.length >= 4) {
      const nums = a as number[]
      pushRect(nums[0], nums[1], nums[2], nums[3], fillColor)
    }
  }
  return { hLines, vLines, imageBoxes }
}

function resolveFont(page: PDFPageProxy, styles: Record<string, TextStyle>, fontName: string): FontInfo {
  let raw = fontName || ''
  let obj: PdfFontObj | null = null
  try {
    if (fontName && page.commonObjs?.has(fontName)) {
      obj = page.commonObjs.get(fontName) as PdfFontObj | null
      if (obj?.name) raw = obj.name
    }
  } catch {}
  const familyHint = styles?.[fontName]?.fontFamily || ''
  const probe = `${raw} ${familyHint}`
  const bold = Boolean(obj?.bold) || /bold|black|heavy|semibold|demi|\bbd\b|[-_,]b(?:$|[^a-z])/i.test(raw)
  const italic = Boolean(obj?.italic) || /italic|oblique|slant|\bit\b|[-_,](?:i|bi)(?:$|[^a-z])/i.test(raw)

  let font = 'Arial'
  if (/calibri/i.test(probe)) font = 'Calibri'
  else if (/cambria/i.test(probe)) font = 'Cambria'
  else if (/georgia/i.test(probe)) font = 'Georgia'
  else if (/times|garamond|serif/i.test(probe) && !/sans/i.test(probe)) font = 'Times New Roman'
  else if (/courier|consolas|mono/i.test(probe)) font = 'Courier New'
  else if (/segoe/i.test(probe)) font = 'Segoe UI'

  return { font, bold, italic }
}

function mergeAdjacentRuns(runs: DocxTextRun[]): DocxTextRun[] {
  const out: DocxTextRun[] = []
  for (const r of runs) {
    if (!r.text) continue
    const prev = out[out.length - 1]
    if (
      prev &&
      !r.tab_before &&
      prev.bold === r.bold &&
      prev.italic === r.italic &&
      prev.font === r.font &&
      Math.abs(prev.size_pt - r.size_pt) < 0.35
    ) {
      prev.text += r.text
    } else {
      out.push({ ...r })
    }
  }
  return out
}

/** Split a visual line's sorted raw items into cell segments using a fine column-gap threshold. */
function splitLineSegments(items: RawTextItem[], gapPx: number): LineSegment[] {
  if (!items.length) return []
  const segs: RawTextItem[][] = [[items[0]]]
  for (let i = 1; i < items.length; i++) {
    const prev = items[i - 1]
    const cur = items[i]
    if (cur.x0 - prev.x1 >= gapPx) {
      segs.push([cur])
    } else {
      segs[segs.length - 1].push(cur)
    }
  }
  return segs.map((arr) => {
    const x0 = arr[0].x0
    const x1 = Math.max(...arr.map((a) => a.x1))
    const text = arr
      .map((a) => a.str)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
    return { x0, x1, cx: (x0 + x1) / 2, items: arr, text }
  })
}

function itemsToRuns(items: RawTextItem[]): DocxTextRun[] {
  const runs: DocxTextRun[] = []
  for (let k = 0; k < items.length; k++) {
    const it = items[k]
    let txt = it.str
    if (k === 0) txt = txt.trimStart()
    if (k === items.length - 1) txt = txt.trimEnd()
    if (k > 0) {
      const gap = it.x0 - items[k - 1].x1
      const prevTxt = runs[runs.length - 1]?.text || ''
      if (gap > it.size * 0.14 && !prevTxt.endsWith(' ') && !txt.startsWith(' ')) {
        txt = ' ' + txt
      }
    }
    runs.push({ text: txt, bold: it.bold, italic: it.italic, size_pt: it.size, font: it.font, color: '', tab_before: false })
  }
  return mergeAdjacentRuns(runs)
}

/** Cluster segment X-intervals into non-overlapping column bands. */
function clusterColumns(segments: LineSegment[]): ColBand[] {
  if (!segments.length) return []
  const sorted = segments.map((s) => ({ x0: s.x0, x1: s.x1 })).sort((a, b) => a.x0 - b.x0)
  const bands: ColBand[] = [{ x0: sorted[0].x0, x1: sorted[0].x1 }]
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]
    const last = bands[bands.length - 1]
    // Merge only if intervals actually overlap (within 1.5pt)
    if (cur.x0 <= last.x1 + 1.5) {
      last.x1 = Math.max(last.x1, cur.x1)
    } else {
      bands.push({ x0: cur.x0, x1: cur.x1 })
    }
  }
  return bands
}

function isCaptionOrHeading(text: string): boolean {
  return /^(Tabel|Table|Gambar|Figure|Fig\.?|Grafik)\s+\d+/i.test(text.trim())
}

/**
 * Detect contiguous ranges of visual lines that form real tables (both bordered and academic horizontal-rule tables).
 */
function detectTables(
  lines: VisualLine[],
  hLines: HLine[],
  vLines: VLine[],
  contentLeft: number,
  contentRight: number,
): DetectedTable[] {
  const n = lines.length
  const contentW = Math.max(180, contentRight - contentLeft)
  const segPerLine = lines.map((l) => splitLineSegments(l.items, Math.max(8, l.size * 0.88)))
  const textPerLine = lines.map((l) =>
    l.items
      .map((i) => i.str)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim(),
  )

  const isTableRowCandidate = (i: number): boolean => {
    const txt = textPerLine[i]
    if (!txt || isCaptionOrHeading(txt)) return false
    const segs = segPerLine[i]
    if (segs.length >= 2) {
      // Reject regular justified prose lines (long sentence with many normal spaces & tiny gaps)
      const avgSegWords = segs.reduce((s, g) => s + g.text.split(/\s+/).length, 0) / segs.length
      if (segs.length === 2 && avgSegWords > 5 && segs[1].x0 - segs[0].x1 < lines[i].size * 1.8) return false
      return true
    }
    return false
  }

  const tables: DetectedTable[] = []
  const used = new Set<number>()

  let i = 0
  while (i < n) {
    if (!isTableRowCandidate(i) || used.has(i)) {
      i++
      continue
    }

    // Grow contiguous block of tabular rows
    let end = i
    while (end + 1 < n && !used.has(end + 1)) {
      const gapY = lines[end].y - lines[end + 1].y
      const maxRowGap = Math.max(24, lines[end].size * 3.1)
      if (gapY < 0 || gapY > maxRowGap) break
      if (isTableRowCandidate(end + 1)) {
        end++
      } else {
        break
      }
    }

    const rowCount = end - i + 1
    if (rowCount >= 2) {
      // Check if an unsplit header line sits directly above row `i` (e.g. "Fitur Akurasi (%) ME (%) Runtime (detik)")
      let start = i
      if (start > 0 && !used.has(start - 1) && !isCaptionOrHeading(textPerLine[start - 1])) {
        const gapAbove = lines[start - 1].y - lines[start].y
        if (gapAbove > 0 && gapAbove <= Math.max(24, lines[start].size * 3.0)) {
          const prevLine = lines[start - 1]
          const blockMinX = Math.min(...lines.slice(start, end + 1).map((l) => l.minX))
          const blockMaxX = Math.max(...lines.slice(start, end + 1).map((l) => l.maxX))
          const prevTxt = textPerLine[start - 1]
          const spansTable =
            prevLine.minX >= blockMinX - 24 &&
            prevLine.maxX <= blockMaxX + 24 &&
            prevLine.maxX - prevLine.minX >= (blockMaxX - blockMinX) * 0.55
          if (spansTable && !/[.?!]$/.test(prevTxt) && prevLine.items.length >= 2) {
            start--
          }
        }
      }

      // Compute column X-bands from the data rows first (they always have cleanest gaps!)
      const dataSegs: LineSegment[] = []
      for (let r = i; r <= end; r++) dataSegs.push(...segPerLine[r])
      let colBands = clusterColumns(dataSegs)

      // Check vertical lines inside this Y-band for explicit grid borders
      const yTop = lines[start].y + lines[start].size
      const yBot = lines[end].y - 6
      const innerV = vLines.filter((v) => v.y2 >= yBot && v.y1 <= yTop)
      const hasVerticalBorders = innerV.length >= 2

      // If explicit vertical grid lines exist and define >= 2 columns, refine column bands using them
      if (hasVerticalBorders) {
        const vx = [...new Set(innerV.map((v) => Math.round(v.x / 3) * 3))].sort((a, b) => a - b)
        if (vx.length >= 3) {
          colBands = []
          for (let k = 0; k < vx.length - 1; k++) {
            if (vx[k + 1] - vx[k] >= 18) colBands.push({ x0: vx[k], x1: vx[k + 1] })
          }
        }
      }

      // Validate: must have >= 2 columns and genuine columnar alignment
      const multiColRows: number[] = []
      for (let r = start; r <= end; r++) {
        const colsHit = new Set<number>()
        for (const it of lines[r].items) {
          const cx = (it.x0 + it.x1) / 2
          let best = 0
          let bestD = Infinity
          for (let c = 0; c < colBands.length; c++) {
            const b = colBands[c]
            const d = cx >= b.x0 && cx <= b.x1 ? 0 : Math.min(Math.abs(cx - b.x0), Math.abs(cx - b.x1))
            if (d < bestD) {
              bestD = d
              best = c
            }
          }
          colsHit.add(best)
        }
        if (colsHit.size >= 2) multiColRows.push(r)
      }

      // Guard against false positive on 2 consecutive CV company-date lines (which span full width & have 2 cols with huge middle gap)
      const hasHRuleNearby = hLines.some((h) => h.y >= yBot - 10 && h.y <= yTop + 12)
      const hasTableCaptionAbove = start > 0 && /^(Tabel|Table)\s+\d+/i.test(textPerLine[start - 1])
      const validTable =
        colBands.length >= 3 ||
        (colBands.length === 2 && (hasVerticalBorders || hasHRuleNearby || hasTableCaptionAbove || multiColRows.length >= 3))

      if (validTable && multiColRows.length >= 2) {
        const tMinX = Math.min(...colBands.map((b) => b.x0))
        const tMaxX = Math.max(...colBands.map((b) => b.x1))
        const leftGap = Math.max(0, tMinX - contentLeft)
        const rightGap = Math.max(0, contentRight - tMaxX)
        const tAlign: 'left' | 'center' = Math.abs(leftGap - rightGap) <= 26 && tMaxX - tMinX < contentW * 0.92 ? 'center' : 'left'

        tables.push({ startIdx: start, endIdx: end, colBands, hasVerticalBorders, align: tAlign, yTop, yBot })
        for (let r = start; r <= end; r++) used.add(r)
        i = end + 1
        continue
      }
    }
    i = end + 1
  }

  return tables
}

/** Build a native OOXML Table block from a detected line range & column bands. */
function buildTableBlock(lines: VisualLine[], tableMeta: DetectedTable, prevY: number | null): DocxTableBlock {
  const { startIdx, endIdx, colBands, hasVerticalBorders, align } = tableMeta
  const colCount = colBands.length

  const splits: number[] = []
  for (let c = 0; c < colCount - 1; c++) {
    splits.push((colBands[c].x1 + colBands[c + 1].x0) / 2)
  }

  const assignCol = (item: RawTextItem): number => {
    const cx = (item.x0 + item.x1) / 2
    for (let c = 0; c < splits.length; c++) {
      if (cx < splits[c]) return c
    }
    return colCount - 1
  }

  const rowsItems: RawTextItem[][][] = []
  for (let r = startIdx; r <= endIdx; r++) {
    const rowCols: RawTextItem[][] = Array.from({ length: colCount }, () => [])
    for (const it of lines[r].items) {
      const spansSplit = splits.some((sx) => it.x0 + 4 < sx && it.x1 - 4 > sx)
      if (spansSplit && /\s/.test(it.str.trim())) {
        const str = it.str
        const totalChars = Math.max(1, str.length)
        const charW = (it.x1 - it.x0) / totalChars
        const re = /\S+/g
        let m: RegExpExecArray | null
        while ((m = re.exec(str)) !== null) {
          const sx0 = it.x0 + m.index * charW
          const sx1 = sx0 + m[0].length * charW
          const sub: RawTextItem = { ...it, str: m[0], x0: sx0, x1: sx1 }
          rowCols[assignCol(sub)].push(sub)
        }
      } else {
        rowCols[assignCol(it)].push(it)
      }
    }
    rowsItems.push(rowCols)
  }

  const colAligns: Array<'left' | 'center'> = Array.from({ length: colCount }, (_, c) => {
    let numeric = 0
    let nonEmpty = 0
    for (let r = 1; r < rowsItems.length; r++) {
      const txt = rowsItems[r][c]
        .map((x) => x.str)
        .join(' ')
        .trim()
      if (!txt) continue
      nonEmpty++
      if (/^[\d.,%+\-–()]+$/.test(txt)) numeric++
    }
    if (nonEmpty > 0 && numeric / nonEmpty >= 0.65) return 'center'
    return c === 0 ? 'left' : 'center'
  })

  const colWidths = colBands.map((b, c) => {
    const leftEdge = c === 0 ? b.x0 : splits[c - 1]
    const rightEdge = c === colCount - 1 ? b.x1 : splits[c]
    return +Math.max(46, rightEdge - leftEdge + 14).toFixed(1)
  })

  const rows = rowsItems.map((rowCols, ri) =>
    rowCols.map((cellItems, ci) => {
      cellItems.sort((a, b) => a.x0 - b.x0)
      const runs = itemsToRuns(cellItems)
      return {
        text: runs
          .map((r) => r.text)
          .join('')
          .trim(),
        runs,
        align: ri === 0 ? ('center' as const) : colAligns[ci],
        is_header: ri === 0,
      }
    }),
  )

  const spaceBefore =
    prevY != null ? +Math.max(2, Math.min(18, prevY - lines[startIdx].y - lines[startIdx].size * 1.4)).toFixed(1) : 4
  return {
    kind: 'table',
    rows,
    col_widths_pt: colWidths,
    align,
    has_vertical_borders: hasVerticalBorders,
    space_before_pt: spaceBefore,
    space_after_pt: 6,
    _yTop: lines[startIdx].y + lines[startIdx].size,
    _yBot: lines[endIdx].y,
  }
}

function isTextItem(item: unknown): item is TextItem {
  return typeof item === 'object' && item !== null && 'str' in item
}

/**
 * Extract structured, layout-preserving page blocks (paragraphs, real tables, figure regions) for Rust `buildDocx`.
 */
export async function extractPageLayout(page: PDFPageProxy, OPS: PdfOpsMap): Promise<ExtractedPageLayout> {
  const vp = page.getViewport({ scale: 1.0 })
  const pageW = vp.width
  const pageH = vp.height

  let hLines: HLine[] = []
  let vLines: VLine[] = []
  let imageBoxes: FigureBox[] = []
  try {
    const opList = await page.getOperatorList()
    const g = extractGraphics(opList, OPS, pageW, pageH)
    hLines = g.hLines
    vLines = g.vLines
    imageBoxes = g.imageBoxes
  } catch {}

  const tc = await page.getTextContent()
  const styles = tc.styles || {}
  const fontCache = new Map<string, FontInfo>()
  const getFont = (fn: string): FontInfo => {
    const cached = fontCache.get(fn)
    if (cached) return cached
    const resolved = resolveFont(page, styles, fn)
    fontCache.set(fn, resolved)
    return resolved
  }

  const rawItems: RawTextItem[] = []
  for (const it of tc.items) {
    if (!isTextItem(it) || !it.str || !it.str.trim()) continue
    const t = it.transform || [11, 0, 0, 11, 0, 0]
    const size = Math.hypot(t[0], t[1]) || 10.5
    const x0 = t[4]
    const y = t[5]
    const w = it.width > 0 ? it.width : it.str.length * size * 0.52
    const f = getFont(it.fontName)
    rawItems.push({
      str: it.str,
      x0,
      x1: x0 + w,
      y,
      size: +size.toFixed(1),
      font: f.font,
      bold: f.bold,
      italic: f.italic,
    })
  }

  const totalChars = rawItems.reduce((s, it) => s + it.str.trim().length, 0)
  if (!rawItems.length) {
    return {
      width_pt: pageW,
      height_pt: pageH,
      margin_left_pt: 48,
      margin_right_pt: 48,
      margin_top_pt: 42,
      margin_bottom_pt: 42,
      paragraphs: [],
      blocks: [],
      figureBoxes: [],
      charCount: 0,
    }
  }

  const longHRules = hLines.filter((r) => r.x2 - r.x1 >= pageW * 0.25)
  const xsLeft = rawItems.map((i) => i.x0).concat(longHRules.map((r) => r.x1))
  const xsRight = rawItems.map((i) => i.x1).concat(longHRules.map((r) => r.x2))
  const ys = rawItems.map((i) => i.y)
  const contentLeft = Math.max(18, Math.min(...xsLeft))
  const contentRight = Math.min(pageW - 18, Math.max(...xsRight))
  const contentW = Math.max(180, contentRight - contentLeft)
  const marginLeft = contentLeft
  const marginRight = Math.max(18, pageW - contentRight)
  const topY = Math.max(...ys)
  const botY = Math.min(...ys)
  const topItem = rawItems.find((i) => i.y === topY)
  const marginTop = Math.max(20, Math.min(96, pageH - topY - (topItem?.size || 12)))
  const marginBottom = Math.max(20, Math.min(96, botY - 8))

  // Group items into horizontal visual lines (top-to-bottom)
  rawItems.sort((a, b) => (Math.abs(b.y - a.y) > 2.5 ? b.y - a.y : a.x0 - b.x0))
  const lines: VisualLine[] = []
  for (const it of rawItems) {
    const last = lines[lines.length - 1]
    if (last && Math.abs(last.y - it.y) <= Math.max(2.6, Math.min(last.size, it.size) * 0.42)) {
      last.items.push(it)
      last.y = (last.y * (last.items.length - 1) + it.y) / last.items.length
    } else {
      lines.push({ y: it.y, size: it.size, items: [it], minX: it.x0, maxX: it.x1 })
    }
  }
  for (const l of lines) {
    l.items.sort((a, b) => a.x0 - b.x0)
    l.minX = l.items[0].x0
    l.maxX = Math.max(...l.items.map((i) => i.x1))
    l.size = +(l.items.reduce((s, i) => s + i.size, 0) / l.items.length).toFixed(1)
  }

  // 1. Detect real tables
  const detectedTables = detectTables(lines, hLines, vLines, contentLeft, contentRight)
  const tableStartMap = new Map<number, DetectedTable>(detectedTables.map((t) => [t.startIdx, t]))
  const tableLineSet = new Set<number>()
  for (const t of detectedTables) {
    for (let r = t.startIdx; r <= t.endIdx; r++) tableLineSet.add(r)
  }

  // 2. Detect vector figure/chart gaps directly above "Gambar X." / "Figure X." captions if no raster image already covers that gap
  const figureBoxes: FigureBox[] = [...imageBoxes]
  for (let i = 0; i < lines.length; i++) {
    if (tableLineSet.has(i)) continue
    const txt = lines[i].items
      .map((x) => x.str)
      .join(' ')
      .trim()
    if (/^(Gambar|Figure|Fig\.?|Grafik)\s+\d+/i.test(txt)) {
      const capY = lines[i].y + lines[i].size + 4
      const prevY = i > 0 ? lines[i - 1].y - 6 : pageH - marginTop
      const gap = prevY - capY
      if (gap >= 75) {
        const covered = figureBoxes.some((b) => b.y1 < prevY && b.y2 > capY)
        if (!covered) {
          figureBoxes.push({
            x1: contentLeft,
            x2: contentRight,
            y1: capY,
            y2: prevY,
            width: contentRight - contentLeft,
            height: gap,
          })
        }
      }
    }
  }
  figureBoxes.sort((a, b) => b.y2 - a.y2)

  // 3. Build unified ordered blocks (paragraphs + real tables)
  const blocks: InternalBlock[] = []
  let prevY: number | null = null

  const nonTableRules = longHRules.filter((r) => !detectedTables.some((t) => r.y >= t.yBot - 8 && r.y <= t.yTop + 8))

  const buildStructuredLine = (line: VisualLine) => {
    const tabGapThreshold = Math.max(28, line.size * 3.0)
    const clusters: RawTextItem[][] = [[line.items[0]]]
    for (let k = 1; k < line.items.length; k++) {
      const prev = line.items[k - 1]
      const cur = line.items[k]
      if (cur.x0 - prev.x1 > tabGapThreshold) clusters.push([cur])
      else clusters[clusters.length - 1].push(cur)
    }

    const runs: DocxTextRun[] = []
    const tabs: DocxTabStop[] = []
    for (let ci = 0; ci < clusters.length; ci++) {
      const cl = clusters[ci]
      const clMinX = cl[0].x0
      const clMaxX = Math.max(...cl.map((i) => i.x1))
      const isRightCol = ci === clusters.length - 1 && clusters.length === 2 && contentRight - clMaxX <= 24
      if (ci > 0) {
        tabs.push({
          align: isRightCol ? 'right' : 'left',
          pos_pt: isRightCol ? +contentW.toFixed(1) : +Math.max(12, clMinX - contentLeft).toFixed(1),
        })
      }
      const clRuns = itemsToRuns(cl)
      if (ci > 0 && clRuns.length) clRuns[0].tab_before = true
      runs.push(...clRuns)
    }

    const mergedRuns = mergeAdjacentRuns(runs)
    const fullText = mergedRuns
      .map((r) => r.text)
      .join('')
      .trim()
    const totalLen = Math.max(1, fullText.length)
    const boldChars = mergedRuns.filter((r) => r.bold).reduce((s, r) => s + r.text.length, 0)
    const italicChars = mergedRuns.filter((r) => r.italic).reduce((s, r) => s + r.text.length, 0)

    const leftGap = Math.max(0, line.minX - contentLeft)
    const rightGap = Math.max(0, contentRight - line.maxX)
    const lineW = line.maxX - line.minX
    let align: TextAlign = 'left'
    let indent = 0

    if (tabs.length === 0) {
      if (Math.abs(leftGap - rightGap) <= 14 && leftGap >= 16 && lineW < contentW * 0.88) {
        align = 'center'
      } else if (rightGap <= 10 && leftGap > contentW * 0.42) {
        align = 'right'
      } else if (leftGap >= 6) {
        indent = +leftGap.toFixed(1)
      }
    } else if (leftGap >= 6) {
      indent = +leftGap.toFixed(1)
    }

    let bottom_border = false
    let border_color = ''
    for (const r of nonTableRules) {
      const dist = line.y - r.y
      if (dist > 0.5 && dist <= Math.max(18, line.size * 1.5)) {
        bottom_border = true
        border_color = r.color || '1E293B'
        break
      }
    }

    return {
      y: line.y,
      minX: line.minX,
      maxX: line.maxX,
      size: line.size,
      align,
      indent,
      tabs,
      runs: mergedRuns,
      fullText,
      mainBold: boldChars / totalLen >= 0.65,
      mainItalic: italicChars / totalLen >= 0.65,
      bottom_border,
      border_color,
    }
  }

  let idx = 0
  while (idx < lines.length) {
    const tMeta = tableStartMap.get(idx)
    if (tMeta) {
      const tblBlock = buildTableBlock(lines, tMeta, prevY)
      blocks.push(tblBlock)
      prevY = lines[tMeta.endIdx].y
      idx = tMeta.endIdx + 1
      continue
    }
    if (tableLineSet.has(idx)) {
      idx++
      continue
    }

    const cur = buildStructuredLine(lines[idx])
    if (!cur.fullText) {
      idx++
      continue
    }

    const prevBlk = blocks[blocks.length - 1]
    const prev = prevBlk?.kind === 'paragraph' ? prevBlk : null
    const gapY = prev ? prev._lastY - cur.y : 0

    const canMerge =
      prev &&
      !prev.bottom_border &&
      prev.tabs.length === 0 &&
      cur.tabs.length === 0 &&
      prev.align === 'left' &&
      cur.align === 'left' &&
      Math.abs(prev.indent_left_pt - cur.indent) <= 4.5 &&
      Math.abs(prev._size - cur.size) <= 0.7 &&
      prev._bold === cur.mainBold &&
      prev._italic === cur.mainItalic &&
      gapY > 0 &&
      gapY <= prev._size * 1.65 &&
      prev._lastMaxX >= contentLeft + contentW * 0.72 &&
      !/^([•\-–—*]|\d+[.)])\s/.test(cur.fullText) &&
      !isCaptionOrHeading(cur.fullText) &&
      !isCaptionOrHeading(prev.runs.map((r) => r.text).join(''))

    if (canMerge) {
      const lastRun = prev.runs[prev.runs.length - 1]
      const firstRun = cur.runs[0]
      if (lastRun && firstRun && !lastRun.text.endsWith(' ') && !lastRun.text.endsWith('-') && !firstRun.text.startsWith(' ')) {
        firstRun.text = ' ' + firstRun.text
      }
      prev.runs = mergeAdjacentRuns([...prev.runs, ...cur.runs])
      prev._lastY = cur.y
      prev._lastMaxX = cur.maxX
      prev._yBot = cur.y
      if (cur.bottom_border) {
        prev.bottom_border = true
        prev.border_color = cur.border_color
      }
    } else {
      const spaceBefore = prevY != null ? +Math.max(0, Math.min(22, prevY - cur.y - cur.size * 1.35)).toFixed(1) : 0
      blocks.push({
        kind: 'paragraph',
        runs: cur.runs,
        align: cur.align,
        indent_left_pt: cur.indent,
        space_before_pt: spaceBefore,
        space_after_pt: cur.bottom_border ? 5.0 : 2.5,
        line_spacing_pt: +(cur.size * 1.32).toFixed(1),
        bottom_border: cur.bottom_border,
        border_color: cur.border_color,
        tabs: cur.tabs,
        _lastY: cur.y,
        _lastMaxX: cur.maxX,
        _size: cur.size,
        _bold: cur.mainBold,
        _italic: cur.mainItalic,
        _yTop: cur.y + cur.size,
        _yBot: cur.y,
      })
    }
    prevY = cur.y
    idx++
  }

  // Strip internal fields while keeping vertical coordinates for figure interleaving in ConvertDocTab
  const cleanBlocks: DocxPageBlock[] = blocks.map((blk): DocxPageBlock => {
    if (blk.kind === 'paragraph') {
      const { _lastY, _lastMaxX, _size, _bold, _italic, ...rest } = blk
      void _lastY
      void _lastMaxX
      void _size
      void _bold
      void _italic
      return rest
    }
    return blk
  })

  return {
    width_pt: +pageW.toFixed(2),
    height_pt: +pageH.toFixed(2),
    margin_left_pt: +marginLeft.toFixed(1),
    margin_right_pt: +marginRight.toFixed(1),
    margin_top_pt: +marginTop.toFixed(1),
    margin_bottom_pt: +marginBottom.toFixed(1),
    paragraphs: cleanBlocks.filter((b): b is DocxParagraphBlock => b.kind === 'paragraph'),
    blocks: cleanBlocks,
    figureBoxes,
    charCount: totalChars,
  }
}
