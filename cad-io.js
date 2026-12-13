/**
 * KerfSheet Pro-Grade CAD I/O Engine (Zero External Dependencies)
 *
 * Imports:
 *  - DXF: $INSUNITS auto-detection (in/ft/mm/cm/m), LWPOLYLINE & POLYLINE with bulge arcs (group 42),
 *         CIRCLE, ELLIPSE, LINE + ARC automatic endpoint chain-stitching into closed loops,
 *         automatic outer-contour + inner-hole hierarchy grouping.
 *  - SVG: Physical units (in/mm/cm/px @ 96 or 72 DPI), viewBox scaling, <path> (M/L/H/V/C/S/Q/T/A/Z),
 *         <polygon>, <polyline>, <rect rx/ry>, <circle>, <ellipse>, SVG transforms, inner hole grouping.
 *
 * Exports:
 *  - AutoCAD R12 (AC1009) DXF in mm OR inches with separated layers:
 *      SHEET_BOUNDARY (Blue #5, non-cut reference)
 *      INNER_CUTS     (Green #3, cut first — holes & slots)
 *      OUTER_CUTS     (Red #1, outer part contours)
 *      GUILLOTINE_CUTS(Cyan #4, straight panel saw lines)
 *  - LightBurn / Glowforge / xTool Clean Laser SVG (true physical dimensions, transparent background,
 *    hairline color-coded cut paths).
 */

import {
  computeBBox,
  makeRectPoly,
  normalizePolygon,
  polygonArea,
  polygonSignedArea,
  removeDuplicateVertices
} from './polygon.js';
import { MM_PER_FOOT, MM_PER_INCH } from './units.js';

// ============================================================
// Geometry Helpers (Point-in-Polygon, Arcs, Hole Grouping)
// ============================================================

export function pointInPoly(pt, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x, yi = poly[i].y;
    const xj = poly[j].x, yj = poly[j].y;
    const intersect = ((yi > pt.y) !== (yj > pt.y)) &&
      (pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi + 1e-12) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

function sampleBulgeSegment(p0, p1, bulge, segmentsPerQuarter = 4) {
  if (!Number.isFinite(bulge) || Math.abs(bulge) < 1e-6) return [p1];
  const dx = p1.x - p0.x;
  const dy = p1.y - p0.y;
  const chord = Math.hypot(dx, dy);
  if (chord < 1e-6) return [p1];

  const theta = 4 * Math.atan(bulge);
  const sinHalf = Math.sin(theta / 2);
  if (Math.abs(sinHalf) < 1e-6) return [p1];
  const radius = Math.abs(chord / (2 * sinHalf));
  const midX = (p0.x + p1.x) / 2;
  const midY = (p0.y + p1.y) / 2;
  const perpDist = (chord / 2) / Math.tan(theta / 2);
  const nx = -dy / chord;
  const ny = dx / chord;
  const cx = midX + nx * perpDist;
  const cy = midY + ny * perpDist;

  const startAngle = Math.atan2(p0.y - cy, p0.x - cx);
  const steps = Math.max(3, Math.min(36, Math.ceil((Math.abs(theta) / (Math.PI / 2)) * segmentsPerQuarter)));
  const pts = [];
  for (let i = 1; i <= steps; i++) {
    const a = startAngle + (theta * i) / steps;
    pts.push({ x: cx + radius * Math.cos(a), y: cy + radius * Math.sin(a) });
  }
  return pts;
}

function sampleArcPoints(cx, cy, r, startDeg, endDeg, stepsPerQuarter = 5) {
  let a0 = (startDeg * Math.PI) / 180;
  let a1 = (endDeg * Math.PI) / 180;
  while (a1 <= a0) a1 += Math.PI * 2;
  const sweep = a1 - a0;
  const steps = Math.max(3, Math.min(48, Math.ceil((sweep / (Math.PI / 2)) * stepsPerQuarter)));
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const a = a0 + (sweep * i) / steps;
    pts.push({ x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) });
  }
  return pts;
}

function sampleCirclePoints(cx, cy, r, segments = 32) {
  const pts = [];
  for (let i = 0; i < segments; i++) {
    const a = (i * Math.PI * 2) / segments;
    pts.push({ x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) });
  }
  return pts;
}

function sampleEllipsePoints(cx, cy, mx, my, ratio, startParam = 0, endParam = Math.PI * 2, segments = 32) {
  const majorLen = Math.hypot(mx, my);
  if (majorLen < 1e-6) return [];
  const rot = Math.atan2(my, mx);
  const a = majorLen;
  const b = majorLen * Math.abs(ratio || 1);
  let t1 = endParam;
  while (t1 <= startParam) t1 += Math.PI * 2;
  const isFull = Math.abs(t1 - startParam - Math.PI * 2) < 1e-3;
  const count = isFull ? segments : Math.max(4, Math.ceil(((t1 - startParam) / (Math.PI * 2)) * segments));
  const cosR = Math.cos(rot), sinR = Math.sin(rot);
  const pts = [];
  for (let i = 0; i < (isFull ? count : count + 1); i++) {
    const t = startParam + ((t1 - startParam) * i) / count;
    const lx = a * Math.cos(t);
    const ly = b * Math.sin(t);
    pts.push({
      x: cx + lx * cosR - ly * sinR,
      y: cy + lx * sinR + ly * cosR
    });
  }
  return pts;
}

/**
 * Stitch open LINE and ARC polyline chains into closed contours (critical for Fusion 360 / AutoCAD DXFs).
 */
