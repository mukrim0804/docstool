/**
 * High-fidelity PDF page layout extractor for PDF -> Word (.docx).
 * Extracts exact page size/margins, per-run font family/size/bold/italic,
 * horizontal divider rules from PDF drawing operators, alignment (center/right/left),
 * right-aligned tab stops (left + right columns on one line), left indentation,
 * and accurate paragraph breaks.
 */

function mulMat(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ]
}

function applyMat(m, x, y) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]
}

function rgbToHex(r, g, b) {
  const c = (v) =>
    Math.max(0, Math.min(255, Math.round(v <= 1 ? v * 255 : v)))
      .toString(16)
      .padStart(2, '0')
  return `${c(r)}${c(g)}${c(b)}`.toUpperCase()
}

/** Extract horizontal divider lines (rules) from pdf.js operator list. */
function extractHorizontalRules(opList, OPS, pageW) {
  const rules = []
  let ctm = [1, 0, 0, 1, 0, 0]
  const stack = []
  let strokeColor = '1E293B'
  let fillColor = '1E293B'
  const minRuleW = pageW * 0.25

  const pushRule = (x1, y1, x2, y2, color) => {
    const dx = Math.abs(x2 - x1)
    const dy = Math.abs(y2 - y1)
    if (dx >= minRuleW && dy <= 3.0) {
      const y = (y1 + y2) / 2
      const lx = Math.min(x1, x2)
      const rx = Math.max(x1, x2)
      if (!rules.some((r) => Math.abs(r.y - y) < 2.2 && Math.abs(r.x1 - lx) < 10)) {
        rules.push({ y, x1: lx, x2: rx, color })
      }
    }
  }

  let curX = 0
  let curY = 0
  const fns = opList.fnArray
  const args = opList.argsArray

  for (let i = 0; i < fns.length; i++) {
    const fn = fns[i]
    const a = args[i]
    if (fn === OPS.save) {
      stack.push(ctm.slice())
    } else if (fn === OPS.restore) {
      if (stack.length) ctm = stack.pop()
    } else if (fn === OPS.transform && a?.length === 6) {
      ctm = mulMat(ctm, a)
    } else if (fn === OPS.setStrokeRGBColor && a?.length >= 3) {
      strokeColor = rgbToHex(a[0], a[1], a[2])
    } else if (fn === OPS.setFillRGBColor && a?.length >= 3) {
      fillColor = rgbToHex(a[0], a[1], a[2])
    } else if (fn === OPS.setStrokeGray && a?.length >= 1) {
      strokeColor = rgbToHex(a[0], a[0], a[0])
    } else if (fn === OPS.setFillGray && a?.length >= 1) {
      fillColor = rgbToHex(a[0], a[0], a[0])
    } else if (fn === OPS.constructPath && Array.isArray(a?.[0]) && Array.isArray(a?.[1])) {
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
          pushRule(p1[0], p1[1], p2[0], p2[1], strokeColor)
          sx = nx
          sy = ny
        } else if (so === OPS.rectangle) {
          const rx = coords[ci++]
          const ry = coords[ci++]
          const rw = coords[ci++]
          const rh = coords[ci++]
          const p1 = applyMat(ctm, rx, ry)
          const p2 = applyMat(ctm, rx + rw, ry + rh)
          const boxW = Math.abs(p2[0] - p1[0])
          const boxH = Math.abs(p2[1] - p1[1])
          if (boxW >= minRuleW && boxH <= 4.5) {
            pushRule(Math.min(p1[0], p2[0]), (p1[1] + p2[1]) / 2, Math.max(p1[0], p2[0]), (p1[1] + p2[1]) / 2, fillColor)
          }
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
    } else if (fn === OPS.moveTo && a?.length >= 2) {
      curX = a[0]
      curY = a[1]
    } else if (fn === OPS.lineTo && a?.length >= 2) {
      const p1 = applyMat(ctm, curX, curY)
      const p2 = applyMat(ctm, a[0], a[1])
      pushRule(p1[0], p1[1], p2[0], p2[1], strokeColor)
      curX = a[0]
      curY = a[1]
    } else if (fn === OPS.rectangle && a?.length >= 4) {
      const p1 = applyMat(ctm, a[0], a[1])
      const p2 = applyMat(ctm, a[0] + a[2], a[1] + a[3])
      if (Math.abs(p2[0] - p1[0]) >= minRuleW && Math.abs(p2[1] - p1[1]) <= 4.5) {
        pushRule(Math.min(p1[0], p2[0]), (p1[1] + p2[1]) / 2, Math.max(p1[0], p2[0]), (p1[1] + p2[1]) / 2, fillColor)
      }
    }
  }
  return rules
}

