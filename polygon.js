// engine/polygon.js — 2D 异形多边形几何核心（凹多边形凸分解 + 膨胀间距 + SAT 穿透深度 + SVG/DXF 导入导出）

const EPS = 1e-6;

// ============================================================
// 基础几何运算
// ============================================================

export function polygonSignedArea(pts) {
  let a = 0;
  for (let i = 0, n = pts.length; i < n; i++) {
    const p1 = pts[i];
    const p2 = pts[(i + 1) % n];
    a += p1.x * p2.y - p2.x * p1.y;
  }
  return a * 0.5;
}

export function polygonArea(pts) {
  return Math.abs(polygonSignedArea(pts));
}

export function ensureCCW(pts) {
  const clean = removeDuplicateVertices(pts);
  if (clean.length < 3) return clean;
  return polygonSignedArea(clean) < 0 ? [...clean].reverse() : clean;
}

export function removeDuplicateVertices(pts, tol = 1e-4) {
  const out = [];
  for (const p of pts) {
    if (out.length === 0 || Math.hypot(p.x - out[out.length - 1].x, p.y - out[out.length - 1].y) > tol) {
      out.push({ x: Number(p.x), y: Number(p.y) });
    }
  }
  if (out.length > 2 && Math.hypot(out[0].x - out[out.length - 1].x, out[0].y - out[out.length - 1].y) <= tol) {
    out.pop();
  }
  // 去掉共线冗余顶点，显著加速 SAT 碰撞检测
  if (out.length <= 3) return out;
  const simplified = [];
  for (let i = 0; i < out.length; i++) {
    const prev = out[(i - 1 + out.length) % out.length];
    const cur = out[i];
    const next = out[(i + 1) % out.length];
    const cross = (cur.x - prev.x) * (next.y - cur.y) - (cur.y - prev.y) * (next.x - cur.x);
    if (Math.abs(cross) > 1e-4) simplified.push(cur);
  }
  return simplified.length >= 3 ? simplified : out;
}

export function computeBBox(pts) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY };
}

export function normalizePolygon(pts) {
  const ccw = ensureCCW(pts);
  const bb = computeBBox(ccw);
  return ccw.map(p => ({
    x: Math.round((p.x - bb.minX) * 1000) / 1000,
    y: Math.round((p.y - bb.minY) * 1000) / 1000
  }));
}

export function rotatePolygon(pts, angleDeg) {
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const rot = pts.map(p => ({ x: p.x * cos - p.y * sin, y: p.x * sin + p.y * cos }));
  const bb = computeBBox(rot);
  return rot.map(p => ({ x: p.x - bb.minX, y: p.y - bb.minY }));
}

export function translatePolygon(pts, dx, dy) {
  const out = new Array(pts.length);
  for (let i = 0; i < pts.length; i++) {
    out[i] = { x: pts[i].x + dx, y: pts[i].y + dy };
  }
  return out;
}

/**
 * 简易外扩偏移（用于激光切缝 / 安全出血边 spacing/2）
 * 对每个顶点沿相邻两边外法线的角平分线向外推 offset mm，并限制尖角斜接倍率 <= 2.2
 */
export function inflatePolygon(pts, offset) {
  if (!offset || offset <= 1e-6) return pts;
  const ccw = ensureCCW(pts);
  const n = ccw.length;
  if (n < 3) return ccw;
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    const pPrev = ccw[(i - 1 + n) % n];
    const pCur = ccw[i];
    const pNext = ccw[(i + 1) % n];

    const e1x = pCur.x - pPrev.x, e1y = pCur.y - pPrev.y;
    const l1 = Math.hypot(e1x, e1y) || 1;
    // CCW 多边形的外法线是 (ey, -ex)
    const n1x = e1y / l1, n1y = -e1x / l1;

    const e2x = pNext.x - pCur.x, e2y = pNext.y - pCur.y;
    const l2 = Math.hypot(e2x, e2y) || 1;
    const n2x = e2y / l2, n2y = -e2x / l2;

    let bx = n1x + n2x;
    let by = n1y + n2y;
    const bl = Math.hypot(bx, by);
    if (bl < 1e-6) {
      out[i] = { x: pCur.x + n1x * offset, y: pCur.y + n1y * offset };
    } else {
      bx /= bl;
      by /= bl;
      const dot = Math.max(0.45, bx * n1x + by * n1y);
      const dist = Math.min(offset / dot, offset * 2.2);
      out[i] = { x: pCur.x + bx * dist, y: pCur.y + by * dist };
    }
  }
  return out;
}

// ============================================================
// 凹多边形耳切三角化 + 凸块合并（保证复杂异形件 SAT 100% 精确！）
// ============================================================

