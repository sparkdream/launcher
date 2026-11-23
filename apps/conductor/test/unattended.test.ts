import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { TypeUrl, UNATTENDED_MSG_TYPES, type Msg } from "@sparkdream/akash-tx";
import { testnetSpec, withDefaults, type LaunchSpec } from "@sparkdream/launch-spec";
import { ConductorDb } from "../src/db.js";
import { runLaunch, runWithSigner } from "../src/engine.js";
import { AUTO_RETRY_LIMIT, FleetService, HEADSCALE_RESTART, REDEPLOY_GRACE_MS, RESTART_GRACE_MS, TOGETHER_HOLD_MS, UNREACHABLE_HOLD_MS } from "../src/fleet.js";
import { buildOpSteps, buildPreLaunchOpSteps } from "../src/fleet-ops.js";
import { allSteps } from "../src/index.js";
import { setAlertSettings } from "../src/incidents.js";
import { opsKey, setUnattendedSettings, unattendedBlocker, unattendedGas, unattendedSettings } from "../src/unattended.js";
import { fakeServices, FakeSigner, FakeUnattendedChain, type FakeWorld } from "./fakes.js";

const tmpDirs: string[] = [];
function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "conductor-unattended-"));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const OWNER = "akash1owner";

function spec(): LaunchSpec {
  return testnetSpec({
    network: { name: "sparkdream", type: "testnet", bech32Prefix: "sprkdrm" },
    security: { keyMode: "tmkms" },
    providers: { policy: { antiAffinity: "strict" } },
    topology: {
      validators: { count: 1 },
      sentries: { count: 2 },
      components: { explorer: { enabled: false }, frontend: { enabled: false }, hub: { enabled: false } },
      headscale: { domain: "headscale.sparkdream.io" },
    },
  });
}

describe("what may be signed unattended", () => {
  const settings = { enabled: true, dailyCap: { denom: "uact", amount: "10000000" } };
  const grants = UNATTENDED_MSG_TYPES.map((msgType) => ({ msgType, expiration: new Date(Date.now() + 86_400_000).toISOString() }));
  const create = (amount: string): Msg => ({
    typeUrl: TypeUrl.CreateDeployment,
    value: { id: { owner: OWNER, dseq: "1" }, deposit: { amount: { denom: "uact", amount }, sources: [] } },
  });
  const ok = (msgs: Msg[], extra: Partial<Parameters<typeof unattendedBlocker>[0]> = {}) =>
    unattendedBlocker({ owner: OWNER, msgs, settings, grants, spent: 0n, ...extra });

  it("deployment and lease msgs of the owner, within the cap", () => {
    expect(ok([create("5000000")])).toBeNull();
    expect(ok([{ typeUrl: TypeUrl.CreateLease, value: { bidId: { owner: OWNER, dseq: "1" } } }])).toBeNull();
  });
  it("never a bank send, nor an escrow deposit", () => {
    expect(ok([{ typeUrl: TypeUrl.Send, value: {} }])).toMatch(/never signed unattended/);
    expect(ok([{ typeUrl: TypeUrl.AccountDeposit, value: {} }])).toMatch(/never signed unattended/);
  });
  it("not past the daily cap, nor for another owner, nor off or expired", () => {
    expect(ok([create("6000000")], { spent: 5_000_000n })).toMatch(/daily cap/);
    // each under the cap alone, over it together in one tx
    expect(ok([create("6000000"), create("6000000")])).toMatch(/daily cap/);
    expect(ok([{ typeUrl: TypeUrl.CloseDeployment, value: { id: { owner: "akash1other", dseq: "1" } } }])).toMatch(/another owner/);
    expect(ok([create("1")], { settings: { ...settings, enabled: false } })).toMatch(/is off/);
    expect(ok([create("1")], { grants: grants.map((g) => ({ ...g, expiration: "2020-01-01T00:00:00Z" })) })).toMatch(/expired/);
    expect(ok([create("1")], { grants: [] })).toMatch(/no grant/);
  });
  it("not with a fee allowance that cannot pay a uakt fee (2026-10-07: granted in uact, every broadcast refused)", () => {
    const allowance = (denom: string, expiration: string | null = null) => ({ spendLimit: [{ denom, amount: "5000000" }], expiration });
    expect(ok([create("1")], { allowance: allowance("uakt") })).toBeNull();
    expect(ok([create("1")], { allowance: { spendLimit: [], expiration: null } })).toBeNull();
    expect(ok([create("1")], { allowance: allowance("uact") })).toMatch(/fee allowance is in uact.*uakt: grant again/);
    expect(ok([create("1")], { allowance: allowance("uakt", "2020-01-01T00:00:00Z") })).toMatch(/allowance expired/);
    expect(ok([create("1")], { allowance: null })).toMatch(/no fee allowance/);
    // unreadable: left to the broadcast
    expect(ok([create("1")], { allowance: undefined })).toBeNull();
  });
});

interface World {
  work: string;
  db: ConductorDb;
  services: FakeWorld;
  fleet: FleetService;
  chain: FakeUnattendedChain;
  alerts: string[];
}

async function launched(): Promise<World> {
  const work = tmp();
  const db = new ConductorDb(path.join(work, "state.db"));
  const services = fakeServices();
  const chain = new FakeUnattendedChain();
  services.unattended = chain;
  db.createLaunch("fl", JSON.stringify(spec()), OWNER);
  expect((await runWithSigner(db, "fl", spec(), work, allSteps(), services, new FakeSigner())).status).toBe("completed");
  const fleet = new FleetService(db, services, work);
  fleet.materialize("fl");
  const alerts: string[] = [];
  fleet.alertFetch = (async (_url: string, init: RequestInit) => {
    alerts.push(String((init.headers as Record<string, string>).Title));
    return new Response("ok");
  }) as typeof fetch;
  setAlertSettings(db, { ntfy: { server: "https://ntfy.sh", topic: "t" } });
  return { work, db, services, fleet, chain, alerts };
}

