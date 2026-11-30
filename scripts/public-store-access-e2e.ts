import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Effect, Result } from "effect";
import { AgentMarketplaceService } from "../src/main/agent-marketplace-service";
import { CentralAuthManager } from "../src/main/central-auth-manager";
import { SkillMarketplaceService } from "../src/main/skill-marketplace-service";

const requests: string[] = [];
const root = await mkdtemp(join(tmpdir(), "openbot-public-store-"));
const server = createServer((request, response) => {
  assert.equal(request.headers.authorization, undefined);
  requests.push(request.url ?? "");
  response.setHeader("Content-Type", "application/json");
  const path = new URL(request.url ?? "/", "http://localhost").pathname;
  if (path === "/health/live") response.end(JSON.stringify({ ok: true }));
  else if (path === "/v1/skills/") response.end(JSON.stringify({ skills: [], nextCursor: null }));
  else if (path === "/v1/marketplace/agents/") response.end(JSON.stringify({ agents: [], nextCursor: null }));
  else {
    response.statusCode = 404;
    response.end(JSON.stringify({ error: "not_found", message: "Catalog entry not found." }));
  }
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const address = server.address();
assert(address && typeof address === "object");
const auth = new CentralAuthManager({
  apiUrl: `http://127.0.0.1:${address.port}`,
  storagePath: join(root, "session"),
  canPersist: () => false,
  encrypt: (value) => Buffer.from(value),
  decrypt: (value) => value.toString(),
});
const unused = () => Effect.die("Catalog reads must not change local data.");
const skills = new SkillMarketplaceService(
  auth,
  () => [],
  () => Effect.void,
);
const agents = new AgentMarketplaceService(
  auth,
  {
    listAgents: () => [],
    listRoutines: () => [],
    resolveAvatar: () => null,
    createAgentProfile: unused,
    updateAgent: unused,
    setAvatar: unused,
    createRoutine: () => {
      throw new Error("Unexpected routine creation.");
    },
    deleteRoutine: unused,
    setMarketplaceSource: () => {
      throw new Error("Unexpected agent change.");
    },
    deleteAgent: unused,
  },
  { listInstalled: unused, listPublishable: unused, installVersion: unused, uninstall: unused },
);
try {
  await Effect.runPromise(auth.initialize());
  requests.length = 0;
  assert.equal(auth.getState().status, "signed_out");
  assert.deepEqual(await Effect.runPromise(skills.list({ query: "writing" })), { skills: [], nextCursor: null });
  assert.deepEqual(await Effect.runPromise(agents.list()), { agents: [], nextCursor: null });
  const detailReads: Effect.Effect<void, { cause: unknown }>[] = [
    Effect.asVoid(skills.get("missing")),
    Effect.asVoid(skills.getBySlug("missing")),
    Effect.asVoid(agents.get("missing")),
    Effect.asVoid(agents.getListing("missing")),
  ];
  for (const operation of detailReads) {
    const result = await Effect.runPromise(Effect.result(operation));
    assert(Result.isFailure(result));
  }
  assert.equal(requests.length, 6, "All public catalog reads must reach the server while signed out.");
  const beforePrivate = requests.length;
  assert(Result.isFailure(await Effect.runPromise(Effect.result(skills.listMine()))));
  assert(Result.isFailure(await Effect.runPromise(Effect.result(agents.listMine()))));
  assert.equal(requests.length, beforePrivate, "Private catalogs still require sign-in.");
  assert.equal(auth.getState().status, "signed_out");
  const out = resolve(".openbot-build/public-store-access-e2e");
  await mkdir(out, { recursive: true });
  await writeFile(
    join(out, "report.json"),
    JSON.stringify({ passed: true, requests, account: auth.getState().status }, null, 2),
  );
  process.stdout.write("Public store access E2E passed.\n");
} finally {
  await Effect.runPromise(auth.dispose());
  await new Promise<void>((done, reject) => server.close((error) => (error ? reject(error) : done())));
  await rm(root, { recursive: true, force: true });
}