function cross2(a, b, c) {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function pointInTriangle(p, a, b, c) {
  const c1 = cross2(a, b, p);
  const c2 = cross2(b, c, p);
  const c3 = cross2(c, a, p);
  return c1 >= -1e-6 && c2 >= -1e-6 && c3 >= -1e-6;
}

export function isConvexPolygon(pts) {
  const n = pts.length;
  if (n < 3) return true;
  for (let i = 0; i < n; i++) {
    if (cross2(pts[i], pts[(i + 1) % n], pts[(i + 2) % n]) < -1e-5) return false;
  }
  return true;
}

export function decomposeConvex(pts) {
  const ccw = ensureCCW(pts);
  if (ccw.length <= 3 || isConvexPolygon(ccw)) return [ccw];

  // 耳切法三角化
  const indices = ccw.map((_, i) => i);
  const triangles = [];
  let guard = indices.length * indices.length + 10;

  while (indices.length > 3 && guard-- > 0) {
    let earFound = false;
    const m = indices.length;
    for (let i = 0; i < m; i++) {
      const iPrev = indices[(i - 1 + m) % m];
      const iCur = indices[i];
      const iNext = indices[(i + 1) % m];
      const a = ccw[iPrev], b = ccw[iCur], c = ccw[iNext];
      if (cross2(a, b, c) <= 1e-5) continue; // 凹角或共线

      let hasInside = false;
      for (let j = 0; j < m; j++) {
        const idx = indices[j];
        if (idx === iPrev || idx === iCur || idx === iNext) continue;
        if (pointInTriangle(ccw[idx], a, b, c)) {
          hasInside = true;
          break;
        }
      }
      if (!hasInside) {
        triangles.push([a, b, c]);
        indices.splice(i, 1);
        earFound = true;
        break;
      }
    }
    if (!earFound) break;
  }
  if (indices.length === 3) {
    triangles.push([ccw[indices[0]], ccw[indices[1]], ccw[indices[2]]]);
  }
  if (triangles.length === 0) return [ccw];

  // 轻量级 Hertel-Mehlhorn 凸块合并：能合就合，把三角形数减半，大幅加速 SAT
  const polys = triangles.map(t => [...t]);
  let merged = true;
  while (merged && polys.length > 1) {
    merged = false;
    outer:
    for (let i = 0; i < polys.length; i++) {
      const pA = polys[i];
      for (let j = i + 1; j < polys.length; j++) {
        const pB = polys[j];
        // 找共享边（方向相反）
        for (let ai = 0; ai < pA.length; ai++) {
          const a1 = pA[ai], a2 = pA[(ai + 1) % pA.length];
          for (let bi = 0; bi < pB.length; bi++) {
            const b1 = pB[bi], b2 = pB[(bi + 1) % pB.length];
            if (Math.hypot(a1.x - b2.x, a1.y - b2.y) < 1e-4 && Math.hypot(a2.x - b1.x, a2.y - b1.y) < 1e-4) {
              // 拼成候选多边形
              const cand = [];
              for (let k = 0; k <= ai; k++) cand.push(pA[k]);
              for (let k = 1; k < pB.length - 1; k++) cand.push(pB[(bi + 1 + k) % pB.length]);
              for (let k = ai + 1; k < pA.length; k++) cand.push(pA[k]);
              const clean = removeDuplicateVertices(cand);
              if (clean.length >= 3 && isConvexPolygon(clean)) {
                polys[i] = clean;
                polys.splice(j, 1);
                merged = true;
                break outer;
              }
            }
          }
        }
      }
    }
  }
  return polys;
}

// ============================================================
// 高速 SAT 穿透深度与最小推出向量（MTV）
// ============================================================

export function precomputeConvexMeta(convexList) {
  return convexList.map(pts => {
    const axes = [];
    for (let i = 0; i < pts.length; i++) {
      const p1 = pts[i], p2 = pts[(i + 1) % pts.length];
      const ex = p2.x - p1.x, ey = p2.y - p1.y;
      const len = Math.hypot(ex, ey);
      if (len > 1e-8) axes.push({ x: ey / len, y: -ex / len });
    }
    const bb = computeBBox(pts);
    return { pts, axes, bb, area: polygonArea(pts) };
  });
}

/**
 * 计算两个已平移凸块的 SAT 穿透深度与推开方向 (nx, ny)（将 A 推出 B 的方向）
 */
export function satConvexDepth(metaA, ax, ay, metaB, bx, by) {
  // 极速 AABB 过滤
  if (metaA.bb.maxX + ax <= metaB.bb.minX + bx + 1e-6 ||
      metaB.bb.maxX + bx <= metaA.bb.minX + ax + 1e-6 ||
      metaA.bb.maxY + ay <= metaB.bb.minY + by + 1e-6 ||
      metaB.bb.maxY + by <= metaA.bb.minY + ay + 1e-6) {
    return null;
  }

  let minOverlap = Infinity;
  let mtvX = 0;
  let mtvY = 0;

  const ptsA = metaA.pts;
  const ptsB = metaB.pts;

  for (let pass = 0; pass < 2; pass++) {
    const axes = pass === 0 ? metaA.axes : metaB.axes;
    for (let i = 0; i < axes.length; i++) {
      const nx = axes[i].x;
      const ny = axes[i].y;

      let minA = Infinity, maxA = -Infinity;
      for (let k = 0; k < ptsA.length; k++) {
        const pr = (ptsA[k].x + ax) * nx + (ptsA[k].y + ay) * ny;
        if (pr < minA) minA = pr;
        if (pr > maxA) maxA = pr;
      }

      let minB = Infinity, maxB = -Infinity;
      for (let k = 0; k < ptsB.length; k++) {
        const pr = (ptsB[k].x + bx) * nx + (ptsB[k].y + by) * ny;
        if (pr < minB) minB = pr;
        if (pr > maxB) maxB = pr;
      }

      const overlap = Math.min(maxA, maxB) - Math.max(minA, minB);
      if (overlap <= 1e-5) return null; // 严格分离
      if (overlap < minOverlap) {
        minOverlap = overlap;
        // 保证方向从 B 指向 A
        const cA = (minA + maxA) * 0.5;
        const cB = (minB + maxB) * 0.5;
        const sign = cA < cB ? -1 : 1;
        mtvX = nx * sign;
        mtvY = ny * sign;
      }
    }
  }

  return { depth: minOverlap, nx: mtvX, ny: mtvY };
}

// ============================================================
// 内置常用亚克力与异形轮廓生成器（毫米单位）
// ============================================================

export function makeRectPoly(w, h) {
  return [{ x: 0, y: 0 }, { x: w, y: 0 }, { x: w, y: h }, { x: 0, y: h }];
}

export function makeRoundedRectPoly(w, h, r = 8, segs = 3) {
  const rad = Math.min(r, w / 2 - 0.5, h / 2 - 0.5);
  const pts = [];
  const corners = [
    { cx: w - rad, cy: h - rad, a0: 0, a1: Math.PI / 2 },
    { cx: rad, cy: h - rad, a0: Math.PI / 2, a1: Math.PI },
    { cx: rad, cy: rad, a0: Math.PI, a1: 1.5 * Math.PI },
    { cx: w - rad, cy: rad, a0: 1.5 * Math.PI, a1: 2 * Math.PI }
  ];
  for (const c of corners) {
    for (let i = 0; i <= segs; i++) {
      const a = c.a0 + ((c.a1 - c.a0) * i) / segs;
      pts.push({ x: c.cx + Math.cos(a) * rad, y: c.cy + Math.sin(a) * rad });
    }
  }
  return normalizePolygon(pts);
}

export function makeLBracketPoly(w, h, legW, legH) {
  return normalizePolygon([
    { x: 0, y: 0 },
    { x: w, y: 0 },
    { x: w, y: legH },
    { x: legW, y: legH },
    { x: legW, y: h },
    { x: 0, y: h }
  ]);
}

export function makeUSlotPoly(w, h, slotW, slotDepth) {
  const side = (w - slotW) / 2;
  return normalizePolygon([
    { x: 0, y: 0 },
    { x: w, y: 0 },
    { x: w, y: h },
    { x: w - side, y: h },
    { x: w - side, y: h - slotDepth },
    { x: side, y: h - slotDepth },
    { x: side, y: h },
    { x: 0, y: h }
  ]);
}

/** 亚克力猫耳钥匙扣轮廓（含顶部挂孔耳凸，真实凹多边形） */
export function makeCatKeychainPoly(scale = 58) {
  const raw = [
    [0.50, 0.00], [0.58, 0.05], [0.57, 0.14], // 挂环耳凸
    [0.78, 0.04], [0.92, 0.28], [0.98, 0.56], // 右猫耳 + 右脸颊
    [0.88, 0.84], [0.68, 0.98], [0.50, 1.00], // 右下巴
    [0.32, 0.98], [0.12, 0.84], [0.02, 0.56], // 左下巴 + 左脸颊
    [0.08, 0.28], [0.22, 0.04], [0.43, 0.14], // 左猫耳
    [0.42, 0.05]
  ];
  return normalizePolygon(raw.map(([x, y]) => ({ x: x * scale, y: y * scale })));
}

/** 亚克力五角星挂件（强凹轮廓，极考验异形互嵌能力） */
export function makeStarKeychainPoly(outerR = 34, innerR = 15, points = 5) {
  const pts = [];
  for (let i = 0; i < points * 2; i++) {
    const r = i % 2 === 0 ? outerR : innerR;
    const a = (i * Math.PI) / points - Math.PI / 2;
    pts.push({ x: Math.cos(a) * r, y: Math.sin(a) * r });
  }
  return normalizePolygon(pts);
}

/** 亚克力云朵立牌/钥匙扣轮廓 */
export function makeCloudKeychainPoly(w = 72, h = 48) {
  const raw = [
    [0.18, 0.92], [0.84, 0.92], [0.96, 0.80], [0.98, 0.60],
    [0.88, 0.44], [0.76, 0.42], [0.72, 0.22], [0.56, 0.08],
    [0.38, 0.12], [0.30, 0.28], [0.16, 0.26], [0.04, 0.44],
    [0.02, 0.68], [0.08, 0.86]
  ];
  return normalizePolygon(raw.map(([x, y]) => ({ x: x * w, y: y * h })));
}

/** 亚克力拱门立牌底座 / 桌面展牌 */
export function makeArchStandeePoly(w = 110, h = 150) {
  const pts = [{ x: 0, y: h }, { x: w, y: h }, { x: w, y: w / 2 }];
  const segs = 10;
  for (let i = 0; i <= segs; i++) {
    const a = (i * Math.PI) / segs;
    pts.push({ x: w / 2 + Math.cos(a) * (w / 2), y: w / 2 - Math.sin(a) * (w / 2) });
  }
  return normalizePolygon(pts);
}

/** 亚克力蝴蝶结 / 谷子异形徽章 */
export function makeBadgeKeychainPoly(w = 64, h = 54) {
  const raw = [
    [0.00, 0.22], [0.22, 0.04], [0.42, 0.28], [0.50, 0.18],
    [0.58, 0.28], [0.78, 0.04], [1.00, 0.22], [0.94, 0.52],
    [1.00, 0.82], [0.76, 0.96], [0.56, 0.72], [0.50, 0.82],
    [0.44, 0.72], [0.24, 0.96], [0.00, 0.82], [0.06, 0.52]
  ];
  return normalizePolygon(raw.map(([x, y]) => ({ x: x * w, y: y * h })));
}

/** 亚克力异形手机支架侧板 */
export function makePhoneStandSidePoly(w = 95, h = 120) {
  const raw = [
    [0.00, 1.00], [1.00, 1.00], [1.00, 0.78], [0.80, 0.78],
    [0.74, 0.86], [0.56, 0.86], [0.46, 0.00], [0.26, 0.00],
    [0.34, 0.76], [0.00, 0.76]
  ];
  return normalizePolygon(raw.map(([x, y]) => ({ x: x * w, y: y * h })));
}

/** 钢板钣金：带安装耳凸的异形法兰/连接板 */
export function makeFlangePoly(size = 180) {
  const raw = [
    [0.35, 0.00], [0.65, 0.00], [0.72, 0.16], [0.88, 0.18],
    [1.00, 0.35], [1.00, 0.65], [0.84, 0.72], [0.82, 0.88],
    [0.65, 1.00], [0.35, 1.00], [0.28, 0.84], [0.12, 0.82],
    [0.00, 0.65], [0.00, 0.35], [0.16, 0.28], [0.18, 0.12]
  ];
  return normalizePolygon(raw.map(([x, y]) => ({ x: x * size, y: y * size })));
}

/** 钢板钣金：梯形加强筋 / 折弯角码 */
export function makeTrapezoidGussetPoly(w = 180, h = 120) {
  return normalizePolygon([
    { x: 0, y: h }, { x: w, y: h }, { x: w, y: h * 0.68 },
    { x: w * 0.35, y: 0 }, { x: 0, y: 0 }
  ]);
}

/** 钢板钣金：带缺口电箱面板/门板 */
export function makeNotchedPanelPoly(w = 340, h = 220, notchW = 90, notchH = 48) {
  return normalizePolygon([
    { x: 0, y: 0 }, { x: w - notchW, y: 0 }, { x: w - notchW, y: notchH },
    { x: w, y: notchH }, { x: w, y: h }, { x: 0, y: h }
  ]);
}

/** EVA / 珍珠棉：白酒/红酒礼盒瓶身凹槽内托轮廓 */
export function makeEvaBottleSlotPoly(w = 140, h = 290) {
  const raw = [
    [0.00, 0.00], [0.34, 0.00], [0.34, 0.28], [0.22, 0.38],
    [0.22, 0.90], [0.78, 0.90], [0.78, 0.38], [0.66, 0.28],
    [0.66, 0.00], [1.00, 0.00], [1.00, 1.00], [0.00, 1.00]
  ];
  return normalizePolygon(raw.map(([x, y]) => ({ x: x * w, y: y * h })));
}

/** EVA / 珍珠棉：T 形仪表防震卡垫 */
export function makeTShapePoly(w = 170, h = 150, stemW = 68, barH = 56) {
  const side = (w - stemW) / 2;
  return normalizePolygon([
    { x: 0, y: 0 }, { x: w, y: 0 }, { x: w, y: barH },
    { x: w - side, y: barH }, { x: w - side, y: h },
    { x: side, y: h }, { x: side, y: barH }, { x: 0, y: barH }
  ]);
}

/**
 * 批量解析中国工厂日常微信 / Excel 尺寸清单文本（返回 { items, skippedLines }，绝不静默丢单）
 * 全面支持：
 *   - 单位自动换算：30*40cm -> 300×400mm，1.2m*0.6m -> 1200×600mm，或表头含 (cm)/(m)
 *   - 三连乘区分厚度与数量：350*260*3mm 50个（忽略3mm厚度） vs 1200x600x10张（识别10张）
 *   - 全角字符/中文“乘”/分号连发/编号前缀（编号1：、①）/ 宽320 高260 50个
 *   - Excel Tab 分列（含表头自动映射、千分位 1,200、自动忽略序号/厚度/备注列）
 *   - 自动过滤微信闲聊、手机号、合计行与大板规格行，未标数量默认 1 件
 */
export function parseBatchTextToItems(text) {
  const toHalfWidth = str => str
    .replace(/[\uFF01-\uFF5E]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/\u3000/g, ' ')
    .replace(/[×✕✖＊]/g, '*')
    .replace(/乘/g, '*');

  const rawLines = String(text || '').split(/\r?\n/);
  const expandedLines = [];
  for (const raw of rawLines) {
    const t = toHalfWidth(raw).trim();
    if (!t) continue;
    // 非 Tab 表格文本，若分号两侧均含尺寸则自动拆行
    if (!t.includes('\t') && /[;；]/.test(t)) {
      const parts = t.split(/[;；]+/).map(s => s.trim()).filter(Boolean);
      if (parts.length > 1 && parts.filter(p => /\d+(?:\.\d+)?\s*[*xX]\s*\d+/.test(p)).length >= 2) {
        expandedLines.push(...parts);
        continue;
      }
    }
    expandedLines.push(t);
  }

  const items = [];
  const skippedLines = [];
  let globalUnitMult = 1; // 默认 mm；若表头写 (cm) 则自动变 10
  let tabHeaderMap = null;

  const unitMultOf = u => {
    if (!u) return globalUnitMult;
    const lu = u.toLowerCase();
    if (lu === 'cm' || lu === '厘米' || lu === '公分') return 10;
    if (lu === 'm' || lu === '米') return 1000;
    return 1;
  };

  for (let li = 0; li < expandedLines.length; li++) {
    const line = expandedLines[li];

    // 1. 检测表头行与全局单位
    if (/^(?:序号|编号|品名|名称|零件|规格|长度|宽度)/i.test(line) && !/\d{2,}/.test(line)) {
      if (/\(cm\)|（cm）|厘米|公分/i.test(line)) globalUnitMult = 10;
      else if (/\(m\)|（m）|单位[:：]?米/i.test(line)) globalUnitMult = 1000;
      if (line.includes('\t')) {
        const headers = line.split('\t').map(s => s.trim());
        tabHeaderMap = { name: -1, w: -1, h: -1, qty: -1, size: -1 };
        headers.forEach((h, idx) => {
          if (/品名|名称|零件|名称|项目/i.test(h) && tabHeaderMap.name === -1) tabHeaderMap.name = idx;
          else if (/规格|尺寸/i.test(h)) tabHeaderMap.size = idx;
          else if (/^长|宽|width|^w\b/i.test(h) && tabHeaderMap.w === -1) tabHeaderMap.w = idx;
          else if (/^高|宽|长|height|^h\b|顺纹/i.test(h) && tabHeaderMap.h === -1 && idx !== tabHeaderMap.w) tabHeaderMap.h = idx;
          else if (/数量|件数|片数|qty/i.test(h)) tabHeaderMap.qty = idx;
        });
      }
      continue;
    }

    // 2. 过滤微信废话、大板规格说明、合计行、手机号行
    if (/(?:大板|原板|板材规格|合计|总计|小计|电话|手机|微信|地址|联系)/i.test(line) || /\b1[3-9]\d{9}\b/.test(line)) {
      skippedLines.push({ line, reason: '非零件明细（大板说明/合计/联系方式）' });
      continue;
    }

    // 3. Excel Tab 制表符严格分列模式
    if (line.includes('\t')) {
      const cols = line.split('\t').map(s => s.trim());
      const parseNum = s => {
        if (!s) return NaN;
        const m = s.replace(/,/g, '').match(/^(\d+(?:\.\d+)?)\s*(mm|cm|m|厘米|公分|米)?/i);
        return m ? Number(m[1]) * (m[2] ? unitMultOf(m[2]) : globalUnitMult) : NaN;
      };
      const parseIntClean = s => {
        if (!s) return NaN;
        const m = s.replace(/,/g, '').match(/(\d+)/);
        return m ? parseInt(m[1], 10) : NaN;
      };

      if (tabHeaderMap && tabHeaderMap.w >= 0 && tabHeaderMap.h >= 0) {
        const w = Math.round(parseNum(cols[tabHeaderMap.w]));
        const h = Math.round(parseNum(cols[tabHeaderMap.h]));
        const need = tabHeaderMap.qty >= 0 ? (parseIntClean(cols[tabHeaderMap.qty]) || 1) : 1;
        const label = (tabHeaderMap.name >= 0 && cols[tabHeaderMap.name]) ? cols[tabHeaderMap.name] : `零件${items.length + 1}`;
        if (w >= 10 && h >= 10) { items.push({ label, w, h, need }); continue; }
      }

      // 无表头 Tab 分列：若首列是纯序号 1,2,3... 且后面还有名称和数字，跳过首列
      let startCol = 0;
      if (cols.length >= 4 && /^\d{1,3}$/.test(cols[0]) && Number(cols[0]) <= 200 && cols[1] && !/^\d+$/.test(cols[1])) {
        startCol = 1;
      }
      const rest = cols.slice(startCol);
      const sizeColIdx = rest.findIndex(c => /\d+(?:\.\d+)?\s*[*xX]\s*\d+/.test(c));
      if (sizeColIdx >= 0) {
        const sub = parseSingleWechatLine(rest.join(' '), items.length, unitMultOf);
        if (sub) { items.push(sub); continue; }
      }
      const numCols = [];
      let label = '';
      for (let ci = 0; ci < rest.length; ci++) {
        const c = rest[ci];
        if (!c) continue;
        if (!label && !/^\d/.test(c)) { label = c; continue; }
        const clean = c.replace(/,/g, '');
        if (/mm|厚/i.test(clean) && parseNum(clean) <= 30 && rest.length >= 4) continue; // 忽略厚度列
        const v = parseNum(clean);
        if (Number.isFinite(v) && v > 0) numCols.push({ raw: clean, val: v, intVal: parseIntClean(clean) });
      }
      if (numCols.length >= 2) {
        const w = Math.round(numCols[0].val);
        const h = Math.round(numCols[1].val);
        const need = numCols.length >= 3 ? Math.max(1, numCols[2].intVal || 1) : 1;
        if (w >= 10 && h >= 10) {
          items.push({ label: label || `零件${items.length + 1}`, w, h, need });
          continue;
        }
      }
      skippedLines.push({ line, reason: '未识别出有效尺寸（至少需长和宽 ≥ 10mm）' });
      continue;
    }

    // 4. 常规微信/自由文本行解析
    const parsed = parseSingleWechatLine(line, items.length, unitMultOf);
    if (parsed) items.push(parsed);
    else skippedLines.push({ line, reason: '未识别出有效长×宽尺寸' });
  }

  return { items, skippedLines };
}

function parseSingleWechatLine(line, curCount, unitMultOf) {
  const stripped = line
    .replace(/^(?:编号|序号|No\.?)?\s*[(\[（]?\d+[)\]）]?[.、:：\s-]+/i, '')
    .replace(/^[①-⑳]\s*/, '')
    .trim();

  // 模式 A：三连乘 a*b*c（智能区分 c 是厚度还是数量！）
  const triMatch = stripped.match(/(\d+(?:\.\d+)?)\s*(mm|cm|m|厘米|公分|米)?\s*[*xX]\s*(\d+(?:\.\d+)?)\s*(mm|cm|m|厘米|公分|米)?\s*[*xX]\s*(\d+(?:\.\d+)?)\s*(mm|厚|T|个|件|片|张|套|块|条|只|支|pcs)?/i);
  if (triMatch) {
    const uShared = triMatch[4] || triMatch[2] || '';
    const w = Math.round(Number(triMatch[1]) * unitMultOf(triMatch[2] || uShared));
    const h = Math.round(Number(triMatch[3]) * unitMultOf(triMatch[4] || uShared));
    const cVal = Number(triMatch[5]);
    const cUnit = (triMatch[6] || '').toLowerCase();
    const before = stripped.slice(0, triMatch.index).replace(/[,，:：-]+$/g, '').trim();
    const after = stripped.slice(triMatch.index + triMatch[0].length).trim();

    let need = 1;
    const isThickness = cUnit === 'mm' || cUnit === '厚' || cUnit === 't';
    const afterQty = after.match(/(?:数量|共|要|x|\*)?\s*(\d+)\s*(?:个|件|片|张|套|块|条|只|支|pcs)?/i);
    if (isThickness) {
      need = afterQty ? Math.max(1, parseInt(afterQty[1], 10)) : 1;
    } else if (afterQty && /(?:个|件|片|张|套|块|条|只|支|pcs|数量|共|要)/i.test(after)) {
      need = Math.max(1, parseInt(afterQty[1], 10));
    } else {
      need = Math.max(1, Math.round(cVal));
    }
    if (w >= 10 && h >= 10) {
      return { label: cleanPartLabel(before, curCount), w, h, need };
    }
  }

  // 模式 B：两连乘 a*b（含各自或后缀单位）
  const biMatch = stripped.match(/(\d+(?:\.\d+)?)\s*(mm|cm|m|厘米|公分|米)?\s*[*xX]\s*(\d+(?:\.\d+)?)\s*(mm|cm|m|厘米|公分|米)?/i);
  if (biMatch) {
    const uShared = biMatch[4] || biMatch[2] || '';
    const w = Math.round(Number(biMatch[1]) * unitMultOf(biMatch[2] || uShared));
    const h = Math.round(Number(biMatch[3]) * unitMultOf(biMatch[4] || uShared));
    const before = stripped.slice(0, biMatch.index).replace(/[,，:：-]+$/g, '').trim();
    const after = stripped.slice(biMatch.index + biMatch[0].length).trim();
    const need = extractQtyFromText(after, before);
    if (w >= 10 && h >= 10) {
      return { label: cleanPartLabel(before, curCount), w, h, need };
    }
  }

  // 模式 C：显式键值 "宽320 高260 50个" 或 "长500 宽300 20张"
  const kvW = stripped.match(/(?:宽|长|L|W)\s*[:：=]?\s*(\d+(?:\.\d+)?)\s*(mm|cm|m|厘米|公分|米)?/i);
  if (kvW) {
    const afterFirst = stripped.slice(kvW.index + kvW[0].length);
    const kvH = afterFirst.match(/(?:高|宽|长|H|D|W)\s*[:：=]?\s*(\d+(?:\.\d+)?)\s*(mm|cm|m|厘米|公分|米)?/i);
    if (kvH) {
      const w = Math.round(Number(kvW[1]) * unitMultOf(kvW[2]));
      const h = Math.round(Number(kvH[1]) * unitMultOf(kvH[2]));
      const prefix = stripped.slice(0, kvW.index).trim();
      const suffix = afterFirst.slice(kvH.index + kvH[0].length).trim();
      const need = extractQtyFromText(suffix, prefix);
      if (w >= 10 && h >= 10) {
        return { label: cleanPartLabel(prefix, curCount), w, h, need };
      }
    }
  }

  // 模式 D：逗号/空格分列 "底板, 380, 250, 80"
  const cols = stripped.replace(/,/g, ' ').split(/\s+/).filter(Boolean);
  const nums = [];
  let label = '';
  for (const col of cols) {
    if (!label && !/^\d/.test(col)) { label = col; continue; }
    const m = col.match(/^(\d+(?:\.\d+)?)(mm|cm|m|厘米|公分|米|个|件|片|张|套|块)?$/i);
    if (m) nums.push({ val: Number(m[1]), unit: m[2] || '' });
  }
  if (nums.length >= 2) {
    const w = Math.round(nums[0].val * unitMultOf(nums[0].unit));
    const h = Math.round(nums[1].val * unitMultOf(nums[1].unit));
    const need = nums.length >= 3 ? Math.max(1, Math.round(nums[2].val)) : 1;
    if (w >= 10 && h >= 10) {
      return { label: cleanPartLabel(label, curCount), w, h, need };
    }
  }
  return null;
}

function extractQtyFromText(after, before) {
  // 优先匹配带明确量词或引导词的数量，跳过紧跟 mm/厚/g/度 的材质参数
  const clean = s => s.replace(/\d+(?:\.\d+)?\s*(?:mm|cm|m|厚|g|克|度|°|T)\b/gi, '');
  const a = clean(after || '');
  const b = clean(before || '');
  const mExplicit = a.match(/(?:数量|共|要|[*xX])?\s*(\d+)\s*(?:个|件|片|张|套|块|条|只|支|pcs)/i)
    || b.match(/(?:数量|共|要)\s*(\d+)\s*(?:个|件|片|张|套|块|条|只|支|pcs)/i);
  if (mExplicit) return Math.max(1, parseInt(mExplicit[1], 10));
  const mPlain = a.replace(/,/g, '').match(/\b(\d+)\b/);
  return mPlain ? Math.max(1, parseInt(mPlain[1], 10)) : 1;
}

function cleanPartLabel(raw, curCount) {
  const s = (raw || '').replace(/^\d+(?:\.\d+)?\s*(?:mm|厚)\s*/i, '').replace(/[,，:：-]+$/g, '').trim();
  return s || `零件${curCount + 1}`;
}

// ============================================================
// SVG 导入解析（支持 polygon / polyline / rect / circle / path）
// ============================================================

function sampleCubic(p0, p1, p2, p3, steps = 6) {
  const pts = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps, mt = 1 - t;
    pts.push({
      x: mt * mt * mt * p0.x + 3 * mt * mt * t * p1.x + 3 * mt * t * t * p2.x + t * t * t * p3.x,
      y: mt * mt * mt * p0.y + 3 * mt * mt * t * p1.y + 3 * mt * t * t * p2.y + t * t * t * p3.y
    });
  }
  return pts;
}