/** The server's loop, minus Keplr: drive, and on a signature let the grant sign it. */
async function driveUnattended(w: World) {
  for (let i = 0; i < 20; i++) {
    const s = withDefaults(JSON.parse(w.db.getLaunch("fl")!.spec_json));
    const steps = [...buildPreLaunchOpSteps(w.db, "fl"), ...allSteps(), ...buildOpSteps(w.db, "fl")];
    const res = await runLaunch(w.db, "fl", s, w.work, steps, w.services, () => {});
    if (res.status !== "awaiting-signature") return res;
    if (!(await w.fleet.signUnattended("fl"))) return res;
  }
  throw new Error("did not settle");
}

async function sentryDies(w: World) {
  const sentry = w.db.listFleetComponents("fl").find((c) => c.key === "sentry-1")!;
  w.services.api.leaseStates.set(sentry.dseq, "closed");
  for (let i = 0; i < 2; i++) {
    await w.fleet.tick("fl");
    await w.fleet.trackIncidents("fl");
  }
  return sentry;
}

describe("automatic recovery", () => {
  it("relaunches a sentry whose lease the provider closed, signing with the wallet's grant", async () => {
    const w = await launched();
    const { address } = await opsKey(w.work, OWNER);
    w.chain.grantAll(OWNER, address, UNATTENDED_MSG_TYPES);
    setUnattendedSettings(w.db, OWNER, { enabled: true });
    w.fleet.setAutoRecoverPolicy(w.db.getLaunch("fl")!, { enabled: true });

    const before = await sentryDies(w);
    expect(w.fleet.autoStarted.has("fl")).toBe(true);
    const op = w.db.listFleetOps("fl", "active")[0]!;
    expect(op.kind).toBe("relaunch");
    expect(JSON.parse(op.params_json)).toMatchObject({ key: "sentry-1", auto: true });

    const done = await driveUnattended(w);
    expect(done.status).toBe("completed");
    const after = w.db.listFleetComponents("fl").find((c) => c.key === "sentry-1")!;
    expect(after.dseq).not.toBe(before.dseq);
    // every tx went through MsgExec, for the owner, with granted types only
    const types = w.chain.execs.flatMap((e) => e.msgs.map((m) => m.typeUrl));
    // the provider closed the old lease itself, so nothing needed closing
    expect(types).toEqual([TypeUrl.CreateDeployment, TypeUrl.CreateLease, TypeUrl.UpdateDeployment]);
    expect(types.every((t) => (UNATTENDED_MSG_TYPES as readonly string[]).includes(t))).toBe(true);
    expect(w.chain.execs.every((e) => e.granter === OWNER)).toBe(true);
    expect(w.alerts).toContain("sparkdream: recovering sentry-1 automatically");
  }, 240_000);

  it("moves nothing while Akash's own API is down, then recovers once it answers (2026-10-27)", async () => {
    const w = await launched();
    w.fleet.setAutoRecoverPolicy(w.db.getLaunch("fl")!, { enabled: true });
    let outage: string | null = "api.akashnet.net answers HTTP 521";
    w.services.akashOutage = async () => outage;
    await sentryDies(w);
    expect(w.db.listFleetOps("fl", "active")).toHaveLength(0);
    expect(w.alerts).toContain("sparkdream: sentry-1 not moved: Akash is down");
    // alerted once, however many passes it is held
    await w.fleet.tick("fl");
    await w.fleet.trackIncidents("fl");
    expect(w.alerts.filter((a) => a.includes("not moved"))).toHaveLength(1);

    outage = null;
    await w.fleet.tick("fl");
    await w.fleet.trackIncidents("fl");
    const op = w.db.listFleetOps("fl", "active")[0]!;
    expect(JSON.parse(op.params_json)).toMatchObject({ key: "sentry-1", auto: true });
  }, 240_000);

  it("waits for Keplr, and says so, when the wallet has not granted", async () => {
    const w = await launched();
    setUnattendedSettings(w.db, OWNER, { enabled: true });
    w.fleet.setAutoRecoverPolicy(w.db.getLaunch("fl")!, { enabled: true });
    await sentryDies(w);
    const res = await driveUnattended(w);
    expect(res.status).toBe("awaiting-signature");
    expect(w.chain.execs).toHaveLength(0);
    expect(w.alerts).toContain("sparkdream: automatic recovery waits for your signature");
  }, 240_000);

  it("does nothing on its own while the fleet's policy is off (the default)", async () => {
    const w = await launched();
    await sentryDies(w);
    expect(w.db.listFleetOps("fl", "active")).toHaveLength(0);
    expect(w.fleet.autoRecoverPolicy("fl").enabled).toBe(false);
    expect(unattendedSettings(w.db, OWNER).enabled).toBe(false);
  }, 240_000);

  it("gives up after two attempts in a day", async () => {
    const w = await launched();
    w.fleet.setAutoRecoverPolicy(w.db.getLaunch("fl")!, { enabled: true });
    for (let i = 0; i < 2; i++) {
      const id = w.db.createFleetOp("fl", "relaunch", { key: "sentry-1", auto: true });
      w.db.setFleetOpStatus(id, "aborted");
    }
    await sentryDies(w);
    expect(w.db.listFleetOps("fl", "active")).toHaveLength(0);
    expect(w.alerts).toContain("sparkdream: sentry-1 still down, giving up on automatic recovery");
  }, 240_000);

  it("counts automatic restarts toward the daily attempts", async () => {
    const w = await launched();
    w.fleet.setAutoRecoverPolicy(w.db.getLaunch("fl")!, { enabled: true });
    // two restarts today (a restart is no op, so only this record knows)
    const now = new Date().toISOString();
    w.db.setSetting("auto-restarts:fl:sentry-1", JSON.stringify([now, now]));
    await sentryDies(w);
    expect(w.db.listFleetOps("fl", "active")).toHaveLength(0);
    expect(w.alerts).toContain("sparkdream: sentry-1 still down, giving up on automatic recovery");
  }, 240_000);

  /** headscale's public /health stops answering for long enough to confirm an incident. */
  async function headscaleDark(w: World) {
    for (const c of w.db.listFleetComponents("fl")) {
      w.services.api.escrowBalances.set(c.dseq, { denom: "uact", amount: "100000000" });
    }
    w.services.rpc.darkUrls.add("headscale.sparkdream.io");
    for (let i = 0; i < 3; i++) {
      await w.fleet.tick("fl");
      await w.fleet.trackIncidents("fl");
    }
    return w.db.openIncident("fl", "headscale")!;
  }

  it("leaves a headscale alone that answers inside its container (2026-10-07: a provider blip restarted it)", async () => {
    const w = await launched();
    w.fleet.setAutoRecoverPolicy(w.db.getLaunch("fl")!, { enabled: true });
    const shells = w.services.provider.shellLog.length;
    const incident = await headscaleDark(w);
    expect(incident.confirmed_at).toBeTruthy();
    expect(incident.action).toBeNull();
    expect(incident.cause).toMatch(/answers inside its container/);
    const ran = w.services.provider.shellLog.slice(shells).map((s) => s.script);
    expect(ran.some((s) => s.includes("pkill") || s.includes("kill 1"))).toBe(false);
    expect(w.db.listFleetOps("fl", "active")).toHaveLength(0);
  }, 240_000);

  it("restarts a wedged headscale by its own process, and re-creates the container when that does not take", async () => {
    const w = await launched();
    const { address } = await opsKey(w.work, OWNER);
    w.chain.grantAll(OWNER, address, UNATTENDED_MSG_TYPES);
    setUnattendedSettings(w.db, OWNER, { enabled: true });
    w.fleet.setAutoRecoverPolicy(w.db.getLaunch("fl")!, { enabled: true });
    w.services.provider.headscaleSelf = "wedged";
    const incident = await headscaleDark(w);
    expect(incident.action).toBe("restart");
    const restart = w.services.provider.shellLog.find((s) => s.script === HEADSCALE_RESTART);
    expect(restart).toBeTruthy();
    expect(w.alerts).toContain("sparkdream: restarted headscale");

    // inside the grace period nothing more is tried
    await w.fleet.trackIncidents("fl");
    expect(w.db.listFleetOps("fl", "active")).toHaveLength(0);

    // still down past it: the restart is pushed back past the grace period
    const past = new Date(Date.now() - RESTART_GRACE_MS - 1000).toISOString();
    w.db.updateIncident(incident.id, { confirmed_at: new Date(Date.now() - RESTART_GRACE_MS - 60_000).toISOString() });
    w.db.setSetting("auto-restarts:fl:headscale", JSON.stringify([past]));
    await w.fleet.tick("fl");
    await w.fleet.trackIncidents("fl");
    const ops = w.db.listFleetOps("fl", "active");
    expect(ops.map((o) => o.kind)).toEqual(["force-redeploy"]);
    expect(JSON.parse(ops[0]!.params_json)).toMatchObject({ key: "headscale", auto: true });
    expect(w.fleet.autoStarted.has("fl")).toBe(true);

    // one escalation, not one per pass
    await w.fleet.trackIncidents("fl");
    expect(w.db.listFleetOps("fl").filter((o) => o.kind === "force-redeploy")).toHaveLength(1);
    const done = await driveUnattended(w);
    expect(done.status).toBe("completed");
    expect(w.chain.execs.flatMap((e) => e.msgs.map((m) => m.typeUrl))).toEqual([TypeUrl.UpdateDeployment]);
  }, 240_000);

  /**
   * A wedged headscale whose restart and re-created container are both done
   * and past their time, still down. `gone`: its provider reports no running
   * container (the machine under it died).
   */
  async function redeployDidNotTake(w: World, gone: boolean) {
    w.fleet.setAutoRecoverPolicy(w.db.getLaunch("fl")!, { enabled: true });
    w.services.provider.headscaleSelf = "wedged";
    const incident = await headscaleDark(w);
    const past = new Date(Date.now() - RESTART_GRACE_MS - 1000).toISOString();
    w.db.updateIncident(incident.id, { confirmed_at: new Date(Date.now() - 3_600_000).toISOString() });
    w.db.setSetting("auto-restarts:fl:headscale", JSON.stringify([past]));
    await w.fleet.tick("fl");
    await w.fleet.trackIncidents("fl");
    const redeploy = w.db.listFleetOps("fl", "active")[0]!;
    expect(redeploy.kind).toBe("force-redeploy");
    settle(w, redeploy.id);
    if (gone) {
      const status = w.services.provider.leaseStatus.bind(w.services.provider);
      const dseq = w.db.listFleetComponents("fl").find((c) => c.key === "headscale")!.dseq;
      w.services.provider.leaseStatus = async (...a: Parameters<typeof status>) => {
        const st = (await status(...a)) as { services: Record<string, object> };
        if (a[2] !== dseq) return st;
        return { ...st, services: Object.fromEntries(Object.entries(st.services).map(([k, v]) => [k, { ...v, available: 0 }])) };
      };
    }
    return incident;
  }

  /** The op ran its course some time ago (without bringing the component back). */
  function settle(w: World, opId: number) {
    w.db.setFleetOpStatus(opId, "done");
    w.db.db
      .prepare("UPDATE fleet_ops SET created_at = ? WHERE id = ?")
      .run(new Date(Date.now() - REDEPLOY_GRACE_MS - 1000).toISOString(), opId);
  }

  async function pass(w: World) {
    await w.fleet.tick("fl");
    await w.fleet.trackIncidents("fl");
  }

  it("redeploys on the same provider before it moves a component whose re-created container never came up (2026-11-22)", async () => {
    const w = await launched();
    const s = JSON.parse(w.db.getLaunch("fl")!.spec_json);
    s.topology.headscale.backup = { s3: { endpoint: "https://s3.example", bucket: "mesh", region: "auto", accessKeyId: "k", secretRef: "secret:s3-backup" } };
    w.db.setLaunchSpec("fl", JSON.stringify(s));
    const provider = w.db.listFleetComponents("fl").find((c) => c.key === "headscale")!.provider;
    await redeployDidNotTake(w, true);

    await pass(w);
    const inPlace = w.db.listFleetOps("fl", "active");
    expect(inPlace.map((o) => o.kind)).toEqual(["relaunch"]);
    const kept = JSON.parse(inPlace[0]!.params_json);
    expect(kept).toMatchObject({ key: "headscale", auto: true, stayOn: provider });
    expect(kept.avoidProviders).not.toContain(provider);
    // nothing more while it runs, nor right after it
    await pass(w);
    expect(w.db.listFleetOps("fl").filter((o) => o.kind === "relaunch")).toHaveLength(1);

    settle(w, inPlace[0]!.id);
    await pass(w);
    const move = w.db.listFleetOps("fl", "active");
    expect(move.map((o) => o.kind)).toEqual(["relaunch"]);
    const moved = JSON.parse(move[0]!.params_json);
    expect(moved.stayOn).toBeUndefined();
    expect(moved.avoidProviders).toContain(provider);

    // the ladder ends there, and says so once
    settle(w, move[0]!.id);
    await pass(w);
    await pass(w);
    expect(w.db.listFleetOps("fl", "active")).toHaveLength(0);
    expect(w.alerts.filter((a) => a.includes("giving up on automatic recovery"))).toHaveLength(1);
  }, 240_000);

  it("starts no new deployment for a container its provider reports running", async () => {
    const w = await launched();
    await redeployDidNotTake(w, false);
    await pass(w);
    await pass(w);
    expect(w.db.listFleetOps("fl", "active")).toHaveLength(0);
    expect(w.alerts.filter((a) => a.includes("giving up on automatic recovery"))).toHaveLength(1);
  }, 240_000);

  it("relaunches no mesh member while headscale is down too: its new deployment could not join (2026-11-22)", async () => {
    const w = await launched();
    w.fleet.setAutoRecoverPolicy(w.db.getLaunch("fl")!, { enabled: true });
    await headscaleDark(w);
    await sentryDies(w);
    await pass(w);
    expect(w.db.listFleetOps("fl", "active")).toHaveLength(0);

    w.services.rpc.darkUrls.delete("headscale.sparkdream.io");
    await pass(w);
    await pass(w);
    expect(w.db.listFleetOps("fl", "active").map((o) => JSON.parse(o.params_json).key)).toEqual(["sentry-1"]);
  }, 240_000);

  it("recovers headscale past an automatic op stopped on a failed step, and runs its steps first (2026-11-22)", async () => {
    const w = await launched();
    const s = JSON.parse(w.db.getLaunch("fl")!.spec_json);
    s.topology.headscale.backup = { s3: { endpoint: "https://s3.example", bucket: "mesh", region: "auto", accessKeyId: "k", secretRef: "secret:s3-backup" } };
    w.db.setLaunchSpec("fl", JSON.stringify(s));
    await redeployDidNotTake(w, true);
    // a validator's automatic relaunch, stopped where it asks headscale for a join key
    const parked = w.db.createFleetOp("fl", "relaunch", { key: "val-0", generation: 1, auto: true });
    w.db.db
      .prepare("INSERT INTO launch_steps (launch_id, name, status, finished_at, error) VALUES ('fl', ?, 'error', ?, ?)")
      .run(`op${parked}:deploy`, new Date().toISOString(), "lease shell: no active replicase for service");
    w.db.setLaunchStatus("fl", "paused");
    // such a failure is re-run by itself, like a broken connection
    expect(await w.fleet.autoRetryDue("fl", Date.now() + 61_000)).toBe(true);

    await pass(w);
    const ops = w.db.listFleetOps("fl", "active").map((o) => ({ id: o.id, ...JSON.parse(o.params_json) }));
    expect(ops.map((o) => o.key)).toEqual(["val-0", "headscale"]);
    expect(ops[1]).toMatchObject({ auto: true, ahead: true });
    expect(w.fleet.autoStarted.has("fl")).toBe(true);
    const names = buildOpSteps(w.db, "fl").map((st) => st.name);
    const first = (id: number) => names.findIndex((n) => n.startsWith(`op${id}:`));
    expect(first(ops[1]!.id)).toBeLessThan(first(parked));

  }, 240_000);

  it("does not recover headscale past a stopped op the user started: that one is theirs to resume", async () => {
    const w2 = await launched();
    await redeployDidNotTake(w2, true);
    const mine = w2.db.createFleetOp("fl", "relaunch", { key: "val-0", generation: 1 });
    w2.db.db
      .prepare("INSERT INTO launch_steps (launch_id, name, status, error) VALUES ('fl', ?, 'error', 'x')")
      .run(`op${mine}:deploy`);
    w2.db.setLaunchStatus("fl", "paused");
    await pass(w2);
    expect(w2.db.listFleetOps("fl", "active").map((o) => o.id)).toEqual([mine]);
  }, 240_000);

  it("backs up a sentry before it relaunches the chain's only validator from an old backup (2026-11-23)", async () => {
    process.env.TEST_UNATTENDED_S3_SECRET = "s3cr3t";
    const w = await launched();
    const s = JSON.parse(w.db.getLaunch("fl")!.spec_json);
    s.topology.headscale.backup = { s3: { endpoint: "https://s3.example", bucket: "bk", region: "auto", accessKeyId: "k", secretRef: "env:TEST_UNATTENDED_S3_SECRET" } };
    w.db.setLaunchSpec("fl", JSON.stringify(s));
    w.fleet.setAutoRecoverPolicy(w.db.getLaunch("fl")!, { enabled: true });
    // the chain stopped at 5000 with its validator; nothing was ever backed up
    w.services.rpc.stoppedHeights.set("", { height: 5000, catchingUp: false });
    const val = w.db.listFleetComponents("fl").find((c) => c.key === "val-0")!;
    w.services.api.leaseStates.set(val.dseq, "closed");
    await pass(w);
    await pass(w);
    const backup = w.db.listFleetOps("fl", "active");
    expect(backup.map((o) => o.kind)).toEqual(["data-backup"]);
    expect(JSON.parse(backup[0]!.params_json)).toMatchObject({ source: "sentry-1", auto: true, before: "val-0" });
    expect(w.alerts).toContain("sparkdream: backing up the chain before val-0 is relaunched");

    // the relaunch follows the backup, and no second backup is asked for
    // even when the first left nothing to restore
    w.db.setFleetOpStatus(backup[0]!.id, "done");
    await pass(w);
    await pass(w);
    const next = w.db.listFleetOps("fl", "active");
    expect(next.map((o) => o.kind)).toEqual(["relaunch"]);
    expect(JSON.parse(next[0]!.params_json)).toMatchObject({ key: "val-0", auto: true });
    expect(w.db.listFleetOps("fl").filter((o) => o.kind === "data-backup")).toHaveLength(1);
  }, 240_000);

  it("leaves the next try to whoever worked on the component by hand since the last automatic one", async () => {
    const w = await launched();
    await redeployDidNotTake(w, true);
    w.db.setFleetOpStatus(w.db.createFleetOp("fl", "force-redeploy", { key: "headscale" }), "done");
    await pass(w);
    expect(w.db.listFleetOps("fl", "active")).toHaveLength(0);
    expect(w.alerts.some((a) => a.includes("needs you") || a.includes("giving up"))).toBe(false);
  }, 240_000);

  it("counts no check taken while the launcher's own machine stalls, and moves nothing on one", async () => {
    const w = await launched();
    w.fleet.setAutoRecoverPolicy(w.db.getLaunch("fl")!, { enabled: true });
    let stall: string | null = "the launcher's own one-second timer fired 9.0s late, 4s ago";
    w.services.localHealth = { trouble: () => stall };
    for (const c of w.db.listFleetComponents("fl")) {
      w.services.api.escrowBalances.set(c.dseq, { denom: "uact", amount: "100000000" });
    }
    // every probe of the stalled machine fails, pass after pass
    w.services.rpc.chainHalted = true;
    for (let i = 0; i < 5; i++) {
      await w.fleet.tick("fl");
      await w.fleet.trackIncidents("fl");
    }
    expect(w.db.listIncidents("fl")).toHaveLength(0);
    expect(w.db.openIncident("fl", "sentry-1")).toBeUndefined();
    expect(w.db.listFleetOps("fl", "active")).toHaveLength(0);
    expect(w.alerts).toHaveLength(0);

    // the machine settles and the fleet reads fine: nothing ever happened
    stall = null;
    w.services.rpc.chainHalted = false;
    await w.fleet.tick("fl");
    await w.fleet.trackIncidents("fl");
    expect(w.db.openIncident("fl", "sentry-1")).toBeUndefined();
    expect(w.alerts).toHaveLength(0);
  }, 240_000);

  it("a stall wipes the checks counted before it: confirming takes a full run of clean ones", async () => {
    const w = await launched();
    w.fleet.setAutoRecoverPolicy(w.db.getLaunch("fl")!, { enabled: true });
    let stall: string | null = null;
    w.services.localHealth = { trouble: () => stall };
    const sentry = w.db.listFleetComponents("fl").find((c) => c.key === "sentry-1")!;
    w.services.api.leaseStates.set(sentry.dseq, "closed");
    await w.fleet.tick("fl");
    await w.fleet.trackIncidents("fl");
    expect(w.db.openIncident("fl", "sentry-1")?.checks).toBe(1);
    stall = "the launcher's own one-second timer fired 9.0s late, 1s ago";
    await w.fleet.tick("fl");
    await w.fleet.trackIncidents("fl");
    expect(w.db.openIncident("fl", "sentry-1")).toBeUndefined();
    expect(w.db.listFleetOps("fl", "active")).toHaveLength(0);

    // a real outage is still recovered once the machine runs smoothly
    stall = null;
    for (let i = 0; i < 2; i++) {
      await w.fleet.tick("fl");
      await w.fleet.trackIncidents("fl");
    }
    expect(w.db.listFleetOps("fl", "active").map((o) => o.kind)).toEqual(["relaunch"]);
  }, 240_000);

  it("holds components on different providers that stop answering together, until they have stayed down", async () => {
    const w = await launched();
    w.fleet.setAutoRecoverPolicy(w.db.getLaunch("fl")!, { enabled: true });
    for (const c of w.db.listFleetComponents("fl")) {
      w.services.api.escrowBalances.set(c.dseq, { denom: "uact", amount: "100000000" });
    }
    const sentries = w.db.listFleetComponents("fl").filter((c) => c.key.startsWith("sentry-"));
    expect(new Set(sentries.map((c) => c.provider)).size).toBe(2);
    // no sentry's RPC answers: the launcher's network, as far as it can tell
    w.services.rpc.chainHalted = true;
    for (let i = 0; i < 4; i++) {
      await w.fleet.tick("fl");
      await w.fleet.trackIncidents("fl");
    }
    expect(w.db.openIncident("fl", "sentry-0")?.confirmed_at).toBeTruthy();
    expect(w.db.openIncident("fl", "sentry-1")?.confirmed_at).toBeTruthy();
    const held = w.alerts.filter((a) => a.includes("left alone"));
    expect(held).toContain("sparkdream: sentry-0 left alone: the problem may be on the launcher's side");
    expect(held).toContain("sparkdream: sentry-1 left alone: the problem may be on the launcher's side");
    // alerted once each, however many passes they are held
    expect(new Set(held).size).toBe(held.length);
    expect(w.alerts.some((a) => a.includes("restarted") || a.includes("recovering"))).toBe(false);
    expect(w.db.listFleetOps("fl", "active")).toHaveLength(0);

    // still down long after: no passing local problem, recovery goes ahead
    const real = Date.now;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => real() + TOGETHER_HOLD_MS + 60_000);
    try {
      await w.fleet.tick("fl");
      await w.fleet.trackIncidents("fl");
    } finally {
      spy.mockRestore();
    }
    expect(w.alerts.some((a) => a.includes("restarted sentry-") || a.includes("recovering sentry-"))).toBe(true);
  }, 240_000);

  it("leaves a component that stopped answering alone while its lease is open, and moves it only if it stays down (2026-11-18)", async () => {
    const w = await launched();
    w.fleet.setAutoRecoverPolicy(w.db.getLaunch("fl")!, { enabled: true });
    for (const c of w.db.listFleetComponents("fl")) {
      w.services.api.escrowBalances.set(c.dseq, { denom: "uact", amount: "100000000" });
    }
    // one sentry's provider stops answering the launcher; its lease stays open
    const sentry = w.db.listFleetComponents("fl").find((c) => c.key === "sentry-1")!;
    w.services.provider.apiDownDseqs.add(sentry.dseq);
    for (let i = 0; i < 4; i++) {
      await w.fleet.tick("fl");
      await w.fleet.trackIncidents("fl");
    }
    const incident = w.db.openIncident("fl", "sentry-1")!;
    expect(incident.confirmed_at).toBeTruthy();
    expect(incident.action).toBe("relaunch");
    expect(w.db.listFleetOps("fl", "active")).toHaveLength(0);
    expect(w.alerts.filter((a) => a.includes("left alone"))).toEqual(["sparkdream: sentry-1 left alone for now: its lease is still open"]);

    // it answers again within the hold: nothing was ever done to it
    w.services.provider.apiDownDseqs.delete(sentry.dseq);
    const real = Date.now;
    let spy = vi.spyOn(Date, "now").mockImplementation(() => real() + 120_000);
    try {
      await w.fleet.tick("fl");
      await w.fleet.trackIncidents("fl");
    } finally {
      spy.mockRestore();
    }
    expect(w.db.openIncident("fl", "sentry-1")).toBeUndefined();
    expect(w.db.listFleetOps("fl")).toHaveLength(0);

    // down again, and still down past the hold: now it is moved
    w.services.provider.apiDownDseqs.add(sentry.dseq);
    spy = vi.spyOn(Date, "now").mockImplementation(() => real() + 240_000);
    try {
      for (let i = 0; i < 4; i++) {
        await w.fleet.tick("fl");
        await w.fleet.trackIncidents("fl");
      }
    } finally {
      spy.mockRestore();
    }
    expect(w.db.listFleetOps("fl", "active")).toHaveLength(0);
    spy = vi.spyOn(Date, "now").mockImplementation(() => real() + 240_000 + UNREACHABLE_HOLD_MS + 60_000);
    try {
      await w.fleet.tick("fl");
      await w.fleet.trackIncidents("fl");
    } finally {
      spy.mockRestore();
    }
    const op = w.db.listFleetOps("fl", "active")[0];
    expect(op?.kind).toBe("relaunch");
    expect(JSON.parse(op!.params_json)).toMatchObject({ key: "sentry-1", auto: true });
  }, 240_000);

  it("does not move a component again on an incident from before a relaunch by hand (2026-11-18)", async () => {
    const w = await launched();
    w.fleet.setAutoRecoverPolicy(w.db.getLaunch("fl")!, { enabled: true });
    const busy = w.db.createFleetOp("fl", "data-backup", { source: "sentry-0" });
    const sentry = await sentryDies(w);
    expect(w.db.openIncident("fl", "sentry-1")?.confirmed_at).toBeTruthy();
    // the owner relaunches it by hand before the automatic recovery's turn comes
    await new Promise((r) => setTimeout(r, 5));
    const manual = await w.fleet.requestRelaunch(w.db.getLaunch("fl")!, sentry, { manualBid: true });
    w.db.setFleetOpStatus(busy, "done");
    // while that relaunch runs, the sentry is not judged at all
    await w.fleet.tick("fl");
    await w.fleet.trackIncidents("fl");
    expect(w.db.listFleetOps("fl", "active").map((o) => o.id)).toEqual([manual]);
    // and once it is done, the incident from before it starts nothing
    w.db.setFleetOpStatus(manual, "done");
    for (let i = 0; i < 3; i++) await w.fleet.trackIncidents("fl");
    expect(w.db.listFleetOps("fl", "active")).toHaveLength(0);
    expect(w.alerts.some((a) => a.includes("recovering sentry-1"))).toBe(false);
  }, 240_000);

  it("an outage that starts during another op is recovered once that op is done", async () => {
    const w = await launched();
    w.fleet.setAutoRecoverPolicy(w.db.getLaunch("fl")!, { enabled: true });
    const busy = w.db.createFleetOp("fl", "data-backup", { source: "sentry-0" });
    await sentryDies(w);
    expect(w.db.listFleetOps("fl", "active").map((o) => o.kind)).toEqual(["data-backup"]);

    w.db.setFleetOpStatus(busy, "done");
    await w.fleet.trackIncidents("fl");
    const op = w.db.listFleetOps("fl", "active")[0];
    expect(op?.kind).toBe("relaunch");
    expect(JSON.parse(op!.params_json)).toMatchObject({ key: "sentry-1", auto: true });
  }, 240_000);
});

