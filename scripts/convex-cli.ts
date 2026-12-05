// Shared helpers for the dev scripts: Convex CLI runner, Convex URL lookup, and the
// Clerk Backend API calls used to act as a test user. Plain fetch, no SDK. Never logs secrets.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";

export { anyApi, ConvexHttpClient };

const ROOT = new URL("../", import.meta.url);
export const REPO_DIR = fileURLToPath(ROOT);
export const SAFERIDE_DIR = new URL(".saferide/", ROOT);
export const CLERK_API = "https://api.clerk.com/v1";

export function die(message: string): never {
  console.error(`\nERROR: ${message}`);
  process.exit(1);
}

/** CONVEX_URL from the environment, else from .env.local at the repo root, else undefined. */
export function resolveConvexUrl(): string | undefined {
  const fromEnv = process.env.CONVEX_URL;
  if (fromEnv) return fromEnv;
  try {
    const text = readFileSync(new URL(".env.local", ROOT), "utf8");
    const m = text.match(/^\s*(?:VITE_)?CONVEX_URL\s*=\s*["']?([^"'\s#]+)/m);
    return m?.[1];
  } catch {
    return undefined;
  }
}

/** Parse the result `npx convex run` prints: the last JSON value on stdout (logs may precede it). */
export function parseCliJson(stdout: string): unknown {
  const text = stdout.trim();
  // The CLI prints nothing when the function returns null or undefined.
  if (text === "") return null;
  try { return JSON.parse(text); } catch { /* fall through */ }
  const lines = text.split(/\r?\n/);
  for (let start = lines.length - 1; start >= 0; start--) {
    const chunk = lines.slice(start).join("\n").trim();
    if (!chunk) continue;
    try { return JSON.parse(chunk); } catch { /* keep widening */ }
  }
  throw new Error("Could not find a JSON result in the Convex CLI output.");
}

const execFileAsync = promisify(execFile);

/**
 * Run `npx convex <args>` from the repo root. Returns stdout; throws with stderr on failure.
 * Runs the CLI's entry point with node directly: spawning npx.cmd on Windows needs a shell,
 * and a shell would mangle the JSON argument convexRun passes.
 */
export async function runConvexCli(args: string[], prod: boolean): Promise<string> {
  const full = [...args, ...(prod && (args[0] === "run" || args[0] === "import") ? ["--prod"] : [])];
  const cli = fileURLToPath(new URL("node_modules/convex/bin/main.js", ROOT));
  try {
    const { stdout } = await execFileAsync(process.execPath, [cli, ...full], { cwd: REPO_DIR, maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  } catch (e) {
    const stderr = String((e as { stderr?: unknown }).stderr ?? (e as Error).message);
    throw new Error(`npx convex ${args.slice(0, 2).join(" ")} failed:\n${stderr.trim()}`);
  }
}

/** `npx convex run <fn> '<json>'`, parsed. */
export async function convexRun<T = unknown>(fn: string, fnArgs: unknown, prod: boolean): Promise<T> {
  const stdout = await runConvexCli(["run", fn, JSON.stringify(fnArgs ?? {})], prod);
  return parseCliJson(stdout) as T;
}

// ------------------------------------------------------------------ Clerk ----
export async function clerk<T = unknown>(secret: string, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${CLERK_API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${secret}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Clerk ${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

/**
 * A short-lived Clerk session JWT for `userId` (dev instances only: creating a session through
 * the Backend API is a testing feature). Tries the plain session token first (the Convex
 * integration adds aud "convex"), then the "convex" JWT template. Throws if neither works.
 */
export async function mintConvexToken(secret: string, userId: string): Promise<string> {
  const session = await clerk<{ id: string }>(secret, "POST", "/sessions", { user_id: userId });
  const errors: string[] = [];
  for (const path of [`/sessions/${session.id}/tokens`, `/sessions/${session.id}/tokens/convex`]) {
    try {
      const r = await clerk<{ jwt?: string }>(secret, "POST", path, {});
      if (r.jwt) return r.jwt;
    } catch (e) { errors.push((e as Error).message); }
  }
  throw new Error(`Could not mint a session token: ${errors.join(" | ")}`);
}

/** Build a ConvexHttpClient that is signed in as the Clerk user. */
export async function userClient(convexUrl: string, secret: string, userId: string) {
  const client = new ConvexHttpClient(convexUrl);
  client.setAuth(await mintConvexToken(secret, userId));
  return client;
}
