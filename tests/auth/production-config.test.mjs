import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

test("the production runtime configuration rejects absent and insecure signing secrets", t => {
  const cwd = mkdtempSync(join(tmpdir(), "squash-production-config-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const config = fileURLToPath(new URL("../../src/config/env.js", import.meta.url));
  const env = { ...process.env, NODE_ENV: "production" };
  delete env.JWT_SECRET;
  const start = values => spawnSync(process.execPath, ["-e", "require(process.argv[1])", config],
    { cwd, env: { ...env, ...values }, encoding: "utf8", windowsHide: true, timeout: 5000 });
  for (const values of [{}, { JWT_SECRET: "super-strong-secret" }, { JWT_SECRET: "a".repeat(64) }]) {
    const result = start(values);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Production requires a strong JWT signing secret/);
  }
  assert.equal(start({ JWT_SECRET: "Disposable-fixture-8f937cf89cf9d41b3b0a8ea40df6a801" }).status, 0);
});