describe("gas for a tx paid through the fee allowance", () => {
  it("covers what the simulation leaves out, for small txs as for large ones (2026-11-18: out of gas at 1.4x)", () => {
    // simulated, and what the tx then used on mainnet (about 32,000 more)
    expect(unattendedGas(48_585)).toBeGreaterThan(48_585 + 32_000);
    expect(unattendedGas(66_621)).toBeGreaterThan(66_621 + 32_000);
    expect(unattendedGas(267_000)).toBeGreaterThan(300_000);
    // the old limit, which every MsgUpdateDeployment ran past
    expect(Math.ceil(48_585 * 1.4)).toBeLessThan(48_585 + 32_000);
  });
});

describe("signing one pending tx at a time", () => {
  it("a second call while the first signs does nothing", async () => {
    const w = await launched();
    const { address } = await opsKey(w.work, OWNER);
    w.chain.grantAll(OWNER, address, UNATTENDED_MSG_TYPES);
    setUnattendedSettings(w.db, OWNER, { enabled: true });
    w.fleet.setAutoRecoverPolicy(w.db.getLaunch("fl")!, { enabled: true });
    await sentryDies(w);
    // drive to the first signature of the auto relaunch
    const s = withDefaults(JSON.parse(w.db.getLaunch("fl")!.spec_json));
    await runLaunch(w.db, "fl", s, w.work, [...buildPreLaunchOpSteps(w.db, "fl"), ...allSteps(), ...buildOpSteps(w.db, "fl")], w.services, () => {});
    let release!: () => void;
    const exec = w.chain.exec.bind(w.chain);
    w.chain.exec = async (...a) => {
      await new Promise<void>((r) => (release = r));
      return exec(...a);
    };
    const first = w.fleet.signUnattended("fl");
    await new Promise((r) => setTimeout(r, 10));
    expect(await w.fleet.signUnattended("fl")).toBe(false);
    release();
    expect(await first).toBe(true);
    expect(w.chain.execs).toHaveLength(1);
  }, 240_000);
});