function stitchSegmentsIntoLoops(segments, tolerance = 0.25) {
  const remaining = segments
    .map(seg => seg.filter(p => Number.isFinite(p.x) && Number.isFinite(p.y)))
    .filter(seg => seg.length >= 2);
  const closedLoops = [];
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

  while (remaining.length > 0) {
    let chain = remaining.shift().slice();
    let progressed = true;
    while (progressed) {
      progressed = false;
      const head = chain[0];
      const tail = chain[chain.length - 1];
      if (chain.length >= 3 && dist(head, tail) <= tolerance) {
        closedLoops.push(chain);
        chain = null;
        break;
      }
      let bestIdx = -1;
      let bestMode = '';
      let bestD = tolerance;
      for (let i = 0; i < remaining.length; i++) {
        const s = remaining[i];
        const s0 = s[0], s1 = s[s.length - 1];
        const dTailStart = dist(tail, s0);
        if (dTailStart <= bestD) { bestD = dTailStart; bestIdx = i; bestMode = 'tail-start'; }
        const dTailEnd = dist(tail, s1);
        if (dTailEnd <= bestD) { bestD = dTailEnd; bestIdx = i; bestMode = 'tail-end'; }
        const dHeadEnd = dist(head, s1);
        if (dHeadEnd <= bestD) { bestD = dHeadEnd; bestIdx = i; bestMode = 'head-end'; }
        const dHeadStart = dist(head, s0);
        if (dHeadStart <= bestD) { bestD = dHeadStart; bestIdx = i; bestMode = 'head-start'; }
      }
      if (bestIdx >= 0) {
        const next = remaining.splice(bestIdx, 1)[0];
        if (bestMode === 'tail-start') chain.push(...next.slice(1));
        else if (bestMode === 'tail-end') chain.push(...next.slice(0, -1).reverse());
        else if (bestMode === 'head-end') chain = [...next.slice(0, -1), ...chain];
        else if (bestMode === 'head-start') chain = [...next.slice(1).reverse(), ...chain];
        progressed = true;
      }
    }
    if (chain && chain.length >= 3 && dist(chain[0], chain[chain.length - 1]) <= tolerance * 2) {
      closedLoops.push(chain);
    }
  }
  return closedLoops;
}

/**
 * Group raw closed loops (in world coords) into parts with outer contours + nested inner holes.
 * Even depth (0, 2, ...) = solid outer part; odd depth (1, 3, ...) = inner cutout hole of immediate parent.
 */
export function groupLoopsIntoParts(rawLoops, defaultLabel = 'Part', scaleToMm = 1, flipY = false) {
  const cleanLoops = [];
  for (const loop of rawLoops) {
    const scaled = loop.map(p => ({ x: p.x * scaleToMm, y: (flipY ? -p.y : p.y) * scaleToMm }));
    const dedup = removeDuplicateVertices(scaled, 0.05);
    if (dedup.length < 3) continue;
    const area = polygonArea(dedup);
    if (area < 4) continue; // ignore dust < 2x2 mm
    const bbox = computeBBox(dedup);
    cleanLoops.push({
      points: polygonSignedArea(dedup) < 0 ? dedup.slice().reverse() : dedup,
      area,
      bbox
    });
  }

  // Sort largest area first so parents precede children
  cleanLoops.sort((a, b) => b.area - a.area);

  const parents = new Array(cleanLoops.length).fill(-1);
  for (let i = 0; i < cleanLoops.length; i++) {
    const child = cleanLoops[i];
    const probe = child.points[0];
    // Find smallest-area loop that encloses child
    for (let j = i - 1; j >= 0; j--) {
      const cand = cleanLoops[j];
      if (
        child.bbox.minX >= cand.bbox.minX - 0.1 &&
        child.bbox.maxX <= cand.bbox.maxX + 0.1 &&
        child.bbox.minY >= cand.bbox.minY - 0.1 &&
        child.bbox.maxY <= cand.bbox.maxY + 0.1 &&
        pointInPoly(probe, cand.points)
      ) {
        parents[i] = j;
        break;
      }
    }
  }

  const depthOf = i => {
    let d = 0, cur = parents[i];
    while (cur !== -1) { d++; cur = parents[cur]; }
    return d;
  };

  const partsMap = new Map();
  let seq = 1;
  for (let i = 0; i < cleanLoops.length; i++) {
    const depth = depthOf(i);
    if (depth % 2 === 0) {
      partsMap.set(i, {
        label: `${defaultLabel} ${seq++}`,
        outer: cleanLoops[i].points,
        holes: []
      });
    } else {
      const pIdx = parents[i];
      if (partsMap.has(pIdx)) {
        partsMap.get(pIdx).holes.push(cleanLoops[i].points);
      }
    }
  }

  const parts = [];
  for (const entry of partsMap.values()) {
    const bb = computeBBox(entry.outer);
    const shift = p => ({ x: Math.round((p.x - bb.minX) * 1000) / 1000, y: Math.round((p.y - bb.minY) * 1000) / 1000 });
    const normOuter = normalizePolygon(entry.outer.map(shift));
    const normHoles = entry.holes
      .map(h => removeDuplicateVertices(h.map(shift), 0.05))
      .filter(h => h.length >= 3);
    if (normOuter.length >= 3 && polygonArea(normOuter) >= 4) {
      parts.push({
        label: entry.label,
        points: normOuter,
        holes: normHoles,
        widthMm: Math.round(bb.w * 100) / 100,
        heightMm: Math.round(bb.h * 100) / 100
      });
    }
  }
  return parts;
}

// ============================================================
// PRO DXF PARSER (AutoCAD / Fusion 360 / SolidWorks / LightBurn)
// ============================================================

const DXF_INSUNITS_TO_MM = {
  1: MM_PER_INCH,  // Inches
  2: MM_PER_FOOT,  // Feet
  4: 1,            // Millimeters
  5: 10,           // Centimeters
  6: 1000          // Meters
};

