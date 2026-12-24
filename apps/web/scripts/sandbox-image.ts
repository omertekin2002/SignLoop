// `bun run sandbox:image <steps>` (from apps/web): the workspace's Python image, from its pins to the
// registry. Steps run in the order given:
//
//   lock     resolve requirements.in and apt.in again, and write the lock files
//   check    the same, but only compare: fails if a lock would change by one byte
//   build    build the image and write manifest.json from what is really in it
//   test     run tests/test_image.py inside it, under the real jail, in a container without a network
//   push     push it to the linked Vercel project's registry and write release.json
//   verify   wait until the registry has prepared the pushed image
//
// It needs Docker with Buildx, uv, and for `push` and `verify` the owner's own Vercel login. The
// container of `test` is privileged, because the jail needs mounts and namespaces. Give it a
// computer without credentials that matter, never a CI job that holds any.
//
// SANDBOX_IMAGE_CACHE names a folder for uv's cache (default: the user's cache folder), and
// SANDBOX_IMAGE_PROJECT a folder linked to the Vercel project (default: the current one).

/* eslint-disable turbo/no-undeclared-env-vars -- a command-line tool, never part of a Turbo task. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson, manifestDigest } from "../sandbox-image/canonical";
import { attestationSchema } from "../lib/python-workspace/guest-protocol";

const FOLDER = fileURLToPath(new URL("../sandbox-image", import.meta.url));
const NAME = "signloop-python";
const ROOTFS = `${NAME}:rootfs`;
const LOCAL = `${NAME}:local`;
const LOCKS = ["requirements.lock", "apt.lock", "wheels.lock"] as const;

const file = (name: string) => path.join(FOLDER, name);
const text = (name: string) => readFileSync(file(name), "utf8");
const sha256 = (data: string | Buffer) =>
  createHash("sha256").update(data).digest("hex");
const lines = (value: string) =>
  value
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));

function run(
  command: string,
  args: string[],
  options: { quiet?: boolean; cwd?: string } = {},
) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? FOLDER,
    encoding: "utf8",
    stdio: [
      "ignore",
      options.quiet ? "pipe" : "inherit",
      options.quiet ? "pipe" : "inherit",
    ],
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw Error(
      `${command} ${args[0]} failed (${result.status})\n${(result.stderr ?? "").slice(-3000)}`,
    );
  return result.stdout ?? "";
}

const base = () => {
  const found = /^FROM (\S+@sha256:[0-9a-f]{64}) AS base$/m.exec(
    text("Dockerfile"),
  )?.[1];
  if (!found)
    throw Error("The Dockerfile does not pin its base image by digest");
  return found;
};
const setting = (name: string, key: string) => {
  const found = new RegExp(`^# ${key} (\\S+)$`, "m").exec(text(name))?.[1];
  if (!found) throw Error(`${name} names no ${key}`);
  return found;
};

// --- lock ---------------------------------------------------------------------------------------

function resolveLocks(): Record<(typeof LOCKS)[number], string> {
  const scratch = mkdtempSync(path.join(tmpdir(), "sandbox-image-"));
  const cache =
    process.env.SANDBOX_IMAGE_CACHE ??
    path.join(homedir(), ".cache", "signloop-image");
  mkdirSync(cache, { recursive: true });
  try {
    // An empty output file: uv would otherwise prefer the versions already in it.
    run("uv", [
      "pip",
      "compile",
      "requirements.in",
      "--quiet",
      "--generate-hashes",
      "--no-header",
      "--annotate",
      "--python-version",
      "3.14",
      "--python-platform",
      "x86_64-manylinux_2_28",
      "--exclude-newer",
      setting("requirements.in", "exclude-newer"),
      "--cache-dir",
      path.join(cache, "uv"),
      "--output-file",
      path.join(scratch, "requirements.lock"),
    ]);
    const requirements = readFileSync(
      path.join(scratch, "requirements.lock"),
      "utf8",
    );

    const snapshot = setting("apt.in", "snapshot");
    const packages = run(
      "docker",
      [
        "run",
        "--rm",
        "--user",
        "root",
        "--entrypoint",
        "/bin/sh",
        base(),
        "-ec",
        `apt-get -qq update --snapshot ${snapshot} >/dev/null
       apt-get install -s --no-install-recommends --snapshot ${snapshot} "$@"`,
        "lock",
        ...lines(text("apt.in")),
      ],
      { quiet: true },
    );
    const pins = [...packages.matchAll(/^Inst (\S+) (?:\[[^\]]*\] )?\((\S+)/gm)]
      .map(([, name, version]) => `${name}=${version}`)
      .sort((a, b) => (a < b ? -1 : 1));

    // The one wheel this build makes itself. The stage below needs requirements.lock in place.
    const before = text("requirements.lock");
    writeFileSync(file("requirements.lock"), requirements);
    let sums: string;
    try {
      run(
        "docker",
        [
          "buildx",
          "build",
          "--quiet",
          "--target",
          "wheels",
          "--tag",
          `${NAME}:wheels`,
          "--load",
          ".",
        ],
        { quiet: true },
      );
      sums = run(
        "docker",
        [
          "run",
          "--rm",
          "--network",
          "none",
          "--entrypoint",
          "/bin/cat",
          `${NAME}:wheels`,
          "/wheels/SHA256SUMS",
        ],
        { quiet: true },
      );
      run("docker", ["image", "rm", `${NAME}:wheels`], { quiet: true });
    } finally {
      writeFileSync(file("requirements.lock"), before);
    }
    const [, digest, wheel] =
      /^([0-9a-f]{64}) {2}(docopt-\S+\.whl)\n$/.exec(sums) ?? [];
    if (!digest)
      throw Error("The wheels stage built something other than docopt");
    return {
      "requirements.lock": requirements,
      "apt.lock":
        '# Every package apt installs on top of the base image, resolved from apt.in. Generated by "lock".\n' +
        `# snapshot ${snapshot}\n${pins.join("\n")}\n`,
      "wheels.lock":
        '# Built from source in the image build, because PyPI has no wheel. Generated by "lock".\n' +
        `docopt @ file:///wheels/${wheel} --hash=sha256:${digest}\n`,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function lock(write: boolean) {
  const resolved = resolveLocks();
  const changed = LOCKS.filter((name) => resolved[name] !== text(name));
  for (const name of LOCKS) console.log(`${sha256(resolved[name])}  ${name}`);
  if (write)
    for (const name of changed) writeFileSync(file(name), resolved[name]);
  else if (changed.length)
    throw Error(`Not byte-identical: ${changed.join(", ")}`);
  console.log(
    changed.length
      ? `Changed: ${changed.join(", ")}`
      : "Byte-identical to the files here.",
  );
}

// --- build --------------------------------------------------------------------------------------

/** Options of every container that builds the jail: two processors, 4 GB and no network, like the
 * machine. Privileged for mounts, namespaces and its cgroup. */