describe("a refused broadcast", () => {
  it("is alerted once, not swallowed, and leaves the tx for Keplr", async () => {
    const w = await launched();
    const { address } = await opsKey(w.work, OWNER);
    w.chain.grantAll(OWNER, address, UNATTENDED_MSG_TYPES);
    setUnattendedSettings(w.db, OWNER, { enabled: true });
    w.fleet.setAutoRecoverPolicy(w.db.getLaunch("fl")!, { enabled: true });
    await sentryDies(w);
    const s = withDefaults(JSON.parse(w.db.getLaunch("fl")!.spec_json));
    await runLaunch(w.db, "fl", s, w.work, [...buildPreLaunchOpSteps(w.db, "fl"), ...allSteps(), ...buildOpSteps(w.db, "fl")], w.services, () => {});
    w.chain.exec = async () => {
      throw new Error("insufficient fees; got: 10056uact required: 1006uakt");
    };
    await expect(w.fleet.signUnattended("fl")).rejects.toThrow(/insufficient fees/);
    await expect(w.fleet.signUnattended("fl")).rejects.toThrow(/insufficient fees/);
    expect(w.alerts.filter((a) => a === "sparkdream: automatic recovery could not sign")).toHaveLength(1);
    expect(w.db.nextPendingTx("fl")?.status).toBe("pending");
  }, 240_000);
});