/** Resolve actual font family, bold, and italic flags from pdf.js commonObjs + styles. */
function resolveFont(page, styles, fontName) {
  let raw = fontName || ''
  let obj = null
  try {
    if (fontName && page.commonObjs?.has(fontName)) {
      obj = page.commonObjs.get(fontName)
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

function mergeAdjacentRuns(runs) {
  const out = []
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

/**
 * Extract structured, layout-preserving page representation for Rust `buildDocx`.
 */
export async function extractPageLayout(page, OPS) {
  const vp = page.getViewport({ scale: 1.0 })
  const pageW = vp.width
  const pageH = vp.height

  // Calling getOperatorList first ensures font objects in commonObjs are populated
  let rules = []
  try {
    const opList = await page.getOperatorList()
    rules = extractHorizontalRules(opList, OPS, pageW)
  } catch {}

  const tc = await page.getTextContent()
  const styles = tc.styles || {}
  const fontCache = new Map()
  const getFont = (fn) => {
    if (!fontCache.has(fn)) fontCache.set(fn, resolveFont(page, styles, fn))
    return fontCache.get(fn)
  }

  const rawItems = []
  for (const it of tc.items) {
    if (!it.str || !it.str.trim()) continue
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
      charCount: 0,
    }
  }

  // Estimate page content boundaries (including horizontal divider lines)
  const xsLeft = rawItems.map((i) => i.x0).concat(rules.map((r) => r.x1))
  const xsRight = rawItems.map((i) => i.x1).concat(rules.map((r) => r.x2))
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
  const lines = []
  for (const it of rawItems) {
    const last = lines[lines.length - 1]
    if (last && Math.abs(last.y - it.y) <= Math.max(2.6, Math.min(last.size, it.size) * 0.42)) {
      last.items.push(it)
      last.y = (last.y * (last.items.length - 1) + it.y) / last.items.length
    } else {
      lines.push({ y: it.y, size: it.size, items: [it] })
    }
  }

  // Convert each visual line into structured clusters, runs, alignment, tabs, and indent
  const structured = lines.map((line) => {
    line.items.sort((a, b) => a.x0 - b.x0)
    const minX = line.items[0].x0
    const maxX = Math.max(...line.items.map((i) => i.x1))
    const avgSize = +(line.items.reduce((s, i) => s + i.size, 0) / line.items.length).toFixed(1)

    // Split line into horizontal clusters separated by large gaps (e.g., Company Left <-> Date Right)
    const tabGapThreshold = Math.max(28, avgSize * 3.0)
    const clusters = [[line.items[0]]]
    for (let i = 1; i < line.items.length; i++) {
      const prev = line.items[i - 1]
      const cur = line.items[i]
      if (cur.x0 - prev.x1 > tabGapThreshold) {
        clusters.push([cur])
      } else {
        clusters[clusters.length - 1].push(cur)
      }
    }

    const runs = []
    const tabs = []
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

      for (let k = 0; k < cl.length; k++) {
        const it = cl[k]
        let txt = it.str
        if (k === 0) txt = txt.trimStart()
        if (k === cl.length - 1) txt = txt.trimEnd()
        if (k > 0) {
          const gap = it.x0 - cl[k - 1].x1
          const prevTxt = runs[runs.length - 1]?.text || ''
          if (gap > it.size * 0.14 && !prevTxt.endsWith(' ') && !txt.startsWith(' ')) {
            txt = ' ' + txt
          }
        }
        runs.push({
          text: txt,
          bold: it.bold,
          italic: it.italic,
          size_pt: it.size,
          font: it.font,
          color: '',
          tab_before: ci > 0 && k === 0,
        })
      }
    }

    const mergedRuns = mergeAdjacentRuns(runs)
    const fullText = mergedRuns.map((r) => r.text).join('').trim()
    const totalLen = Math.max(1, fullText.length)
    const boldChars = mergedRuns.filter((r) => r.bold).reduce((s, r) => s + r.text.length, 0)
    const italicChars = mergedRuns.filter((r) => r.italic).reduce((s, r) => s + r.text.length, 0)

    // Detect alignment & indentation
    const leftGap = Math.max(0, minX - contentLeft)
    const rightGap = Math.max(0, contentRight - maxX)
    const lineW = maxX - minX
    let align = 'left'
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

    return {
      y: line.y,
      minX,
      maxX,
      size: avgSize,
      align,
      indent,
      tabs,
      runs: mergedRuns,
      fullText,
      mainBold: boldChars / totalLen >= 0.65,
      mainItalic: italicChars / totalLen >= 0.65,
      bottom_border: false,
      border_color: '',
    }
  })

  // Attach horizontal divider lines to the visual line directly above each rule
  for (const r of rules) {
    let bestIdx = -1
    let bestDist = Infinity
    for (let i = 0; i < structured.length; i++) {
      const dist = structured[i].y - r.y
      if (dist > 0.5 && dist <= Math.max(18, structured[i].size * 1.5) && dist < bestDist) {
        bestDist = dist
        bestIdx = i
      }
    }
    if (bestIdx >= 0) {
      structured[bestIdx].bottom_border = true
      structured[bestIdx].border_color = r.color || '1E293B'
    }
  }

  // Merge wrapped lines into paragraphs WITHOUT breaking headings, right-tabs, centered headers, or distinct styles
  const paragraphs = []
  for (let i = 0; i < structured.length; i++) {
    const cur = structured[i]
    if (!cur.fullText) continue
    const prev = paragraphs[paragraphs.length - 1]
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
      !/^([•\-–—*]|\d+[.)])\s/.test(cur.fullText)

    if (canMerge) {
      const lastRun = prev.runs[prev.runs.length - 1]
      const firstRun = cur.runs[0]
      if (lastRun && firstRun && !lastRun.text.endsWith(' ') && !lastRun.text.endsWith('-') && !firstRun.text.startsWith(' ')) {
        firstRun.text = ' ' + firstRun.text
      }
      prev.runs = mergeAdjacentRuns([...prev.runs, ...cur.runs])
      prev._lastY = cur.y
      prev._lastMaxX = cur.maxX
      if (cur.bottom_border) {
        prev.bottom_border = true
        prev.border_color = cur.border_color
      }
    } else {
      const spaceBefore = prev ? +Math.max(0, Math.min(22, gapY - prev._size * 1.35)).toFixed(1) : 0
      paragraphs.push({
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
      })
    }
  }

  return {
    width_pt: +pageW.toFixed(2),
    height_pt: +pageH.toFixed(2),
    margin_left_pt: +marginLeft.toFixed(1),
    margin_right_pt: +marginRight.toFixed(1),
    margin_top_pt: +marginTop.toFixed(1),
    margin_bottom_pt: +marginBottom.toFixed(1),
    paragraphs: paragraphs.map(({ _lastY, _lastMaxX, _size, _bold, _italic, ...clean }) => clean),
    charCount: totalChars,
  }
}
