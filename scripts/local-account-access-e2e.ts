import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { LOCAL_SERVER_ID } from "@openbot/contracts/ipc";
import { translateFor } from "@openbot/i18n";
import { createOpenBotLogger, redactText } from "@openbot/logging";
import { assertMutationAllowed, connectToDevApp } from "./dev-automation/cdp-client";
import { readDevInstanceRecords, selectDevInstance } from "./dev-automation/instance-registry";
import { type AutomationSnapshot, clickByRole, snapshotPage } from "./dev-automation/tools";

const root = resolve(import.meta.dirname, "..");
const out = resolve(root, ".openbot-build/local-account-access-e2e");
const logger = createOpenBotLogger("local-account-access-e2e", undefined, "error");
const t = translateFor("pt");
const timeout = 20_000;
const instance = process.argv.find((arg) => arg.startsWith("--instance="))?.slice("--instance=".length);
const snapshots: Record<string, AutomationSnapshot> = {};
const checks: string[] = [];

async function main(): Promise<void> {
  assert(instance, "Name a separate test profile with --instance=<id>.");
  assertMutationAllowed({
    command: "local-account-access-e2e",
    allowMutations: process.argv.includes("--allow-mutations"),
    instanceNamed: true,
    target: instance,
  });
  const selected = selectDevInstance(readDevInstanceRecords(), { projectRoot: root, instanceId: instance });
  assert(selected.kind === "selected", "The named dev instance must be running.");
  const record = selected.record;
  assert.equal(resolve(record.projectRoot), root, "The app must belong to this worktree.");
  process.stdout.write("Connect to the named test app.\n");
  const session = await connectToDevApp(record.remoteDebuggingPort, logger, {
    ownerPid: record.pid,
    expectedRendererPort: record.rendererPort,
  });
  const { page } = session;
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const click = (name: string) => clickByRole(page, "button", name, timeout, true);
  const tab = (name: string) => clickByRole(page, "tab", name, timeout, true);
  const snap = async (name: string) => {
    snapshots[name] = await snapshotPage(page);
  };
  const workspace = () => button(t("app.rail.settings")).waitFor({ state: "visible", timeout });
  const login = () => button(t("account.login.continueWithoutAccount")).waitFor({ state: "visible", timeout });
  const openProfile = async () => {
    await click(t("app.rail.settings"));
    await tab(t("settings.tab.profile.title"));
    await button(t("account.login.signInTitle")).waitFor({ state: "visible", timeout });
  };
  const localData = () =>
    page.evaluate(async (serverId) => {
      const agents = await window.openbot.agent.listAgents(serverId);
      const conversations = await Promise.all(
        agents.map(async (agent) => {
          const conversation = await window.openbot.agent.readConversationPage({ agentId: agent.id }, serverId);
          return {
            agentId: agent.id,
            threadId: conversation.threadId,
            messageIds: conversation.messages.map((m) => m.id),
          };
        }),
      );
      return { agentIds: agents.map((agent) => agent.id), conversations };
    }, LOCAL_SERVER_ID);

  try {
    process.stdout.write("Read the account state and saved local data.\n");
    assert.equal(await page.evaluate(async () => (await window.openbot.auth.getState()).status), "signed_out");
    const before = await localData();
    process.stdout.write("Check local access and return to sign-in.\n");
    assert(before.agentIds.length > 0, "Use a seeded test profile with saved agents and chats.");
    assert(
      before.conversations.some((chat) => chat.messageIds.length > 0),
      "The fixture must have saved messages.",
    );
    if (!(await button(t("account.login.continueWithoutAccount")).isVisible())) {
      await workspace();
      await openProfile();
      await click(t("account.login.signInTitle"));
    }
    await login();
    await snap("login");
    await click(t("account.login.continueWithoutAccount"));
    await workspace();
    await snap("local-workspace");
    assert.deepEqual(await localData(), before);
    assert.equal(await page.evaluate(async () => (await window.openbot.auth.getState()).status), "signed_out");
    checks.push("Local workspace opens with saved agents and chats while the account stays signed out.");

    await page.reload();
    await workspace();
    assert.equal(await button(t("account.login.continueWithoutAccount")).isVisible(), false);
    assert.deepEqual(await localData(), before);
    await snap("after-reload");
    checks.push("Local access and saved data stay after reload.");

    await openProfile();
    await snap("profile-sign-in");
    await tab(t("settings.tab.billing.title"));
    await button(t("account.login.signInTitle")).waitFor({ state: "visible", timeout });
    await snap("billing-sign-in");
    await tab(t("settings.tab.mobileConnect.title"));
    await button(t("account.login.signInTitle")).waitFor({ state: "visible", timeout });
    await snap("mobile-sign-in");
    checks.push("Profile, billing and mobile connection request sign-in.");

    await click(t("account.login.signInTitle"));
    await login();
    await page.reload();
    await login();
    await snap("login-after-reload");
    checks.push("Returning to sign-in clears the saved local access choice.");
    await click(t("account.login.continueWithoutAccount"));
    await workspace();
    await click(t("app.rail.settings"));
    await tab(t("settings.tab.general.title"));
    await snap("local-settings");
    assert.deepEqual(await localData(), before);
    checks.push("Local access can be selected again without changing agents or chats.");
  } finally {
    await mkdir(out, { recursive: true });
    await writeFile(resolve(out, "report.json"), redactText(JSON.stringify({ checks, snapshots }, null, 2)));
    await session.close();
  }
  process.stdout.write(`${JSON.stringify({ report: resolve(out, "report.json"), checks }, null, 2)}\n`);
}

await main();