describe("granting", () => {
  it("refuses an owner that is not an address shape (it names the key file)", async () => {
    const work = tmp();
    await expect(opsKey(work, "../../../tmp/x")).rejects.toThrow(/not an Akash address/);
    await expect(opsKey(work, "akash1abc/../x")).rejects.toThrow(/not an Akash address/);
    expect(fs.existsSync(path.join(work, "secrets"))).toBe(false);
  });

  it("builds the grant for a fresh key: four msg types and an Exec-only fee allowance, adopted once on chain", async () => {
    const w = await launched();
    const { address: first } = await opsKey(w.work, OWNER);
    const msgs = await w.fleet.unattendedMsgs(OWNER, "grant", 30);
    expect(msgs.filter((m) => m.typeUrl === TypeUrl.Grant).map((m) => (m.value as any).msg_type_url)).toEqual([
      ...UNATTENDED_MSG_TYPES,
    ]);
    const allowance = msgs.find((m) => m.typeUrl === TypeUrl.GrantAllowance)!.value as any;
    const next = allowance.grantee as string;
    expect(next).not.toBe(first);
    expect(allowance.allowed_messages).toEqual([TypeUrl.Exec]);
    // fees are paid in uakt, the only fee denom Akash nodes take
    expect(allowance.spend_limit).toEqual([{ denom: "uakt", amount: "5000000" }]);
    // the current key holds nothing: nothing to withdraw
    expect(msgs.some((m) => m.typeUrl === TypeUrl.Revoke || m.typeUrl === TypeUrl.RevokeAllowance)).toBe(false);
    // an abandoned prompt asks again for the same next key
    const again = await w.fleet.unattendedMsgs(OWNER, "grant", 30);
    expect((again.find((m) => m.typeUrl === TypeUrl.GrantAllowance)!.value as any).grantee).toBe(next);
    // not adopted until the grant is on chain
    expect((await w.fleet.unattendedStatus(OWNER)).grantee).toBe(first);
    w.chain.grantAll(OWNER, next, UNATTENDED_MSG_TYPES);
    expect((await w.fleet.unattendedStatus(OWNER)).grantee).toBe(next);
    expect((await opsKey(w.work, OWNER)).address).toBe(next);
    const files = fs.readdirSync(path.join(w.work, "secrets")).filter((f) => f.startsWith(`unattended-${OWNER}`));
    expect(files.some((f) => f.includes(".retired-"))).toBe(true);
    expect(files.some((f) => f.includes(".next."))).toBe(false);
  }, 120_000);

  it("a renewal moves to a new key and withdraws what the old one holds; a revoke names only what the chain holds", async () => {
    const w = await launched();
    const { address } = await opsKey(w.work, OWNER);
    const chain = w.chain;
    chain.grantAll(OWNER, address, UNATTENDED_MSG_TYPES.slice(0, 2));
    chain.allowances.set(`${OWNER}/${address}`, { spendLimit: [{ denom: "uakt", amount: "5000000" }], expiration: null });

    const renew = await w.fleet.unattendedMsgs(OWNER, "grant", 30);
    // the old pair is withdrawn, never re-granted (feegrant's revoke leaves a
    // stale expiry entry that would later delete the pair's new allowance)
    expect(renew.filter((m) => m.typeUrl === TypeUrl.Revoke).map((m) => (m.value as any).grantee)).toEqual([address, address]);
    expect(renew.filter((m) => m.typeUrl === TypeUrl.RevokeAllowance).map((m) => (m.value as any).grantee)).toEqual([address]);
    const grantees = new Set(renew.filter((m) => m.typeUrl === TypeUrl.Grant || m.typeUrl === TypeUrl.GrantAllowance).map((m) => (m.value as any).grantee));
    expect(grantees.size).toBe(1);
    expect(grantees.has(address)).toBe(false);

    const revoke = await w.fleet.unattendedMsgs(OWNER, "revoke");
    expect(revoke.filter((m) => m.typeUrl === TypeUrl.Revoke).map((m) => (m.value as any).msg_type_url)).toEqual(
      UNATTENDED_MSG_TYPES.slice(0, 2),
    );
    expect(revoke.some((m) => m.typeUrl === TypeUrl.RevokeAllowance)).toBe(true);

    chain.grantsByPair.clear();
    chain.allowances.clear();
    await expect(w.fleet.unattendedMsgs(OWNER, "revoke")).rejects.toThrow(/nothing to revoke/);
  }, 120_000);

  it("refuses to build a grant when the current key's grant cannot be read", async () => {
    const w = await launched();
    w.chain.grants = async () => {
      throw new Error("HTTP 521");
    };
    await expect(w.fleet.unattendedMsgs(OWNER, "grant", 30)).rejects.toThrow(/could not read/);
  }, 120_000);
});