export function parseDxfPro(dxfText, options = {}) {
  const { defaultLabel = 'DXF Part', unitOverride = 'auto' } = options;
  const lines = String(dxfText || '').split(/\r?\n/).map(s => s.trim());

  let section = '';
  let detectedUnits = null;
  let insunitsCode = 0;
  let measurementCode = null;
  let pendingHeaderVar = '';

  const closedLoops = [];
  const openSegments = [];

  // Current entity state
  let entityType = '';
  let inEntities = false;
  let inPolyline = false;
  let polyVertices = [];
  let polyClosed = false;
  let lwVertices = [];
  let curV = null;
  let curEnt = {};

  const flushLwPolyline = () => {
    if (curV && curV.x !== undefined && curV.y !== undefined) lwVertices.push(curV);
    curV = null;
    if (lwVertices.length < 2) { lwVertices = []; return; }
    const pts = [];
    const n = lwVertices.length;
    const count = polyClosed ? n : n - 1;
    pts.push({ x: lwVertices[0].x, y: lwVertices[0].y });
    for (let i = 0; i < count; i++) {
      const a = lwVertices[i];
      const b = lwVertices[(i + 1) % n];
      pts.push(...sampleBulgeSegment(a, b, a.bulge || 0));
    }
    const isClosedLoop = polyClosed || (pts.length >= 3 && Math.hypot(pts[0].x - pts[pts.length - 1].x, pts[0].y - pts[pts.length - 1].y) <= 0.25);
    if (isClosedLoop && pts.length >= 3) closedLoops.push(pts);
    else if (pts.length >= 2) openSegments.push(pts);
    lwVertices = [];
    polyClosed = false;
  };

  const flushR12Polyline = () => {
    if (polyVertices.length < 2) { polyVertices = []; return; }
    const pts = [{ x: polyVertices[0].x, y: polyVertices[0].y }];
    const n = polyVertices.length;
    const count = polyClosed ? n : n - 1;
    for (let i = 0; i < count; i++) {
      const a = polyVertices[i];
      const b = polyVertices[(i + 1) % n];
      pts.push(...sampleBulgeSegment(a, b, a.bulge || 0));
    }
    const isClosedLoop = polyClosed || (pts.length >= 3 && Math.hypot(pts[0].x - pts[pts.length - 1].x, pts[0].y - pts[pts.length - 1].y) <= 0.25);
    if (isClosedLoop && pts.length >= 3) closedLoops.push(pts);
    else if (pts.length >= 2) openSegments.push(pts);
    polyVertices = [];
    polyClosed = false;
  };

  const flushSimpleEntity = () => {
    if (entityType === 'LINE') {
      if (Number.isFinite(curEnt.x1) && Number.isFinite(curEnt.y1) && Number.isFinite(curEnt.x2) && Number.isFinite(curEnt.y2)) {
        openSegments.push([{ x: curEnt.x1, y: curEnt.y1 }, { x: curEnt.x2, y: curEnt.y2 }]);
      }
    } else if (entityType === 'ARC') {
      if (Number.isFinite(curEnt.cx) && Number.isFinite(curEnt.cy) && Number.isFinite(curEnt.r) && curEnt.r > 0) {
        const pts = sampleArcPoints(curEnt.cx, curEnt.cy, curEnt.r, curEnt.a0 ?? 0, curEnt.a1 ?? 360);
        if (pts.length >= 2) openSegments.push(pts);
      }
    } else if (entityType === 'CIRCLE') {
      if (Number.isFinite(curEnt.cx) && Number.isFinite(curEnt.cy) && Number.isFinite(curEnt.r) && curEnt.r > 0) {
        closedLoops.push(sampleCirclePoints(curEnt.cx, curEnt.cy, curEnt.r, 32));
      }
    } else if (entityType === 'ELLIPSE') {
      if (Number.isFinite(curEnt.cx) && Number.isFinite(curEnt.cy) && Number.isFinite(curEnt.mx) && Number.isFinite(curEnt.my)) {
        const pts = sampleEllipsePoints(curEnt.cx, curEnt.cy, curEnt.mx, curEnt.my, curEnt.ratio ?? 1, curEnt.p0 ?? 0, curEnt.p1 ?? Math.PI * 2, 32);
        if (pts.length >= 3) {
          const isFull = Math.abs((curEnt.p1 ?? Math.PI * 2) - (curEnt.p0 ?? 0) - Math.PI * 2) < 1e-2;
          if (isFull) closedLoops.push(pts);
          else openSegments.push(pts);
        }
      }
    } else if (entityType === 'LWPOLYLINE') {
      flushLwPolyline();
    }
    curEnt = {};
  };

  for (let i = 0; i + 1 < lines.length; i += 2) {
    const code = lines[i];
    const val = lines[i + 1];

    if (code === '0' && val === 'SECTION') {
      section = '';
      continue;
    }
    if (code === '2' && !section) {
      section = val.toUpperCase();
      inEntities = section === 'ENTITIES';
      continue;
    }
    if (code === '0' && val === 'ENDSEC') {
      if (inEntities) {
        flushSimpleEntity();
        if (inPolyline) { flushR12Polyline(); inPolyline = false; }
      }
      section = '';
      inEntities = false;
      entityType = '';
      continue;
    }

    if (section === 'HEADER') {
      if (code === '9') pendingHeaderVar = val.toUpperCase();
      else if (pendingHeaderVar === '$INSUNITS' && code === '70') {
        insunitsCode = parseInt(val, 10) || 0;
        pendingHeaderVar = '';
      } else if (pendingHeaderVar === '$MEASUREMENT' && code === '70') {
        measurementCode = parseInt(val, 10);
        pendingHeaderVar = '';
      }
      continue;
    }

    if (!inEntities) continue;

    if (code === '0') {
      const upper = val.toUpperCase();
      if (inPolyline) {
        if (upper === 'VERTEX') {
          if (curV && curV.x !== undefined && curV.y !== undefined) polyVertices.push(curV);
          curV = { x: undefined, y: undefined, bulge: 0 };
          entityType = 'VERTEX';
          continue;
        }
        if (upper === 'SEQEND') {
          if (curV && curV.x !== undefined && curV.y !== undefined) polyVertices.push(curV);
          curV = null;
          flushR12Polyline();
          inPolyline = false;
          entityType = '';
          continue;
        }
        // Implicit end of polyline
        if (curV && curV.x !== undefined && curV.y !== undefined) polyVertices.push(curV);
        curV = null;
        flushR12Polyline();
        inPolyline = false;
      } else {
        flushSimpleEntity();
      }

      if (upper === 'POLYLINE') {
        inPolyline = true;
        polyVertices = [];
        polyClosed = false;
        entityType = 'POLYLINE';
      } else if (upper === 'LWPOLYLINE') {
        lwVertices = [];
        polyClosed = false;
        curV = null;
        entityType = 'LWPOLYLINE';
      } else {
        entityType = upper;
        curEnt = {};
      }
      continue;
    }

    if (entityType === 'POLYLINE') {
      if (code === '70') polyClosed = (parseInt(val, 10) & 1) === 1;
    } else if (entityType === 'VERTEX') {
      if (code === '10') {
        if (curV && curV.x !== undefined && curV.y !== undefined) {
          polyVertices.push(curV);
          curV = { x: Number(val), y: undefined, bulge: 0 };
        } else if (curV) {
          curV.x = Number(val);
        }
      } else if (code === '20' && curV) curV.y = Number(val);
      else if (code === '42' && curV) curV.bulge = Number(val) || 0;
    } else if (entityType === 'LWPOLYLINE') {
      if (code === '70') polyClosed = (parseInt(val, 10) & 1) === 1;
      else if (code === '10') {
        if (curV && curV.x !== undefined && curV.y !== undefined) lwVertices.push(curV);
        curV = { x: Number(val), y: undefined, bulge: 0 };
      } else if (code === '20' && curV) curV.y = Number(val);
      else if (code === '42' && curV) curV.bulge = Number(val) || 0;
    } else if (entityType === 'LINE') {
      if (code === '10') curEnt.x1 = Number(val);
      else if (code === '20') curEnt.y1 = Number(val);
      else if (code === '11') curEnt.x2 = Number(val);
      else if (code === '21') curEnt.y2 = Number(val);
    } else if (entityType === 'ARC') {
      if (code === '10') curEnt.cx = Number(val);
      else if (code === '20') curEnt.cy = Number(val);
      else if (code === '40') curEnt.r = Number(val);
      else if (code === '50') curEnt.a0 = Number(val);
      else if (code === '51') curEnt.a1 = Number(val);
    } else if (entityType === 'CIRCLE') {
      if (code === '10') curEnt.cx = Number(val);
      else if (code === '20') curEnt.cy = Number(val);
      else if (code === '40') curEnt.r = Number(val);
    } else if (entityType === 'ELLIPSE') {
      if (code === '10') curEnt.cx = Number(val);
      else if (code === '20') curEnt.cy = Number(val);
      else if (code === '11') curEnt.mx = Number(val);
      else if (code === '21') curEnt.my = Number(val);
      else if (code === '40') curEnt.ratio = Number(val);
      else if (code === '41') curEnt.p0 = Number(val);
      else if (code === '42') curEnt.p1 = Number(val);
    }
  }

  // Final flush if EOF hit without ENDSEC
  flushSimpleEntity();
  if (inPolyline) {
    if (curV && curV.x !== undefined && curV.y !== undefined) polyVertices.push(curV);
    flushR12Polyline();
  }

  // Determine unit scale to mm
  let scaleToMm = 1;
  if (unitOverride === 'in') {
    scaleToMm = MM_PER_INCH;
    detectedUnits = 'in';
  } else if (unitOverride === 'mm') {
    scaleToMm = 1;
    detectedUnits = 'mm';
  } else if (DXF_INSUNITS_TO_MM[insunitsCode]) {
    scaleToMm = DXF_INSUNITS_TO_MM[insunitsCode];
    detectedUnits = insunitsCode === 1 ? 'in' : insunitsCode === 2 ? 'ft' : insunitsCode === 5 ? 'cm' : insunitsCode === 6 ? 'm' : 'mm';
  } else if (measurementCode === 0) {
    scaleToMm = MM_PER_INCH;
    detectedUnits = 'in';
  } else {
    detectedUnits = 'mm';
  }

  // Stitch disconnected LINE + ARC chains using unit-aware tolerance (~0.25mm)
  const stitchTol = 0.25 / scaleToMm;
  const stitched = stitchSegmentsIntoLoops(openSegments, stitchTol);
  const allLoops = [...closedLoops, ...stitched];

  // DXF Y-axis points UP; canvas Y-axis points DOWN -> flipY = true
  const parts = groupLoopsIntoParts(allLoops, defaultLabel, scaleToMm, true);

  return {
    parts,
    detectedUnits,
    stats: {
      closedEntities: closedLoops.length,
      stitchedLoops: stitched.length,
      openSegments: openSegments.length,
      totalHoles: parts.reduce((s, p) => s + (p.holes?.length || 0), 0)
    }
  };
}

