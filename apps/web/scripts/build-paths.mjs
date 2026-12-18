// Match the reference at offset, never another permitted path nearby. Next.js
// records an unused compiled asset base. ws probes for optional native addons
// in a try/catch with a JS fallback. All other filesystem use must be portable.
export function harmlessBuildPath(source, offset) {
  const before = source.slice(Math.max(0, offset - 36), offset);
  const after = source.slice(offset, offset + 620);
  if (before.endsWith('.ab="'))
    return /^\/ROOT\/node_modules\/(?:\.bun\/[^/"]+\/node_modules\/)?next\/dist\/compiled\//.test(
      after,
    );
  if (before.endsWith('("'))
    return /^\/ROOT\/node_modules\/(?:\.bun\/[^/"]+\/node_modules\/)?(?:bufferutil|utf-8-validate)"\)/.test(
      after,
    );

  // Undici 7 and 8 capture __filename to avoid appending the same fetch
  // stack twice. It is compared to err.stack and never opened. Require both
  // the exact module and this use, under Bun's isolated and hoisted layouts.
  const name = before.match(/\.fetch,([\w$]+)="$/)?.[1];
  if (!name) return false;
  const path = after.match(
    /^\/ROOT\/node_modules\/(?:\.bun\/undici@(?:7\.30\.5|8\.14\.1)\/node_modules\/|(?:(?:@[\w-]+\/)?[\w-]+\/node_modules\/){0,3})undici\/index\.js";[\w$]+\.exports\.fetch=function\(/,
  );
  if (!path) return false;
  const body = after.slice(path[0].length).split(".exports.Headers", 1)[0];
  return (
    body.includes(".catch(") &&
    body.includes("throw " + name + "?") &&
    body.includes(".stack") &&
    body.includes(".includes(") &&
    body.includes("Error.captureStackTrace(") &&
    body.includes("," + name + "):")
  );
}