describe("a broken connection during an automatic op (2026-11-19)", () => {
  /** An auto relaunch of sentry-1 whose join-key mint hangs up `times` times. */
  async function mintHangsUp(times: number) {
    const w = await launched();
    const { address } = await opsKey(w.work, OWNER);
    w.chain.grantAll(OWNER, address, UNATTENDED_MSG_TYPES);
    setUnattendedSettings(w.db, OWNER, { enabled: true });
    w.fleet.setAutoRecoverPolicy(w.db.getLaunch("fl")!, { enabled: true });
    await sentryDies(w);
    const shell = w.services.provider.shellExec.bind(w.services.provider);
    const state = { left: times, hangUps: 0 };
    w.services.provider.shellExec = async (...a: Parameters<typeof shell>) => {
      if (String(a[6].at(-1)).includes("preauthkeys create") && state.left > 0) {
        state.left--;
        state.hangUps++;
        throw new Error("socket hang up");
      }
      return shell(...a);
    };
    return { w, state };
  }
  const failedStep = (w: World) => w.db.listSteps("fl").find((s) => s.status === "error");

  it("the join-key mint is tried again within the step", async () => {
    const { w, state } = await mintHangsUp(2);
    expect((await driveUnattended(w)).status).toBe("completed");
    expect(state.hangUps).toBe(2);
  }, 240_000);

  it("a step that still fails is re-run by itself after a minute, where it waited for a click", async () => {
    const { w, state } = await mintHangsUp(4);
    expect((await driveUnattended(w)).status).toBe("paused");
    const step = failedStep(w)!;
    expect(step.name).toMatch(/^op\d+:deploy$/);
    expect(step.error).toBe("socket hang up");
    const failedAt = Date.parse(step.finished_at!);
    expect(await w.fleet.autoRetryDue("fl", failedAt + 30_000)).toBe(false);
    expect(await w.fleet.autoRetryDue("fl", failedAt + 61_000)).toBe(true);
    expect((await driveUnattended(w)).status).toBe("completed");
    expect(state.hangUps).toBe(4);
    expect(await w.fleet.autoRetryDue("fl")).toBe(false);
  }, 240_000);

  it("waits longer after each failure, then alerts once and leaves it to the user", async () => {
    const { w } = await mintHangsUp(Infinity);
    expect((await driveUnattended(w)).status).toBe("paused");
    const failedAt = Date.parse(failedStep(w)!.finished_at!);
    expect(await w.fleet.autoRetryDue("fl", failedAt + 61_000)).toBe(true);
    // the second re-run waits two minutes
    expect(await w.fleet.autoRetryDue("fl", failedAt + 61_000)).toBe(false);
    expect(await w.fleet.autoRetryDue("fl", failedAt + 121_000)).toBe(true);
    for (let i = 2; i < AUTO_RETRY_LIMIT; i++) {
      expect(await w.fleet.autoRetryDue("fl", failedAt + 3_600_000)).toBe(true);
    }
    expect(await w.fleet.autoRetryDue("fl", failedAt + 3_600_000)).toBe(false);
    expect(await w.fleet.autoRetryDue("fl", failedAt + 7_200_000)).toBe(false);
    expect(w.alerts.filter((a) => a === "sparkdream: automatic recovery needs you")).toHaveLength(1);
  }, 240_000);

  it("leaves any other error, and an op the user started, waiting for Retry", async () => {
    const { w } = await mintHangsUp(Infinity);
    expect((await driveUnattended(w)).status).toBe("paused");
    const step = failedStep(w)!;
    const later = Date.parse(step.finished_at!) + 3_600_000;
    w.db.stepFailed("fl", step.name, "lease shell: exit 1");
    expect(await w.fleet.autoRetryDue("fl", later)).toBe(false);
    w.db.stepFailed("fl", step.name, "socket hang up");
    const op = w.db.listFleetOps("fl", "active")[0]!;
    const params = JSON.parse(op.params_json);
    delete params.auto;
    w.db.updateFleetOpParams(op.id, params);
    expect(await w.fleet.autoRetryDue("fl", later)).toBe(false);
  }, 240_000);
});