// ============================================================
// PRO SVG PARSER (LightBurn / Illustrator / Inkscape / Fusion)
// ============================================================

function svgArcToPoints(x1, y1, rxIn, ryIn, phiDeg, largeArcFlag, sweepFlag, x2, y2, stepsPerQuarter = 5) {
  let rx = Math.abs(rxIn), ry = Math.abs(ryIn);
  if (rx < 1e-6 || ry < 1e-6) return [{ x: x2, y: y2 }];
  const phi = (phiDeg * Math.PI) / 180;
  const cosPhi = Math.cos(phi), sinPhi = Math.sin(phi);

  const dx2 = (x1 - x2) / 2, dy2 = (y1 - y2) / 2;
  const x1p = cosPhi * dx2 + sinPhi * dy2;
  const y1p = -sinPhi * dx2 + cosPhi * dy2;

  const lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lam > 1) { const s = Math.sqrt(lam); rx *= s; ry *= s; }

  const rx2 = rx * rx, ry2 = ry * ry, x1p2 = x1p * x1p, y1p2 = y1p * y1p;
  const num = Math.max(0, rx2 * ry2 - rx2 * y1p2 - ry2 * x1p2);
  const den = rx2 * y1p2 + ry2 * x1p2;
  const coef = (largeArcFlag === sweepFlag ? -1 : 1) * Math.sqrt(den > 1e-12 ? num / den : 0);
  const cxp = coef * ((rx * y1p) / ry);
  const cyp = coef * (-(ry * x1p) / rx);

  const cx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) / 2;
  const cy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) / 2;

  const vecAngle = (ux, uy, vx, vy) => {
    const dot = ux * vx + uy * vy;
    const len = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    let ang = Math.acos(Math.max(-1, Math.min(1, dot / (len || 1))));
    if (ux * vy - uy * vx < 0) ang = -ang;
    return ang;
  };

  const theta1 = vecAngle(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let dTheta = vecAngle((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
  if (!sweepFlag && dTheta > 0) dTheta -= Math.PI * 2;
  if (sweepFlag && dTheta < 0) dTheta += Math.PI * 2;

  const steps = Math.max(3, Math.min(36, Math.ceil((Math.abs(dTheta) / (Math.PI / 2)) * stepsPerQuarter)));
  const pts = [];
  for (let i = 1; i <= steps; i++) {
    const t = theta1 + (dTheta * i) / steps;
    const cosT = Math.cos(t), sinT = Math.sin(t);
    pts.push({
      x: cx + cosPhi * rx * cosT - sinPhi * ry * sinT,
      y: cy + sinPhi * rx * cosT + cosPhi * ry * sinT
    });
  }
  return pts;
}

function parseSvgTransform(str) {
  let m = [1, 0, 0, 1, 0, 0];
  if (!str) return m;
  const mul = (a, b) => [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5]
  ];
  const rx = /(translate|scale|rotate|matrix)\s*\(([^)]+)\)/gi;
  let match;
  while ((match = rx.exec(str)) !== null) {
    const fn = match[1].toLowerCase();
    const args = match[2].trim().split(/[\s,]+/).map(Number).filter(Number.isFinite);
    if (fn === 'translate' && args.length >= 1) {
      m = mul(m, [1, 0, 0, 1, args[0], args[1] || 0]);
    } else if (fn === 'scale' && args.length >= 1) {
      m = mul(m, [args[0], 0, 0, args[1] ?? args[0], 0, 0]);
    } else if (fn === 'rotate' && args.length >= 1) {
      const r = (args[0] * Math.PI) / 180;
      const c = Math.cos(r), s = Math.sin(r);
      if (args.length >= 3) {
        m = mul(m, [1, 0, 0, 1, args[1], args[2]]);
        m = mul(m, [c, s, -s, c, 0, 0]);
        m = mul(m, [1, 0, 0, 1, -args[1], -args[2]]);
      } else {
        m = mul(m, [c, s, -s, c, 0, 0]);
      }
    } else if (fn === 'matrix' && args.length === 6) {
      m = mul(m, args);
    }
  }
  return m;
}