function sampleQuad(p0, p1, p2, steps = 5) {
  const pts = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps, mt = 1 - t;
    pts.push({
      x: mt * mt * p0.x + 2 * mt * t * p1.x + t * t * p2.x,
      y: mt * mt * p0.y + 2 * mt * t * p1.y + t * t * p2.y
    });
  }
  return pts;
}

export function parseSvgPathD(d) {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g);
  if (!tokens) return [];
  const polys = [];
  let cur = [];
  let cx = 0, cy = 0, sx = 0, sy = 0;
  let cmd = '';
  let i = 0;
  const num = () => Number(tokens[i++]);

  while (i < tokens.length) {
    if (/^[a-zA-Z]$/.test(tokens[i])) {
      cmd = tokens[i++];
    }
    if (cmd === 'M' || cmd === 'm') {
      if (cur.length >= 3) polys.push(cur);
      cur = [];
      const x = num(), y = num();
      cx = cmd === 'm' ? cx + x : x;
      cy = cmd === 'm' ? cy + y : y;
      sx = cx; sy = cy;
      cur.push({ x: cx, y: cy });
      cmd = cmd === 'm' ? 'l' : 'L';
    } else if (cmd === 'L' || cmd === 'l') {
      const x = num(), y = num();
      cx = cmd === 'l' ? cx + x : x;
      cy = cmd === 'l' ? cy + y : y;
      cur.push({ x: cx, y: cy });
    } else if (cmd === 'H' || cmd === 'h') {
      const x = num();
      cx = cmd === 'h' ? cx + x : x;
      cur.push({ x: cx, y: cy });
    } else if (cmd === 'V' || cmd === 'v') {
      const y = num();
      cy = cmd === 'v' ? cy + y : y;
      cur.push({ x: cx, y: cy });
    } else if (cmd === 'C' || cmd === 'c') {
      const x1 = num(), y1 = num(), x2 = num(), y2 = num(), x = num(), y = num();
      const rel = cmd === 'c';
      const p0 = { x: cx, y: cy };
      const p1 = { x: rel ? cx + x1 : x1, y: rel ? cy + y1 : y1 };
      const p2 = { x: rel ? cx + x2 : x2, y: rel ? cy + y2 : y2 };
      const p3 = { x: rel ? cx + x : x, y: rel ? cy + y : y };
      cur.push(...sampleCubic(p0, p1, p2, p3));
      cx = p3.x; cy = p3.y;
    } else if (cmd === 'Q' || cmd === 'q') {
      const x1 = num(), y1 = num(), x = num(), y = num();
      const rel = cmd === 'q';
      const p0 = { x: cx, y: cy };
      const p1 = { x: rel ? cx + x1 : x1, y: rel ? cy + y1 : y1 };
      const p2 = { x: rel ? cx + x : x, y: rel ? cy + y : y };
      cur.push(...sampleQuad(p0, p1, p2));
      cx = p2.x; cy = p2.y;
    } else if (cmd === 'Z' || cmd === 'z') {
      cx = sx; cy = sy;
      if (cur.length >= 3) polys.push(cur);
      cur = [];
      cmd = '';
    } else {
      i++;
    }
  }
  if (cur.length >= 3) polys.push(cur);
  return polys.map(normalizePolygon).filter(p => p.length >= 3 && polygonArea(p) > 1);
}

