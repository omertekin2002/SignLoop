/**
 * Secrets for the hosted trials (WP6 §3.7). Values are read by name from one env file at a time
 * with a single-line parser, written only to mode-600 files under `secrets/` (directory mode 700),
 * and never placed in `process.env`, argv, logs or summaries.
 */
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ensurePrivateDir, writePrivate } from "./config";

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SECRET_FILE = /^[a-z0-9][a-z0-9.-]{0,63}$/;

/**
 * The value of `name` in an env file (`NAME=value`, optionally `export`ed and quoted), or null.
 * Only the line that declares `name` is decoded; no other value is kept.
 */
export function readEnvValue(file: string, name: string): string | null {
  if (!NAME.test(name)) throw new RangeError("A variable name is an identifier");
  if (!existsSync(file)) return null;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (!match || match[1] !== name) continue;
    let value = match[2]!.trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.endsWith(quote) && value.length >= 2) {
      value = value.slice(1, -1);
      if (quote === '"') value = value.replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    } else {
      value = value.replace(/\s+#.*$/, "");
    }
    return value;
  }
  return null;
}

/** ≥ 32 random characters from a URL-safe alphabet (generated trial secrets, passwords). */
export function generateSecret(bytes = 36): string {
  return randomBytes(bytes).toString("base64url");
}

export function randomHex(characters: number): string {
  return randomBytes(Math.ceil(characters / 2)).toString("hex").slice(0, characters);
}

/** The trial's secrets directory: one value per file, mode 600. */
export class SecretStore {
  constructor(readonly dir: string) {}

  path(name: string): string {
    if (!SECRET_FILE.test(name)) throw new RangeError(`Bad secret file name ${name}`);
    return join(this.dir, name);
  }

  has(name: string): boolean {
    return existsSync(this.path(name));
  }

  /** Reads a secret; refuses a file that is not a private regular file. */
  read(name: string): string {
    const path = this.path(name);
    const stat = lstatSync(path);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.())
      throw new Error(`The secret file ${name} must be a private regular file (mode 600)`);
    return readFileSync(path, "utf8").replace(/\n$/, "");
  }

  readOptional(name: string): string | null {
    return this.has(name) ? this.read(name) : null;
  }

  write(name: string, value: string) {
    if (!value) throw new Error(`Refusing to store an empty secret ${name}`);
    ensurePrivateDir(this.dir);
    writePrivate(this.path(name), value);
  }

  /** Copies one named variable of an env file into a secret file; false when absent. */
  importFromEnvFile(file: string, variable: string, name: string): boolean {
    const value = readEnvValue(file, variable);
    if (value === null || value === "") return false;
    this.write(name, value);
    return true;
  }

  remove(name: string) {
    rmSync(this.path(name), { force: true });
  }

  /** Deletes the whole directory (teardown step 8). */
  destroy() {
    rmSync(this.dir, { recursive: true, force: true });
  }
}