function applyMatrix(pts, m) {
  return pts.map(p => ({ x: m[0] * p.x + m[2] * p.y + m[4], y: m[1] * p.x + m[3] * p.y + m[5] }));
}

function parseSvgPathLoops(d) {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g);
  if (!tokens) return [];
  const loops = [];
  let cur = [];
  let cx = 0, cy = 0, sx = 0, sy = 0;
  let lastCtrlX = 0, lastCtrlY = 0, lastCmd = '';
  let cmd = '';
  let i = 0;
  const num = () => Number(tokens[i++]);
  const sampleCubic = (p0, p1, p2, p3, steps = 8) => {
    const out = [];
    for (let k = 1; k <= steps; k++) {
      const t = k / steps, mt = 1 - t;
      out.push({
        x: mt * mt * mt * p0.x + 3 * mt * mt * t * p1.x + 3 * mt * t * t * p2.x + t * t * t * p3.x,
        y: mt * mt * mt * p0.y + 3 * mt * mt * t * p1.y + 3 * mt * t * t * p2.y + t * t * t * p3.y
      });
    }
    return out;
  };
  const sampleQuad = (p0, p1, p2, steps = 6) => {
    const out = [];
    for (let k = 1; k <= steps; k++) {
      const t = k / steps, mt = 1 - t;
      out.push({
        x: mt * mt * p0.x + 2 * mt * t * p1.x + t * t * p2.x,
        y: mt * mt * p0.y + 2 * mt * t * p1.y + t * t * p2.y
      });
    }
    return out;
  };

  while (i < tokens.length) {
    if (/^[a-zA-Z]$/.test(tokens[i])) cmd = tokens[i++];
    if (cmd === 'M' || cmd === 'm') {
      if (cur.length >= 3) loops.push(cur);
      cur = [];
      const x = num(), y = num();
      cx = cmd === 'm' ? cx + x : x;
      cy = cmd === 'm' ? cy + y : y;
      sx = cx; sy = cy;
      cur.push({ x: cx, y: cy });
      lastCmd = cmd;
      cmd = cmd === 'm' ? 'l' : 'L';
    } else if (cmd === 'L' || cmd === 'l') {
      const x = num(), y = num();
      cx = cmd === 'l' ? cx + x : x;
      cy = cmd === 'l' ? cy + y : y;
      cur.push({ x: cx, y: cy });
      lastCmd = cmd;
    } else if (cmd === 'H' || cmd === 'h') {
      const x = num();
      cx = cmd === 'h' ? cx + x : x;
      cur.push({ x: cx, y: cy });
      lastCmd = cmd;
    } else if (cmd === 'V' || cmd === 'v') {
      const y = num();
      cy = cmd === 'v' ? cy + y : y;
      cur.push({ x: cx, y: cy });
      lastCmd = cmd;
    } else if (cmd === 'C' || cmd === 'c') {
      const x1 = num(), y1 = num(), x2 = num(), y2 = num(), x = num(), y = num();
      const rel = cmd === 'c';
      const p1 = { x: rel ? cx + x1 : x1, y: rel ? cy + y1 : y1 };
      const p2 = { x: rel ? cx + x2 : x2, y: rel ? cy + y2 : y2 };
      const p3 = { x: rel ? cx + x : x, y: rel ? cy + y : y };
      cur.push(...sampleCubic({ x: cx, y: cy }, p1, p2, p3));
      lastCtrlX = p2.x; lastCtrlY = p2.y;
      cx = p3.x; cy = p3.y;
      lastCmd = cmd;
    } else if (cmd === 'S' || cmd === 's') {
      const x2 = num(), y2 = num(), x = num(), y = num();
      const rel = cmd === 's';
      const reflected = /^[CcSs]$/.test(lastCmd);
      const p1 = reflected ? { x: 2 * cx - lastCtrlX, y: 2 * cy - lastCtrlY } : { x: cx, y: cy };
      const p2 = { x: rel ? cx + x2 : x2, y: rel ? cy + y2 : y2 };
      const p3 = { x: rel ? cx + x : x, y: rel ? cy + y : y };
      cur.push(...sampleCubic({ x: cx, y: cy }, p1, p2, p3));
      lastCtrlX = p2.x; lastCtrlY = p2.y;
      cx = p3.x; cy = p3.y;
      lastCmd = cmd;
    } else if (cmd === 'Q' || cmd === 'q') {
      const x1 = num(), y1 = num(), x = num(), y = num();
      const rel = cmd === 'q';
      const p1 = { x: rel ? cx + x1 : x1, y: rel ? cy + y1 : y1 };
      const p2 = { x: rel ? cx + x : x, y: rel ? cy + y : y };
      cur.push(...sampleQuad({ x: cx, y: cy }, p1, p2));
      lastCtrlX = p1.x; lastCtrlY = p1.y;
      cx = p2.x; cy = p2.y;
      lastCmd = cmd;
    } else if (cmd === 'T' || cmd === 't') {
      const x = num(), y = num();
      const rel = cmd === 't';
      const reflected = /^[QqTt]$/.test(lastCmd);
      const p1 = reflected ? { x: 2 * cx - lastCtrlX, y: 2 * cy - lastCtrlY } : { x: cx, y: cy };
      const p2 = { x: rel ? cx + x : x, y: rel ? cy + y : y };
      cur.push(...sampleQuad({ x: cx, y: cy }, p1, p2));
      lastCtrlX = p1.x; lastCtrlY = p1.y;
      cx = p2.x; cy = p2.y;
      lastCmd = cmd;
    } else if (cmd === 'A' || cmd === 'a') {
      const rx = num(), ry = num(), rot = num(), largeArc = num(), sweep = num(), x = num(), y = num();
      const rel = cmd === 'a';
      const ex = rel ? cx + x : x, ey = rel ? cy + y : y;
      cur.push(...svgArcToPoints(cx, cy, rx, ry, rot, largeArc !== 0, sweep !== 0, ex, ey));
      cx = ex; cy = ey;
      lastCmd = cmd;
    } else if (cmd === 'Z' || cmd === 'z') {
      cx = sx; cy = sy;
      if (cur.length >= 3) loops.push(cur);
      cur = [];
      lastCmd = cmd;
      cmd = '';
    } else {
      i++;
    }
  }
  if (cur.length >= 3) loops.push(cur);
  return loops;
}

