// A twisted ribbon along a figure eight. Both the continuous strands and the
// points that disperse on scroll use this same surface in world coordinates.
export function loopPoint(t: number, across: number, lift: number): [number, number, number] {
  const s = Math.sin(t);
  const c = Math.cos(t);
  const x = 1.06 * s * (1 - 0.12 * c * c);
  const y = 1.11 * s * c;
  const z = 0.37 * c;
  const dx = 1.06 * c * (0.88 + 0.36 * s * s);
  const dy = 1.11 * (c * c - s * s);
  const twist = t - 0.68 + 0.34 * Math.sin(2 * t + 1.2);
  const width = across * (0.245 + 0.035 * Math.sin(3 * t));
  const normal = (width * Math.cos(twist) - lift * Math.sin(twist)) / Math.hypot(dx, dy);
  const u = x - dy * normal;
  const v = y + dx * normal;
  // The long axis climbs from lower left to upper right.
  return [
    0.892 * u + 0.452 * v,
    -0.452 * u + 0.892 * v,
    z + width * Math.sin(twist) + lift * Math.cos(twist),
  ];
}

const STEPS = 96;
const STRANDS = 128;

// Split at the tips so the rear half can be drawn first. All samples are
// precomputed, leaving just projection and the light travelling along the silk.
export function createStrands() {
  const strands = [];
  for (let i = 0; i < STRANDS; i++) {
    const u = (2 * i) / (STRANDS - 1) - 1;
    const across = Math.sin(u * 1.42) * (i % 11 === 0 ? 1.27 : 1);
    const points = new Float32Array((STEPS * 2 + 1) * 3);
    const lift = 0.046 * Math.sin(i * 0.18);
    for (let j = 0; j <= STEPS * 2; j++) {
      const t = (0.5 + j / STEPS) * Math.PI;
      points.set(loopPoint(t, across, lift * Math.sin(3 * t)), j * 3);
    }
    strands.push(points);
  }
  return strands;
}

export function drawStrands(
  ctx: CanvasRenderingContext2D,
  strands: Float32Array[],
  ox: number,
  oy: number,
  scale: number,
  cosYaw: number,
  sinYaw: number,
  cosPitch: number,
  sinPitch: number,
  camera: number,
  alpha: number,
  light: boolean,
  time: number,
) {
  const glint = 0.06 * Math.sin(time * 0.0006);
  // Opaque pigments keep overlapping fibres detailed, even on a dark canvas.
  for (let half = 0; half < 2; half++) {
    const gradient = ctx.createLinearGradient(
      ox - scale * 0.8,
      oy + scale * 0.8,
      ox + scale * 0.8,
      oy - scale * 0.8,
    );
    const colors = light
      ? ["#8b512f", "#bf895b", "#663b29", "#d89559", "#68402f", "#b46d3e", "#57382c"]
      : half
        ? ["#83442e", "#ffcd99", "#b8794b", "#fff1d7", "#eead74", "#8d4c36", "#fdd5aa"]
        : ["#de9c62", "#99523a", "#ffead0", "#694136", "#cb8257", "#f5d2a8", "#905237"];
    for (let i = 0; i < colors.length; i++) {
      gradient.addColorStop(i / 6 + (i > 0 && i < 6 ? glint : 0), colors[i]!);
    }
    ctx.strokeStyle = gradient;
    for (const [i, points] of strands.entries()) {
      ctx.beginPath();
      const start = half * STEPS;
      for (let j = start; j <= start + STEPS; j++) {
        const x = points[j * 3]!;
        const y = points[j * 3 + 1]!;
        const z = points[j * 3 + 2]!;
        const depth = z * cosYaw - x * sinYaw;
        const k = (scale * camera) / (camera - y * sinPitch - depth * cosPitch);
        const px = ox + (x * cosYaw + z * sinYaw) * k;
        const py = oy + (y * cosPitch - depth * sinPitch) * k;
        ctx.lineTo(px, py);
      }
      const shimmer = (1 + Math.sin(i * 0.33 + time * 0.00075)) / 2;
      ctx.globalAlpha =
        alpha * (0.21 + shimmer * 0.63) * (half ? 1 : 0.76) * Math.min(1, scale / 220);
      // One-pixel hairlines take a faster raster path on software canvases.
      ctx.lineWidth = i % 11 === 0 ? 0.52 : 1;
      ctx.stroke();
    }
  }
}