const JAIL = [
  "run",
  "--rm",
  "--privileged",
  "--cgroupns=private",
  "--network",
  "none",
  "--cpus",
  "2",
  "--cpuset-cpus",
  "0,1",
  "--memory",
  "4g",
  "--user",
  "root",
];

function build() {
  run("docker", [
    "buildx",
    "build",
    "--target",
    "rootfs",
    "--tag",
    ROOTFS,
    "--load",
    ".",
  ]);
  // The image describes itself: from outside the jail, and through the jail's own attestation.
  const described = run(
    "docker",
    [
      ...JAIL,
      "--entrypoint",
      "/bin/sh",
      ROOTFS,
      "-ec",
      `echo '{}' > /usr/share/signloop/manifest.json
     /usr/bin/python3 -IBS - <<'PY'
import json, subprocess, sys
sys.path.insert(0, "/usr/lib/signloop")
import inventory
programs = [line for folder in ("/usr", "/opt") for line in inventory.executables(folder, deep=True)]
print(json.dumps({"executablesSha256": inventory.digest(programs), "executables": len(programs),
                  "distributions": inventory.distributions(),
                  "packages": open("/usr/share/signloop/packages.txt").read().split(),
                  "size": int(subprocess.run(["du", "-xsb", "/"], capture_output=True, text=True).stdout.split()[0])}))
PY
     /opt/sl/bin/sl-init`,
    ],
    { quiet: true },
  )
    .trim()
    .split("\n");
  const image = JSON.parse(described[0]!) as {
    executablesSha256: string;
    executables: number;
    distributions: string[];
    packages: string[];
    size: number;
  };
  const init = JSON.parse(described[1]!) as {
    ok: boolean;
    attestation?: unknown;
    reason?: string;
  };
  if (!init.ok) throw Error(`sl-init: ${init.reason}`);
  // What every machine of this image must say. Only these two depend on something else.
  const {
    machine: _machine,
    manifestSha256: _self,
    ...attestation
  } = attestationSchema.parse(init.attestation);

  const versions = new Map(
    image.packages.map((entry) => entry.split("=", 2) as [string, string]),
  );
  const inputs = [
    "Dockerfile",
    "requirements.in",
    "apt.in",
    ...LOCKS,
    "data.lock",
    "allowed-executables.txt",
    "limits.json",
    "fonts.conf",
    "matplotlibrc",
    "libreoffice.xcd",
    ...readdirSync(file("jail"))
      .filter((name) => !name.startsWith("__"))
      .map((name) => `jail/${name}`),
  ].sort();
  const manifest = {
    v: 1,
    name: NAME,
    base: base(),
    snapshot: setting("apt.in", "snapshot"),
    python: attestation.python,
    /** The packages the owner chose, by the names code imports or runs them under. */
    direct: lines(text("requirements.in")).map((line) =>
      line.replace(/\[.*\]/, ""),
    ),
    distributions: image.distributions,
    programs: Object.fromEntries(
      lines(text("apt.in")).map((name) => [
        name,
        versions.get(name) ?? "missing",
      ]),
    ),
    inputs: Object.fromEntries(
      inputs.map((name) => [name, sha256(readFileSync(file(name)))]),
    ),
    image: {
      executables: image.executables,
      executablesSha256: image.executablesSha256,
      packagesSha256: sha256(image.packages.join("\n") + "\n"),
    },
    limits: JSON.parse(text("limits.json")) as Record<string, number>,
    attestation,
  };
  writeFileSync(
    file("manifest.json"),
    JSON.stringify(
      { ...manifest, manifestSha256: manifestDigest(manifest) },
      null,
      2,
    ) + "\n",
  );
  run("docker", ["buildx", "build", "--tag", LOCAL, "--load", "."]);
  console.log(
    `manifestSha256 ${manifestDigest(manifest)}; ${(image.size / 1e9).toFixed(2)} GB unpacked`,
  );
  if (canonicalJson(manifest).includes("missing"))
    throw Error("A package of apt.in is not installed");
}