function detectSvgScaleToMm(svgText, dpi = 96) {
  const svgTag = svgText.match(/<svg\b([^>]*)>/i)?.[1] || '';
  const wMatch = svgTag.match(/\bwidth=["']([\d.]+)\s*(mm|cm|in|pt|pc|px)?["']/i);
  const vbMatch = svgTag.match(/\bviewBox=["'][\s]*[-+\d.]+\s+[-+\d.]+\s+([\d.]+)\s+([\d.]+)["']/i);

  const unitToMm = (val, unit) => {
    const u = (unit || 'px').toLowerCase();
    if (u === 'mm') return val;
    if (u === 'cm') return val * 10;
    if (u === 'in') return val * MM_PER_INCH;
    if (u === 'pt') return (val / 72) * MM_PER_INCH;
    if (u === 'pc') return (val / 6) * MM_PER_INCH;
    return (val / dpi) * MM_PER_INCH;
  };

  if (wMatch && vbMatch) {
    const physW = unitToMm(Number(wMatch[1]), wMatch[2]);
    const vbW = Number(vbMatch[1]);
    if (physW > 0 && vbW > 0) {
      return { scaleToMm: physW / vbW, detectedUnits: wMatch[2] || `px@${dpi}dpi` };
    }
  }
  if (wMatch && wMatch[2] && wMatch[2].toLowerCase() !== 'px') {
    return { scaleToMm: unitToMm(1, wMatch[2]), detectedUnits: wMatch[2] };
  }
  return { scaleToMm: MM_PER_INCH / dpi, detectedUnits: `px@${dpi}dpi` };
}

export function parseSvgPro(svgText, options = {}) {
  const { defaultLabel = 'SVG Part', dpi = 96, unitOverride = 'auto' } = options;
  const detected = detectSvgScaleToMm(svgText, dpi);
  let scaleToMm = detected.scaleToMm;
  if (unitOverride === 'mm') scaleToMm = 1;
  else if (unitOverride === 'in') scaleToMm = MM_PER_INCH;
  else if (unitOverride === 'px72') scaleToMm = MM_PER_INCH / 72;
  else if (unitOverride === 'px96') scaleToMm = MM_PER_INCH / 96;

  const loops = [];
  let m;

  const getAttr = (attrs, name) => attrs.match(new RegExp(`\\b${name}=["']([^"']+)["']`, 'i'))?.[1];

  // <polygon> & <polyline>
  const polyRx = /<(?:polygon|polyline)\b([^>]*)>/gi;
  while ((m = polyRx.exec(svgText)) !== null) {
    const ptsStr = getAttr(m[1], 'points');
    if (!ptsStr) continue;
    const nums = ptsStr.trim().split(/[\s,]+/).map(Number).filter(Number.isFinite);
    const pts = [];
    for (let i = 0; i + 1 < nums.length; i += 2) pts.push({ x: nums[i], y: nums[i + 1] });
    if (pts.length >= 3) loops.push(applyMatrix(pts, parseSvgTransform(getAttr(m[1], 'transform'))));
  }

  // <rect>
  const rectRx = /<rect\b([^>]*)>/gi;
  while ((m = rectRx.exec(svgText)) !== null) {
    const w = Number(getAttr(m[1], 'width'));
    const h = Number(getAttr(m[1], 'height'));
    const x = Number(getAttr(m[1], 'x')) || 0;
    const y = Number(getAttr(m[1], 'y')) || 0;
    if (w > 0 && h > 0) {
      const pts = [
        { x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }
      ];
      loops.push(applyMatrix(pts, parseSvgTransform(getAttr(m[1], 'transform'))));
    }
  }

  // <circle>
  const circleRx = /<circle\b([^>]*)>/gi;
  while ((m = circleRx.exec(svgText)) !== null) {
    const r = Number(getAttr(m[1], 'r'));
    const cx = Number(getAttr(m[1], 'cx')) || 0;
    const cy = Number(getAttr(m[1], 'cy')) || 0;
    if (r > 0) loops.push(applyMatrix(sampleCirclePoints(cx, cy, r, 32), parseSvgTransform(getAttr(m[1], 'transform'))));
  }

  // <ellipse>
  const ellipseRx = /<ellipse\b([^>]*)>/gi;
  while ((m = ellipseRx.exec(svgText)) !== null) {
    const rx = Number(getAttr(m[1], 'rx'));
    const ry = Number(getAttr(m[1], 'ry'));
    const cx = Number(getAttr(m[1], 'cx')) || 0;
    const cy = Number(getAttr(m[1], 'cy')) || 0;
    if (rx > 0 && ry > 0) {
      loops.push(applyMatrix(sampleEllipsePoints(cx, cy, rx, 0, ry / rx, 0, Math.PI * 2, 32), parseSvgTransform(getAttr(m[1], 'transform'))));
    }
  }

  // <path>
  const pathRx = /<path\b([^>]*)>/gi;
  while ((m = pathRx.exec(svgText)) !== null) {
    const d = getAttr(m[1], 'd');
    if (!d) continue;
    const mat = parseSvgTransform(getAttr(m[1], 'transform'));
    for (const loop of parseSvgPathLoops(d)) {
      loops.push(applyMatrix(loop, mat));
    }
  }

  const parts = groupLoopsIntoParts(loops, defaultLabel, scaleToMm, false);
  return {
    parts,
    detectedUnits: detected.detectedUnits,
    stats: {
      rawLoops: loops.length,
      totalHoles: parts.reduce((s, p) => s + (p.holes?.length || 0), 0)
    }
  };
}

// ============================================================
// MACHINE-READY R12 DXF & LIGHTBURN/GLOWFORGE LASER SVG EXPORTERS
// ============================================================

export function exportSheetToDxfPro(sheetW, sheetH, items, options = {}) {
  const { unit = 'mm', guillotineCuts = [] } = options;
  const scale = unit === 'in' ? 1 / MM_PER_INCH : 1;
  const sw = sheetW * scale;
  const sh = sheetH * scale;

  const layers = [
    { name: 'SHEET_BOUNDARY', color: 5 },  // Blue: frame reference (non-cut)
    { name: 'INNER_CUTS', color: 3 },      // Green: cut first (holes & interior cutouts)
    { name: 'OUTER_CUTS', color: 1 },      // Red: outer part profiles
    { name: 'GUILLOTINE_CUTS', color: 4 }  // Cyan: straight panel cuts
  ];

  const out = [
    '0', 'SECTION', '2', 'HEADER',
    '9', '$ACADVER', '1', 'AC1009',
    '9', '$MEASUREMENT', '70', unit === 'in' ? '0' : '1',
    '9', '$INSUNITS', '70', unit === 'in' ? '1' : '4',
    '9', '$EXTMIN', '10', '0.000', '20', '0.000', '30', '0.000',
    '9', '$EXTMAX', '10', sw.toFixed(4), '20', sh.toFixed(4), '30', '0.000',
    '0', 'ENDSEC',
    '0', 'SECTION', '2', 'TABLES',
    '0', 'TABLE', '2', 'LAYER', '70', String(layers.length)
  ];

  for (const l of layers) {
    out.push('0', 'LAYER', '2', l.name, '70', '0', '62', String(l.color), '6', 'CONTINUOUS');
  }
  out.push('0', 'ENDTAB', '0', 'ENDSEC', '0', 'SECTION', '2', 'ENTITIES');

  const writePoly = (rawPts, layer, color, closed = true) => {
    const pts = removeDuplicateVertices(rawPts, 1e-3);
    if (pts.length < 2) return;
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
        '10', (p.x * scale).toFixed(4),
        '20', ((sheetH - p.y) * scale).toFixed(4),
        '30', '0.0000'
      );
    }
    out.push('0', 'SEQEND', '8', layer);
  };

  // Sheet boundary
  writePoly(makeRectPoly(sheetW, sheetH), 'SHEET_BOUNDARY', 5, true);

  // Inner cuts FIRST (proper laser/CNC cut order: cut holes before releasing outer contour)
  for (const item of items) {
    if (Array.isArray(item.worldHoles)) {
      for (const hole of item.worldHoles) {
        writePoly(hole, 'INNER_CUTS', 3, true);
      }
    }
  }

  // Outer cuts
  for (const item of items) {
    writePoly(item.worldPoints || item.points, 'OUTER_CUTS', 1, true);
  }

  // Guillotine straight cuts
  for (const c of guillotineCuts) {
    writePoly([{ x: c.x1, y: c.y1 }, { x: c.x2, y: c.y2 }], 'GUILLOTINE_CUTS', 4, false);
  }

  out.push('0', 'ENDSEC', '0', 'EOF');
  return out.join('\r\n') + '\r\n';
}

/**
 * Clean machine-ready SVG for LightBurn, Glowforge, xTool Creative Space & Illustrator.
 * Zero dark background fill, true physical mm/in dimensions, hairline strokes, color-coded cut order.
 */
export function exportSheetToLaserSvg(sheetW, sheetH, items, options = {}) {
  const { unit = 'mm', guillotineCuts = [], title = 'KerfSheet Nest Layout', previewStyle = false } = options;
  const esc = s => String(s).replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
  const scale = unit === 'in' ? 1 / MM_PER_INCH : 1;
  const sw = (sheetW * scale).toFixed(4);
  const sh = (sheetH * scale).toFixed(4);
  const unitSuffix = unit === 'in' ? 'in' : 'mm';
  const strokeW = previewStyle ? (sheetW * 0.0018).toFixed(3) : '0.15';

  const parts = [];
  if (previewStyle) {
    parts.push(`<rect x="0" y="0" width="${sheetW}" height="${sheetH}" fill="#f8fafc" stroke="#2563eb" stroke-width="${strokeW}"/>`);
  } else {
    parts.push(`<g id="SHEET_BOUNDARY" stroke="#0066ff" fill="none" stroke-width="${strokeW}"><rect x="0" y="0" width="${sheetW}" height="${sheetH}"/></g>`);
  }

  const innerPaths = [];
  const outerPaths = [];
  for (const item of items) {
    const outerPts = (item.worldPoints || item.points || []).map(p => `${p.x.toFixed(3)},${p.y.toFixed(3)}`).join(' ');
    if (outerPts) {
      outerPaths.push(
        previewStyle
          ? `<polygon points="${outerPts}" fill="#dbeafe" fill-opacity="0.7" stroke="#0f172a" stroke-width="${strokeW}"/>`
          : `<polygon points="${outerPts}"/>`
      );
    }
    if (Array.isArray(item.worldHoles)) {
      for (const h of item.worldHoles) {
        const hPts = h.map(p => `${p.x.toFixed(3)},${p.y.toFixed(3)}`).join(' ');
        if (hPts) {
          innerPaths.push(
            previewStyle
              ? `<polygon points="${hPts}" fill="#f8fafc" stroke="#059669" stroke-width="${strokeW}"/>`
              : `<polygon points="${hPts}"/>`
          );
        }
      }
    }
  }

  if (innerPaths.length > 0) {
    parts.push(`<g id="INNER_CUTS" stroke="#00aa44" fill="none" stroke-width="${strokeW}">${innerPaths.join('')}</g>`);
  }
  parts.push(`<g id="OUTER_CUTS" stroke="#ff0000" fill="none" stroke-width="${strokeW}">${outerPaths.join('')}</g>`);

  if (guillotineCuts.length > 0) {
    const cutLines = guillotineCuts.map(c =>
      `<line x1="${c.x1.toFixed(3)}" y1="${c.y1.toFixed(3)}" x2="${c.x2.toFixed(3)}" y2="${c.y2.toFixed(3)}"/>`
    ).join('');
    parts.push(`<g id="GUILLOTINE_CUTS" stroke="#0891b2" fill="none" stroke-width="${strokeW}" stroke-dasharray="${previewStyle ? '6,4' : 'none'}">${cutLines}</g>`);
  }

  return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="${sw}${unitSuffix}" height="${sh}${unitSuffix}" viewBox="0 0 ${sheetW} ${sheetH}"><title>${esc(title)}</title>${parts.join('')}</svg>`;
}