export function parseSvgToPolygons(svgText, defaultLabel = 'SVG件') {
  const results = [];
  let idx = 1;

  // <polygon points="..."/>
  const polyRegex = /<(?:polygon|polyline)[^>]*\bpoints=["']([^"']+)["'][^>]*>/gi;
  let m;
  while ((m = polyRegex.exec(svgText)) !== null) {
    const nums = m[1].trim().split(/[\s,]+/).map(Number).filter(Number.isFinite);
    const pts = [];
    for (let i = 0; i + 1 < nums.length; i += 2) pts.push({ x: nums[i], y: nums[i + 1] });
    const norm = normalizePolygon(pts);
    if (norm.length >= 3 && polygonArea(norm) > 1) {
      results.push({ label: `${defaultLabel}-${idx++}`, points: norm });
    }
  }

  // <rect width="..." height="..."/>
  const rectRegex = /<rect\b([^>]*?)>/gi;
  while ((m = rectRegex.exec(svgText)) !== null) {
    const attrs = m[1];
    const wm = attrs.match(/\bwidth=["']([\d.]+)/i);
    const hm = attrs.match(/\bheight=["']([\d.]+)/i);
    if (wm && hm) {
      const w = Number(wm[1]), h = Number(hm[1]);
      if (w > 1 && h > 1) results.push({ label: `${defaultLabel}-${idx++}`, points: makeRectPoly(w, h) });
    }
  }

  // <circle r="..."/>
  const circleRegex = /<circle\b([^>]*?)>/gi;
  while ((m = circleRegex.exec(svgText)) !== null) {
    const rm = m[1].match(/\br=["']([\d.]+)/i);
    if (rm) {
      const r = Number(rm[1]);
      if (r > 1) {
        const pts = [];
        for (let i = 0; i < 16; i++) {
          const a = (i * 2 * Math.PI) / 16;
          pts.push({ x: Math.cos(a) * r, y: Math.sin(a) * r });
        }
        results.push({ label: `${defaultLabel}-${idx++}`, points: normalizePolygon(pts) });
      }
    }
  }

  // <path d="..."/>
  const pathRegex = /<path\b[^>]*\bd=["']([^"']+)["'][^>]*>/gi;
  while ((m = pathRegex.exec(svgText)) !== null) {
    const polys = parseSvgPathD(m[1]);
    for (const p of polys) {
      results.push({ label: `${defaultLabel}-${idx++}`, points: p });
    }
  }

  return results;
}

// ============================================================
// 简易 DXF LWPOLYLINE 导入 & 工业标准 DXF / SVG 矢量导出
// ============================================================

export function parseDxfToPolygons(dxfText, defaultLabel = 'DXF件') {
  const lines = dxfText.split(/\r?\n/).map(s => s.trim());
  const polys = [];
  let inPoly = false;
  let cur = [];
  let pendingX = null;

  for (let i = 0; i + 1 < lines.length; i += 2) {
    const code = lines[i];
    const val = lines[i + 1];
    if (code === '0') {
      if (val === 'VERTEX') continue; // R12 POLYLINE 内 VERTEX 继续追加到当前多边形
      if (inPoly && cur.length >= 3) {
        const norm = normalizePolygon(cur);
        if (norm.length >= 3 && polygonArea(norm) > 1) polys.push({ label: `${defaultLabel}-${polys.length + 1}`, points: norm });
      }
      inPoly = val === 'LWPOLYLINE' || val === 'POLYLINE';
      cur = [];
      pendingX = null;
    } else if (inPoly) {
      if (code === '10') pendingX = Number(val);
      else if (code === '20' && pendingX !== null) {
        if (!(pendingX === 0 && Number(val) === 0 && cur.length === 0 && lines[i - 3] !== 'VERTEX' && lines[i - 5] === 'POLYLINE')) {
          cur.push({ x: pendingX, y: Number(val) });
        }
        pendingX = null;
      }
    }
  }
  if (inPoly && cur.length >= 3) {
    const norm = normalizePolygon(cur);
    if (norm.length >= 3 && polygonArea(norm) > 1) polys.push({ label: `${defaultLabel}-${polys.length + 1}`, points: norm });
  }
  return polys;
}

/**
 * 工业 CAM 100% 兼容 R12 (AC1009) DXF 导出：
 *   - 兼容 AutoCAD / 柏楚 CypCut / 睿达 RDWorks / LightBurn / CorelDRAW / 振动刀
 *   - 强制 CRLF (\r\n) 换行、$ACADVER=AC1009、$MEASUREMENT=1 (公制毫米)
 *   - 显式声明 TABLES/LAYER 图层表与 62 ACI 颜色号，避免激光机误把大板外框当零件切穿：
 *       SHEET_BOUNDARY = 5 (蓝色·定位边框不切)
 *       CUT_PARTS / LASER_CUT / PARTS = 1 (红色·主切割刀路)
 *       CUT_STAGE_1/2/3 = 3 (绿色·直切辅助刀线)
 *   - 使用 R12 原生 POLYLINE(66=1) + VERTEX(10/20/30) + SEQEND，自动去重首尾重复顶点防激光二次起刀烧黑
 */
export function exportLayoutToDxf(sheetW, sheetH, polygonsWithLayer) {
  const layerColor = layer => {
    const L = String(layer || '').toUpperCase();
    if (L.includes('BOUNDARY') || L.includes('MARGIN')) return 5; // 蓝：板框/留边（仅定位不切）
    if (L.includes('CUT_STAGE')) return 3;                        // 绿：直切辅助刀线
    return 1;                                                      // 红：主切割轮廓
  };

  const layerNames = new Set(['SHEET_BOUNDARY', 'CUT_PARTS']);
  for (const item of polygonsWithLayer) {
    if (item.layer) layerNames.add(item.layer);
  }

  const out = [
    '0', 'SECTION', '2', 'HEADER',
    '9', '$ACADVER', '1', 'AC1009',
    '9', '$MEASUREMENT', '70', '1',
    '9', '$EXTMIN', '10', '0.000', '20', '0.000', '30', '0.000',
    '9', '$EXTMAX', '10', sheetW.toFixed(3), '20', sheetH.toFixed(3), '30', '0.000',
    '0', 'ENDSEC',
    '0', 'SECTION', '2', 'TABLES',
    '0', 'TABLE', '2', 'LAYER', '70', String(layerNames.size)
  ];

  for (const ln of layerNames) {
    out.push('0', 'LAYER', '2', ln, '70', '0', '62', String(layerColor(ln)), '6', 'CONTINUOUS');
  }
  out.push('0', 'ENDTAB', '0', 'ENDSEC', '0', 'SECTION', '2', 'ENTITIES');

  const writePolyR12 = (rawPts, layer, closed = true) => {
    const pts = removeDuplicateVertices(rawPts, 1e-3);
    if (pts.length < 2) return;
    const color = layerColor(layer);
    out.push(
      '0', 'POLYLINE',
      '8', layer,
      '62', String(color),
      '66', '1',
      '10', '0.0', '20', '0.0', '30', '0.0',
      '70', closed ? '1' : '0'
    );
    for (const p of pts) {
      out.push(
        '0', 'VERTEX',
        '8', layer,
        '10', p.x.toFixed(3),
        '20', (sheetH - p.y).toFixed(3),
        '30', '0.000'
      );
    }
    out.push('0', 'SEQEND', '8', layer);
  };

  // 板材外框（蓝色·定位层）
  writePolyR12(makeRectPoly(sheetW, sheetH), 'SHEET_BOUNDARY', true);
  for (const item of polygonsWithLayer) {
    writePolyR12(item.points, item.layer || 'CUT_PARTS', item.closed !== false);
  }
  out.push('0', 'ENDSEC', '0', 'EOF');
  return out.join('\r\n') + '\r\n';
}

export function exportSheetToSvg(sheetW, sheetH, polygons, cuts = [], title = 'CutWise Studio') {
  const esc = s => String(s).replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
  const body = [];
  body.push(`<rect x="0" y="0" width="${sheetW}" height="${sheetH}" fill="#0f172a" stroke="#64748b" stroke-width="1.5"/>`);

  for (const p of polygons) {
    const ptsStr = p.points.map(pt => `${pt.x.toFixed(2)},${pt.y.toFixed(2)}`).join(' ');
    body.push(`<polygon points="${ptsStr}" fill="${p.fill || '#38bdf8'}" fill-opacity="0.32" stroke="${p.stroke || '#38bdf8'}" stroke-width="1.1"/>`);
    if (p.label && p.cx !== undefined) {
      const fs = Math.max(8, Math.min(20, Math.min(p.bw || 40, p.bh || 40) * 0.22));
      body.push(`<text x="${p.cx.toFixed(1)}" y="${p.cy.toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="sans-serif" font-size="${fs.toFixed(1)}" fill="#e2e8f0">${esc(p.label)}</text>`);
    }
  }

  for (const c of cuts) {
    body.push(`<line x1="${c.x1.toFixed(2)}" y1="${c.y1.toFixed(2)}" x2="${c.x2.toFixed(2)}" y2="${c.y2.toFixed(2)}" stroke="#f59e0b" stroke-width="1.4" stroke-dasharray="6,4"/>`);
  }

  return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="${sheetW}mm" height="${sheetH}mm" viewBox="0 0 ${sheetW} ${sheetH}"><title>${esc(title)}</title>${body.join('')}</svg>`;
}