// --- test, push, verify -------------------------------------------------------------------------

const test = () =>
  void run("docker", [
    ...JAIL,
    "--volume",
    `${file("tests")}:/tests:ro`,
    "--entrypoint",
    "/usr/bin/python3",
    LOCAL,
    "-IB",
    "/tests/test_image.py",
    ...lines(process.env.SANDBOX_IMAGE_TESTS ?? ""),
  ]);

const vercel = (...args: string[]) =>
  run("vercel", ["vcr", ...args], {
    quiet: true,
    cwd: process.env.SANDBOX_IMAGE_PROJECT ?? process.cwd(),
  });

function push() {
  const manifest = JSON.parse(text("manifest.json")) as {
    manifestSha256: string;
  };
  const inside = run(
    "docker",
    [
      "run",
      "--rm",
      "--network",
      "none",
      "--entrypoint",
      "/usr/bin/cat",
      LOCAL,
      "/usr/share/signloop/manifest.json",
    ],
    { quiet: true },
  );
  if (inside !== text("manifest.json"))
    throw Error(
      "The local image is not the one manifest.json describes. Run build and test.",
    );
  const tag = manifest.manifestSha256.slice(0, 12);
  const repositories = vercel("ls", "--json");
  if (!repositories.includes(`"${NAME}"`)) vercel("create", NAME);
  // Buildx takes every layer from its cache, so this pushes what was just tested.
  run(
    "vercel",
    ["vcr", "build", "docker", FOLDER, `${NAME}:${tag}`, "--push"],
    {
      cwd: process.env.SANDBOX_IMAGE_PROJECT ?? process.cwd(),
    },
  );
  const image = `${NAME}@${pushedDigest(tag)}`;
  const { image: previous } = JSON.parse(text("release.json")) as {
    image: string;
  };
  writeFileSync(
    file("release.json"),
    JSON.stringify(
      {
        image,
        manifestSha256: manifest.manifestSha256,
        // Live machines of the last image may finish their cells. Remove it a day after the deployment.
        retiring: previous && previous !== image ? [previous] : [],
      },
      null,
      2,
    ) + "\n",
  );
  console.log(`Pushed ${image}`);
}

type Listed = { manifestDigest: string; status: string | null; tag?: string };

function pushedDigest(tag: string): string {
  const { tags } = JSON.parse(vercel("tag", "ls", NAME, "--json")) as {
    tags: Listed[];
  };
  const found = tags.find((entry) => entry.tag === tag)?.manifestDigest;
  if (!found) throw Error(`The registry has no tag ${tag}`);
  return found;
}

/** The release names an index. What the registry prepares is the machine image inside it. */
function platformDigest(image: string): string {
  const pushed = run("docker", ["image", "ls", "--format", "{{.Repository}}"], {
    quiet: true,
  })
    .split("\n")
    .find((name) => name.endsWith(`/${NAME}`));
  if (!pushed) throw Error("Verify on the computer that pushed the image");
  const index = JSON.parse(
    run(
      "docker",
      [
        "buildx",
        "imagetools",
        "inspect",
        "--raw",
        `${pushed}@${image.split("@")[1]}`,
      ],
      { quiet: true },
    ),
  ) as {
    manifests: { digest: string; platform: { architecture: string } }[];
  };
  const found = index.manifests.find(
    ({ platform }) => platform.architecture === "amd64",
  );
  if (!found) throw Error("The pushed image is not for amd64");
  return found.digest;
}

async function verify() {
  const { image } = JSON.parse(text("release.json")) as { image: string };
  const digest = platformDigest(image);
  for (let i = 0; i < 60; i++) {
    const { images } = JSON.parse(
      vercel("image", "ls", NAME, "--limit", "100", "--json"),
    ) as { images: Listed[] };
    if (
      images.some(
        (entry) => entry.manifestDigest === digest && entry.status === "ready",
      )
    )
      return console.log(`${image} is ready`);
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
  throw Error("The image was not ready within five minutes");
}

const steps: Record<string, () => void | Promise<void>> = {
  lock: () => lock(true),
  check: () => lock(false),
  build,
  test,
  push,
  verify,
};
const chosen = process.argv.slice(2);
if (!chosen.length || chosen.some((step) => !(step in steps))) {
  console.error(
    `Usage: bun run sandbox:image <${Object.keys(steps).join("|")}> ...`,
  );
  process.exit(2);
}
for (const step of chosen) {
  console.log(`== ${step}`);
  await steps[step]!();
}
