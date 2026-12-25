import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants.js";
import { withWorkflow } from "workflow/next";
import { FRAME_POLICY, contentSecurityPolicy } from "./lib/content-security-policy.js";
import {
  ENGLISH_MODEL_DIRECTORY,
  ENGLISH_MODEL_FILE,
  OCR_ROUTES,
  TESSERACT_CORE_BUILDS,
} from "./lib/ocr-assets.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Bun's hoisted linker (CI and Vercel) installs packages at the repository root; its default
// isolated linker keeps each one under node_modules/.bun/<name>@<version>/node_modules/<name>.
const installed = (name, files) =>
  files.flatMap((file) => [
    `../../node_modules/${name}/${file}`,
    `../../node_modules/.bun/${name.replace("/", "+")}@*/node_modules/${name}/${file}`,
  ]);

// Image OCR runs tesseract.js in a worker thread. Tracing follows the request side of the
// package but treats the worker script as a single file, so the worker's own modules (Node side
// only), the core builds it can require and the English model it reads from disk are listed here.
// Turbopack matches these patterns as path prefixes, so each <build>.wasm also brings the unused
// browser bundle <build>.wasm.js, and exclusions do not apply to included files.
// scripts/check-ocr-trace.mjs verifies the result after a build.
const ocrFiles = [
  ...installed("tesseract.js", [
    "package.json",
    "src/constants/*.js",
    "src/utils/*.js",
    "src/worker-script/*.js",
    "src/worker-script/{constants,node,utils}/*.js",
  ]),
  ...installed("tesseract.js-core", [
    "package.json",
    ...TESSERACT_CORE_BUILDS.flatMap((build) => [
      `${build}.js`,
      `${build}.wasm`,
    ]),
  ]),
  ...installed("wasm-feature-detect", ["package.json", "dist/cjs/index.cjs"]),
  ...installed("bmp-js", ["package.json", "index.js", "lib/*.js"]),
  ...installed("@tesseract.js-data/eng", [
    `${ENGLISH_MODEL_DIRECTORY}/${ENGLISH_MODEL_FILE}`,
  ]),
];
// Route keys are globs matched against the entry name: escape the dynamic-segment brackets, and
// keep the /route suffix so a key does not also match nested routes such as .../context/[docId].
const ocrRouteKeys = OCR_ROUTES.map(
  (route) => `${route.replace(/[[\]]/g, "\\$&")}/route`,
);

/**
 * @param {string} phase
 * @returns {import('next').NextConfig}
 */
export const nextConfig = (phase) => ({
  // Workspace packages ship TypeScript source; Next compiles them with the app.
  transpilePackages: ["@repo/chat-engine"],
  // Loaded with Node's require at runtime, so the paths these packages derive from __dirname are
  // the deployed ones. Bundling them baked build-machine paths into the OCR worker location.
  serverExternalPackages: [
    // Workflow's codec loads an optional native accelerator relative to its package.
    "cbor-x",
    "tesseract.js",
    "tesseract.js-core",
    "@tesseract.js-data/eng",
  ],
  outputFileTracingIncludes: {
    "/api/**/*": ["./db/migrations/*.sql"],
    "/api/chat/route": ["./lib/fonts/DejaVuSans.ttf"],
    // Workflow 5 serves the orchestrator and steps from the same flow route.
    "/.well-known/workflow/v1/flow/route": [
      "./db/migrations/*.sql",
      "./lib/fonts/DejaVuSans.ttf",
    ],
    "/callback": ["./db/migrations/*.sql"],
    ...Object.fromEntries(ocrRouteKeys.map((key) => [key, ocrFiles])),
  },
  outputFileTracingExcludes: {
    // Tracing follows the language package's entry point to its larger legacy-engine model,
    // which the LSTM engine never reads.
    "/api/**/*": ["../../node_modules/**/@tesseract.js-data/eng/4.0.0/**"],
  },
  typescript: {
    tsconfigPath: "tsconfig.build.json",
    ignoreBuildErrors: process.env.SKIP_NEXT_TYPECHECK === "1",
  },
  turbopack: {
    root: path.resolve(__dirname, "../.."),
  },
  experimental: {
    // Reuse a dynamic page's server payload for 30s, so going back and forth between a contract
    // or project and the dashboard does not wait on the server each time. Client data has its own
    // freshness (React Query), so this only skips the route's RSC round trip.
    staleTimes: { dynamic: 30 },
    // Seed a fresh git worktree's Turbopack filesystem cache from the main checkout when absent.
    turbopackSeedCacheFromWorktree: true,
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          {
            key: "Permissions-Policy",
            value: "camera=(), geolocation=(), microphone=()",
          },
          // Report-only until production reports are clean; lib/content-security-policy.js.
          {
            key: "Content-Security-Policy-Report-Only",
            value: contentSecurityPolicy({
              dev: phase === PHASE_DEVELOPMENT_SERVER,
            }),
          },
        ],
      },
      {
        // Enforced on every page: a visual's sealed frame (lib/visuals/frame.ts) holds a page the model
        // wrote, and could otherwise still leave for another address with text in it. SignLoop frames
        // nothing else. Not on the API, where files are sent with a stricter policy of their own.
        source: "/((?!api/).*)",
        headers: [{ key: "Content-Security-Policy", value: FRAME_POLICY }],
      },
    ];
  },
});

// Invoke the wrapper with Next's phase and context. Keep headers phase-dependent.
export default withWorkflow(async (phase) => nextConfig(phase), {
  workflows: { sourcemap: false },
});
