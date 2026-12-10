import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { testnetSpec, withDefaults, type LaunchSpec } from "@sparkdream/launch-spec";
import { ConductorDb } from "../src/db.js";
import { runWithSigner } from "../src/engine.js";
import { FleetService } from "../src/fleet.js";
import { buildOpSteps, buildPreLaunchOpSteps } from "../src/fleet-ops.js";
import { allSteps } from "../src/index.js";
import { BACKUP_SCRIPT, dataBackups, lastDataBackup, presignGet, restoreProgress, VERIFY_SCRIPT } from "../src/data-backup.js";
import { setAlertSettings } from "../src/incidents.js";
import { fakeServices, FakeSigner, type FakeWorld } from "./fakes.js";

const tmpDirs: string[] = [];
function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "conductor-databk-"));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

process.env.TEST_DATA_S3_SECRET = "s3cr3t";

function spec(sentries = 2): LaunchSpec {
  return testnetSpec({
    network: { name: "sparkdream", type: "testnet", bech32Prefix: "sprkdrm" },
    security: { keyMode: "tmkms" },
    providers: { policy: { antiAffinity: "strict" } },
    topology: {
      validators: { count: 1 },
      sentries: { count: sentries },
      components: { explorer: { enabled: false }, frontend: { enabled: false }, hub: { enabled: false } },
      headscale: {
        domain: "headscale.sparkdream.io",
        backup: {
          s3: {
            endpoint: "https://endpoint.4everland.co",
            bucket: "bk",
            region: "us-west-2",
            accessKeyId: "AK",
            secretRef: "env:TEST_DATA_S3_SECRET",
          },
        },
      },
    },
  });
}

interface World {
  work: string;
  db: ConductorDb;
  services: FakeWorld;
  fleet: FleetService;
  signer: FakeSigner;
}

async function launched(s = spec()): Promise<World> {
  const work = tmp();
  const db = new ConductorDb(path.join(work, "state.db"));
  const services = fakeServices();
  const signer = new FakeSigner();
  db.createLaunch("fl", JSON.stringify(s), "akash1owner");
  expect((await runWithSigner(db, "fl", s, work, allSteps(), services, signer)).status).toBe("completed");
  const fleet = new FleetService(db, services, work);
  fleet.materialize("fl");
  return { work, db, services, fleet, signer };
}

async function driveOps(w: World) {
  const s = withDefaults(JSON.parse(w.db.getLaunch("fl")!.spec_json));
  const steps = [...buildPreLaunchOpSteps(w.db, "fl"), ...allSteps(), ...buildOpSteps(w.db, "fl")];
  return runWithSigner(w.db, "fl", s, w.work, steps, w.services, w.signer);
}

const row = (w: World, key: string) => w.db.listFleetComponents("fl").find((c) => c.key === key)!;
const sshId = (w: World, key: string) => `${row(w, key).ssh_host}:${row(w, key).ssh_port}`;

async function backedUp(): Promise<World> {
  const w = await launched();
  w.fleet.requestDataBackup(w.db.getLaunch("fl")!);
  expect((await driveOps(w)).status).toBe("completed");
  return w;
}

describe("taking a chain-data backup", () => {
  it("copies the non-public sentry while it is held, then lets it start again", async () => {
    const w = await launched();
    const { opId, source } = w.fleet.requestDataBackup(w.db.getLaunch("fl")!);
    expect(source).toBe("sentry-1");
    expect((await driveOps(w)).status).toBe("completed");
    expect(w.db.listFleetOps("fl").find((o) => o.id === opId)!.status).toBe("done");

    const id = sshId(w, "sentry-1");
    // stopped by one container restart under the hold (the fake throws if
    // the copy starts while the node runs), and running again after
    expect(w.services.ssh.containerRestarts.get(id)).toBe(1);
    expect(w.services.ssh.holds.has(id)).toBe(false);
    expect(w.services.ssh.started.has(id)).toBe(true);
    // sentry-0 (public endpoints) was never touched
    expect(w.services.ssh.containerRestarts.get(sshId(w, "sentry-0"))).toBeUndefined();

    const [record] = dataBackups(w.db, "fl");
    expect(record!.from).toBe("sentry-1");
    // read as the hold stopped it (a held node does not answer), not prepare's earlier one
    expect(record!.height).toBe(Number(w.services.ssh.heldHeights.get(id)));
    expect(record!.height).toBeGreaterThan(w.db.stepOutput<{ height: number }>("fl", `op${opId}:prepare`)!.height);
    expect(record!.genesisSha).toMatch(/^[0-9a-f]{64}$/);
    // read back and unpacked before it was recorded, with the upload's hash
    expect(record!.verified).toBe(true);
    expect(record!.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(w.services.ssh.files.get(`${id}|/tmp/sd-verify.age`)).toMatch(/^AGE-SECRET-KEY-/);
    expect([...w.services.ssh.s3Objects]).toEqual([`bk/sparkdream-launcher/sparkdream-1/chain-data/${record!.name}`]);
    // the secret reached the node only through the uploaded env file
    expect(w.services.ssh.execLog.some((e) => e.command.includes("s3cr3t"))).toBe(false);
  }, 180_000);

  it("parks with the reason when the node image has no backup tools", async () => {
    const w = await launched();
    w.services.ssh.backupToolsMissing = "missing s5cmd\nmissing hold";
    const { opId } = w.fleet.requestDataBackup(w.db.getLaunch("fl")!);
    const parked = await driveOps(w);
    expect(parked.status).toBe("awaiting-user");
    expect(parked.failedStep).toBe(`op${opId}:prepare`);
    expect(parked.reason).toContain("missing s5cmd, missing hold");
    expect(w.services.ssh.containerRestarts.size).toBe(0);
  }, 180_000);

  it("a failed upload releases the node and pauses", async () => {
    const w = await launched();
    w.services.ssh.backupFails = true;
    const { opId } = w.fleet.requestDataBackup(w.db.getLaunch("fl")!);
    const parked = await driveOps(w);
    expect(parked.failedStep).toBe(`op${opId}:upload`);
    expect(w.services.ssh.holds.has(sshId(w, "sentry-1"))).toBe(false);
    expect(dataBackups(w.db, "fl")).toEqual([]);
  }, 180_000);

  it("a resumed upload stops the node again before copying", async () => {
    const w = await launched();
    w.services.ssh.backupFails = true;
    const { opId } = w.fleet.requestDataBackup(w.db.getLaunch("fl")!);
    expect((await driveOps(w)).failedStep).toBe(`op${opId}:upload`);
    const id = sshId(w, "sentry-1");
    expect(w.services.ssh.started.has(id)).toBe(true); // released after the failure

    w.services.ssh.backupFails = false;
    // the fake throws if the copy starts while the node runs
    expect((await driveOps(w)).status).toBe("completed");
    expect(w.services.ssh.containerRestarts.get(id)).toBe(2);
    expect(w.services.ssh.holds.has(id)).toBe(false);
    expect(dataBackups(w.db, "fl")).toHaveLength(1);
    // the node ran on between the tries: the record names the height copied, not prepare's
    const prepared = w.db.stepOutput<{ height: number }>("fl", `op${opId}:prepare`)!.height;
    const [record] = dataBackups(w.db, "fl");
    expect(record!.height).toBeGreaterThan(prepared);
    expect(record!.name).toBe(`${record!.name.replace(/-h\d+\.tar\.zst\.age$/, "")}-h${record!.height}.tar.zst.age`);
  }, 240_000);

  it("a copy that dies with its container is stopped, released and paused, not waited on forever", async () => {
    const w = await launched();
    const id = () => sshId(w, "sentry-1");
    w.services.ssh.scriptsDie.add(id());
    const { opId } = w.fleet.requestDataBackup(w.db.getLaunch("fl")!);
    const parked = await driveOps(w);
    expect(parked.failedStep).toBe(`op${opId}:upload`);
    expect(parked.reason).toContain("stopped without finishing");
    expect(w.services.ssh.stoppedScripts).toContain(`${id()}|sd-backup`);
    expect(w.services.ssh.holds.has(id())).toBe(false);
    expect(dataBackups(w.db, "fl")).toEqual([]);
  }, 180_000);

  it("a copy that stops reading is given up after ten minutes, not waited on for hours", async () => {
    const w = await launched();
    const id = sshId(w, "sentry-1");
    // 2026-10-12: tar sat at 33 MB behind a hung uploader, the script alive
    w.services.ssh.backupStalledAt.set(id, 33);
    w.services.ssh.dataUsageMb.set(id, 1450);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const labels: Array<{ label: string; percent?: number | undefined }> = [];
      w.services.sleep = async (ms: number) => {
        vi.setSystemTime(Date.now() + ms);
        const progress = w.db.listFleetOps("fl").find((o) => o.kind === "data-backup")?.progress_json;
        if (progress) labels.push(JSON.parse(progress) as { label: string; percent?: number });
      };
      const { opId } = w.fleet.requestDataBackup(w.db.getLaunch("fl")!);
      const parked = await driveOps(w);
      // how far the copy got, out of the data directory's size
      expect(labels.at(-1)).toMatchObject({
        label: "copying sentry-1's chain data to the bucket (33 of 1,450 MB, waiting on the upload)",
        percent: 2.3,
      });
      // the pace over tar's whole run (33 MB in 60s), whatever the watch saw
      expect(labels[0]).toMatchObject({
        label: "copying sentry-1's chain data to the bucket (33 of 1,450 MB)",
        etaSeconds: Math.round((1450 - 33) / (33 / 60)),
      });
      expect(parked.failedStep).toBe(`op${opId}:upload`);
      expect(parked.reason).toContain("no progress for 10 minutes (stuck at 33 MB)");
      expect(w.services.ssh.stoppedScripts).toContain(`${id}|sd-backup`);
      expect(w.services.ssh.holds.has(id)).toBe(false);
      expect(w.services.ssh.started.has(id)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  }, 180_000);

  it("shows how far the check has read the backup back", async () => {
    const w = await launched();
    const id = sshId(w, "sentry-1");
    w.services.ssh.dataUsageMb.set(id, 1000);
    w.services.ssh.verifyReads.set(id, [[100, 20], [400, 50], [400, 65]]);
    const seen: Array<{ label: string; percent?: number; etaSeconds?: number }> = [];
    w.services.sleep = async () => {
      const progress = w.db.listFleetOps("fl").find((o) => o.kind === "data-backup")?.progress_json;
      if (progress) seen.push(JSON.parse(progress) as { label: string });
    };
    w.fleet.requestDataBackup(w.db.getLaunch("fl")!);
    expect((await driveOps(w)).status).toBe("completed");
    const check = seen.filter((s) => s.label.startsWith("reading the backup back"));
    expect(check.map((s) => s.label.replace(/^.*\(/, "("))).toEqual([
      "(100 of 1,000 MB)",
      "(400 of 1,000 MB)",
      "(400 of 1,000 MB, waiting on the download)",
    ]);
    expect(check[1]).toMatchObject({ percent: 40, etaSeconds: 75 });
    expect(dataBackups(w.db, "fl")[0]!.verified).toBe(true);
  }, 180_000);

  it("aborting stops the copy on the node and lets it start again", async () => {
    const w = await launched();
    const id = sshId(w, "sentry-1");
    w.services.ssh.backupStalledAt.set(id, 33);
    const { opId } = w.fleet.requestDataBackup(w.db.getLaunch("fl")!);
    let polls = 0;
    w.services.sleep = async () => {
      if (++polls === 3) {
        expect(w.services.ssh.holds.has(id)).toBe(true);
        await w.fleet.requestAbortOp(w.db.getLaunch("fl")!, opId);
      }
    };
    await driveOps(w);
    expect(w.db.listFleetOps("fl").find((o) => o.id === opId)!.status).toBe("aborted");
    expect(w.services.ssh.stoppedScripts).toContain(`${id}|sd-backup`);
    expect(w.services.ssh.holds.has(id)).toBe(false);
    expect(w.services.ssh.started.has(id)).toBe(true);
    expect(w.db.getSetting("data-backup-pending:fl")).toBeFalsy();
  }, 180_000);

  it("refuses to hold a node in wait mode instead of restarting it into nothing", async () => {
    const w = await launched();
    const id = sshId(w, "sentry-1");
    w.services.ssh.waitMode.add(id);
    w.fleet.requestDataBackup(w.db.getLaunch("fl")!);
    const res = await driveOps(w);
    expect(res.status).not.toBe("completed");
    expect(w.services.ssh.containerRestarts.get(id)).toBeUndefined();
    expect(w.services.ssh.holds.has(id)).toBe(false);
  }, 180_000);

  it("schedules only with a sentry to spare", async () => {
    const one = await launched(spec(1));
    one.fleet.setDataBackupSchedule(one.db.getLaunch("fl")!, "daily");
    expect(one.fleet.dataBackupDue("fl")).toBe(false);

    const two = await launched();
    expect(two.fleet.dataBackupDue("fl")).toBe(false); // off by default
    two.fleet.setDataBackupSchedule(two.db.getLaunch("fl")!, "daily");
    expect(two.fleet.dataBackupDue("fl")).toBe(true);
    // not while an outage is open: holding a node then can take the last one down
    const outage = two.db.insertIncident({ launchId: "fl", component: "headscale", status: "unreachable", detail: null, cause: "x", action: null });
    two.db.updateIncident(outage, { confirmed_at: new Date().toISOString() });
    expect(two.fleet.dataBackupDue("fl")).toBe(false);
    two.db.updateIncident(outage, { closed_at: new Date().toISOString() });
    expect(two.fleet.dataBackupDue("fl")).toBe(true);
    two.fleet.requestDataBackup(two.db.getLaunch("fl")!, { auto: true });
    expect((await driveOps(two)).status).toBe("completed");
    expect(two.fleet.dataBackupDue("fl")).toBe(false);
    expect(two.fleet.dataBackupDue("fl", Date.now() + 25 * 3_600_000)).toBe(true);
  }, 240_000);

  it("backs up again right after a node upgrade, not after a bridge one", async () => {
    const w = await backedUp();
    w.fleet.setDataBackupSchedule(w.db.getLaunch("fl")!, "daily");
    expect(w.fleet.dataBackupDue("fl")).toBe(false);
    const bridge = w.db.createFleetOp("fl", "upgrade", { components: ["bridge"] });
    w.db.setFleetOpStatus(bridge, "done");
    expect(w.fleet.dataBackupDue("fl")).toBe(false);
    const nodes = w.db.createFleetOp("fl", "upgrade", { components: ["sentry-0", "sentry-1", "val-0"] });
    w.db.setFleetOpStatus(nodes, "done");
    expect(w.fleet.dataBackupDue("fl")).toBe(true);
    // not while the nodes run different images: the upgrade is not over
    const was = row(w, "val-0").image!;
    w.db.updateComponentRuntime("fl", "val-0", { image: "sparkdreamnft/sparkdreamd-testnet-ssh:v0.0.1" });
    expect(w.fleet.dataBackupDue("fl")).toBe(false);
    w.db.updateComponentRuntime("fl", "val-0", { image: was });
    expect(w.fleet.dataBackupDue("fl")).toBe(true);
    w.fleet.requestDataBackup(w.db.getLaunch("fl")!, { auto: true });
    expect((await driveOps(w)).status).toBe("completed");
    expect(w.fleet.dataBackupDue("fl")).toBe(false);
  }, 300_000);

  it("copies the chosen sentry, except a scheduled backup never takes sentry-0", async () => {
    const w = await launched();
    const launch = w.db.getLaunch("fl")!;
    expect(w.fleet.backupSourceFor("fl")!.key).toBe("sentry-1");
    expect(() => w.fleet.setDataBackupSource(launch, "val-0")).toThrow(/not a sentry/);
    w.fleet.setDataBackupSource(launch, "sentry-0");
    expect(w.fleet.backupSourceFor("fl")!.key).toBe("sentry-0");
    expect(w.fleet.backupSourceFor("fl", { auto: true })!.key).toBe("sentry-1");
    w.fleet.setDataBackupSchedule(launch, "daily");
    expect(w.fleet.dataBackupDue("fl")).toBe(true);
    const { source } = w.fleet.requestDataBackup(launch);
    expect(source).toBe("sentry-0");
    expect((await driveOps(w)).status).toBe("completed");
    expect(dataBackups(w.db, "fl")[0]!.from).toBe("sentry-0");
    w.fleet.setDataBackupSource(launch, null);
    expect(w.fleet.backupSourceFor("fl")!.key).toBe("sentry-1");
  }, 240_000);

  it("keeps a rolling pair", async () => {
    // no waiting between them: a backup taken in the same second as a kept
    // one gets a name of its own instead of replacing it
    const w = await backedUp();
    const names = [dataBackups(w.db, "fl")[0]!.name];
    for (let i = 0; i < 2; i++) {
      w.fleet.requestDataBackup(w.db.getLaunch("fl")!);
      expect((await driveOps(w)).status).toBe("completed");
      names.unshift(dataBackups(w.db, "fl")[0]!.name);
    }
    expect(new Set(names).size).toBe(3);
    expect(dataBackups(w.db, "fl").map((r) => r.name)).toEqual(names.slice(0, 2));
  }, 300_000);
});

describe("the upload's part size", () => {
  // the two lines of the backup script that size the parts, run for a
  // directory of `mb` MB
  function partFor(mb: number): number {
    const lines = BACKUP_SCRIPT.split("\n").filter((l) => l.startsWith("PART="));
    expect(lines).toHaveLength(1);
    return Number(execFileSync("bash", ["-c", `MB=${mb}; ${lines[0]}; echo $PART`], { encoding: "utf8" }).trim());
  }

  it("stays at 32 MiB while the data fits, and grows so no directory needs more than S3's 10,000 parts", () => {
    expect(partFor(1500)).toBe(32);
    expect(partFor(200_000)).toBe(32);
    for (const mb of [400_000, 2_000_000, 20_000_000]) {
      const part = partFor(mb);
      expect(part).toBeGreaterThan(32);
      expect(Math.ceil(mb / part)).toBeLessThanOrEqual(8000);
    }
    expect(BACKUP_SCRIPT).toContain("--part-size $PART");
  });
});

describe("downloading a backup", () => {
  it("signs a link the way S3 documents it", () => {
    // the worked example in the S3 API reference ("Authenticating Requests: Using Query Parameters")
    const url = presignGet(
      {
        endpoint: "https://examplebucket.s3.amazonaws.com",
        bucket: "test.txt",
        region: "us-east-1",
        accessKeyId: "AKIAIOSFODNN7EXAMPLE",
        secret: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      },
      "",
      86400,
      new Date("2013-05-24T00:00:00Z"),
    );
    expect(url).toContain("X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404");
  });

  it("gives a link to a recorded backup's object, with the hash to check it against", async () => {
    const w = await backedUp();
    const [record] = dataBackups(w.db, "fl");
    const link = w.fleet.dataBackupDownload(w.db.getLaunch("fl")!, record!.name);
    const url = new URL(link.url);
    expect(url.origin + url.pathname).toBe(
      `https://endpoint.4everland.co/bk/sparkdream-launcher/sparkdream-1/chain-data/${record!.name}`,
    );
    expect(url.searchParams.get("X-Amz-Credential")).toMatch(/^AK\/\d{8}\/us-west-2\/s3\/aws4_request$/);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("86400");
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
    // the secret itself is nowhere in it
    expect(link.url).not.toContain(process.env.TEST_DATA_S3_SECRET!);
    expect(link.sha256).toBe(record!.sha256 ?? null);
    expect(() => w.fleet.dataBackupDownload(w.db.getLaunch("fl")!, "data-20260101T000000Z-h1.tar.zst.age")).toThrow(/no backup named/);
    expect(() => w.fleet.dataBackupDownload(w.db.getLaunch("fl")!, "../latest.json")).toThrow(/not a chain-data backup name/);
    w.db.close();
  }, 240_000);
});

describe("checking a backup after its upload", () => {
  it("deletes a backup that does not read back and takes it again", async () => {
    const w = await launched();
    w.services.ssh.corruptUploads = 1;
    const { opId } = w.fleet.requestDataBackup(w.db.getLaunch("fl")!);
    expect((await driveOps(w)).status).toBe("completed");
    expect(w.db.listFleetOps("fl").find((o) => o.id === opId)!.status).toBe("done");
    const records = dataBackups(w.db, "fl");
    expect(records).toHaveLength(1);
    expect(records[0]!.verified).toBe(true);
    // only the good copy is left in the bucket, and the node stayed held from the first copy through the retake's check
    expect([...w.services.ssh.s3Objects]).toEqual([`bk/sparkdream-launcher/sparkdream-1/chain-data/${records[0]!.name}`]);
    const id = sshId(w, "sentry-1");
    expect(w.services.ssh.containerRestarts.get(id)).toBe(1);
    expect(w.services.ssh.started.has(id)).toBe(true);
  }, 240_000);

  it("checks the same copy again when the check dies with its container, without deleting it", async () => {
    const w = await launched();
    w.services.ssh.verifiesDie = 1;
    const { opId } = w.fleet.requestDataBackup(w.db.getLaunch("fl")!);
    expect((await driveOps(w)).status).toBe("completed");
    expect(w.db.listFleetOps("fl").find((o) => o.id === opId)!.status).toBe("done");
    const [record] = dataBackups(w.db, "fl");
    expect(record!.verified).toBe(true);
    // one copy, never deleted, and the node held only once
    expect([...w.services.ssh.s3Objects]).toEqual([`bk/sparkdream-launcher/sparkdream-1/chain-data/${record!.name}`]);
    expect(w.services.ssh.containerRestarts.get(sshId(w, "sentry-1"))).toBe(1);
  }, 240_000);

  it("pauses after checks cut short three times, keeping the copy for the resume", async () => {
    const w = await launched();
    w.services.ssh.verifiesDie = 3;
    const { opId } = w.fleet.requestDataBackup(w.db.getLaunch("fl")!);
    const parked = await driveOps(w);
    expect(parked.status).toBe("awaiting-user");
    expect(parked.failedStep).toBe(`op${opId}:verify`);
    expect(parked.reason).toContain("cut short 3 times");
    expect(dataBackups(w.db, "fl")).toEqual([]);
    expect(w.services.ssh.s3Objects.size).toBe(1);
    const [object] = [...w.services.ssh.s3Objects];
    expect(w.services.ssh.started.has(sshId(w, "sentry-1"))).toBe(true);

    // resume checks that same copy, and records it
    expect((await driveOps(w)).status).toBe("completed");
    const [record] = dataBackups(w.db, "fl");
    expect(record!.verified).toBe(true);
    expect(object).toBe(`bk/sparkdream-launcher/sparkdream-1/chain-data/${record!.name}`);
  }, 300_000);

  it("pauses after a second failure with what the hashes say, and records nothing", async () => {
    const w = await launched();
    w.services.ssh.corruptUploads = 2;
    const { opId } = w.fleet.requestDataBackup(w.db.getLaunch("fl")!);
    const parked = await driveOps(w);
    expect(parked.status).toBe("awaiting-user");
    expect(parked.failedStep).toBe(`op${opId}:verify`);
    expect(parked.reason).toContain("different bytes than the node uploaded");
    expect(dataBackups(w.db, "fl")).toEqual([]);
    expect(w.services.ssh.s3Objects.size).toBe(0);
    expect(w.services.ssh.started.has(sshId(w, "sentry-1"))).toBe(true);

    // resume takes it again, and this copy is good
    expect((await driveOps(w)).status).toBe("completed");
    expect(dataBackups(w.db, "fl")[0]!.verified).toBe(true);
  }, 300_000);

  it("blames the node when the bucket returns exactly what it uploaded", async () => {
    const w = await launched();
    w.services.ssh.corruptUploads = 2;
    w.services.ssh.corruptInTransit = false;
    w.fleet.requestDataBackup(w.db.getLaunch("fl")!);
    const parked = await driveOps(w);
    expect(parked.reason).toContain("sentry-1 produced a broken stream");
  }, 300_000);
});

describe("backups taken before verification", () => {
  it("are not restored, and can be deleted from the bucket and the list", async () => {
    const w = await backedUp();
    // a record as the launcher kept them before 2026-10-05: no verified flag
    const [good] = dataBackups(w.db, "fl");
    const legacy = { ...good!, name: "data-20261004T231932Z-h216415.tar.zst.age" };
    delete (legacy as { verified?: boolean }).verified;
    const bucket = `bk/sparkdream-launcher/sparkdream-1/chain-data`;
    w.services.ssh.s3Objects.add(`${bucket}/${legacy.name}`);
    w.services.ssh.s3Objects.delete(`${bucket}/${good!.name}`);
    w.db.setSetting("data-backups:fl", JSON.stringify([legacy]));

    const view = (await w.fleet.fleetForOwner("akash1owner")).fleets.find((f) => f.launchId === "fl")!;
    expect(view.dataBackups!.backups[0]).toMatchObject({ verified: false, blocker: expect.stringMatching(/never read back/) });
    const v = row(w, "val-0");
    await w.fleet.requestRelaunch(w.db.getLaunch("fl")!, v);
    w.services.api.leaseStates.set(v.dseq, "closed");
    w.services.ssh.failHosts.add(`${v.ssh_host}:${v.ssh_port}`);
    expect((await driveOps(w)).status).toBe("completed");
    expect(w.services.ssh.restoredFrom.size).toBe(0);

    await w.fleet.deleteDataBackup(w.db.getLaunch("fl")!, legacy.name);
    expect(dataBackups(w.db, "fl")).toEqual([]);
    expect(w.services.ssh.s3Objects.size).toBe(0);
    await expect(w.fleet.deleteDataBackup(w.db.getLaunch("fl")!, legacy.name)).rejects.toThrow(/no backup named/);
  }, 300_000);

  it("a bridge-only upgrade does not make a backup stale", async () => {
    const w = await backedUp();
    const opId = w.db.createFleetOp("fl", "upgrade", { components: ["bridge"] });
    w.db.setFleetOpStatus(opId, "done");
    const view = (await w.fleet.fleetForOwner("akash1owner")).fleets.find((f) => f.launchId === "fl")!;
    expect(view.dataBackups!.backups[0]!.blocker).toBeNull();
  }, 240_000);
});

describe("suggesting a backup before a long replay", () => {
  it("warns a node move with nothing to restore, with an estimate, and stops once a backup exists", async () => {
    const w = await launched();
    const s1 = row(w, "sentry-1");
    const warned = await w.fleet.scratchSyncWarnings(w.db.getLaunch("fl")!, "sentry-1");
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatch(/No chain-data backup to start from \(this fleet has no chain-data backup\)/);
    expect(warned[0]).toMatch(/blocks\/s/);
    expect(warned[0]).toMatch(/chain backups… → Back up now/);
    // service components never replay a chain
    expect(await w.fleet.scratchSyncWarnings(w.db.getLaunch("fl")!, "explorer")).toEqual([]);
    const view = (await w.fleet.fleetForOwner("akash1owner")).fleets.find((f) => f.launchId === "fl")!;
    expect(view.dataBackups!.scratchSync!.blocks).toBeGreaterThan(0);

    // the measured rate replaces the default in the estimate
    w.db.setSetting("sync-rate:fl", "2.5");
    (w.fleet as any).headCache.clear();
    expect((await w.fleet.scratchSyncWarnings(w.db.getLaunch("fl")!, "sentry-1"))[0]).toMatch(/~2\.5 blocks\/s/);

    w.fleet.requestDataBackup(w.db.getLaunch("fl")!);
    expect((await driveOps(w)).status).toBe("completed");
    expect(await w.fleet.scratchSyncWarnings(w.db.getLaunch("fl")!, "sentry-1")).toEqual([]);
    const resize = (await w.fleet.nodeResizeWarnings(w.db.getLaunch("fl")!, s1, "large")).join(" ");
    expect(resize).toMatch(/starts from the chain-data backup taken at height/);
    const after = (await w.fleet.fleetForOwner("akash1owner")).fleets.find((f) => f.launchId === "fl")!;
    expect(after.dataBackups!.scratchSync).toBeUndefined();
    expect(after.dataBackups!.latestAgeDays).toBe(0);
  }, 240_000);

  it("alerts a fleet without a backup at most once a day", async () => {
    const w = await launched();
    const sent: string[] = [];
    w.fleet.alertFetch = (async (_url: string, init: RequestInit) => {
      sent.push(String((init.headers as Record<string, string>).Title));
      return new Response("ok");
    }) as typeof fetch;
    setAlertSettings(w.db, { ntfy: { server: "https://ntfy.sh", topic: "t" } });
    await w.fleet.backupStaleCheck("fl");
    await w.fleet.backupStaleCheck("fl");
    expect(sent.filter((t) => /no chain-data backup/.test(t))).toHaveLength(1);
  }, 180_000);
});

describe("with secrets encrypted at rest (LAUNCHER_SECRET)", () => {
  it("the node still receives plain env files, scripts and age key", async () => {
    process.env.LAUNCHER_SECRET = "at-rest";
    try {
      const w = await backedUp();
      const [record] = dataBackups(w.db, "fl");
      expect([...w.services.ssh.s3Objects]).toEqual([`bk/sparkdream-launcher/sparkdream-1/chain-data/${record!.name}`]);
      const name = record!.name;
      w.fleet.requestDataRestore(w.db.getLaunch("fl")!, row(w, "sentry-0"), name);
      expect((await driveOps(w)).status).toBe("completed");
      const id = sshId(w, "sentry-0");
      expect(w.services.ssh.restoredFrom.get(id)).toBe(name);
      const sent = [...w.services.ssh.files].filter(([k]) => /\|\/tmp\/sd-(backup|restore)\./.test(k));
      expect(sent.length).toBeGreaterThanOrEqual(5);
      for (const [file, text] of sent) {
        expect(text.startsWith("SDLSEC1"), file).toBe(false);
      }
      expect(w.services.ssh.files.get(`${id}|/tmp/sd-restore.age`)).toMatch(/^AGE-SECRET-KEY-/);
    } finally {
      delete process.env.LAUNCHER_SECRET;
    }
  }, 240_000);
});

describe("restoring chain data", () => {
  it("a relaunched validator starts from the latest backup", async () => {
    const w = await backedUp();
    const before = row(w, "val-0");
    await w.fleet.requestRelaunch(w.db.getLaunch("fl")!, before);
    w.services.api.leaseStates.set(before.dseq, "closed");
    w.services.ssh.failHosts.add(`${before.ssh_host}:${before.ssh_port}`);
    expect((await driveOps(w)).status).toBe("completed");
    expect(w.services.ssh.restoredFrom.get(sshId(w, "val-0"))).toBe(dataBackups(w.db, "fl")[0]!.name);
  }, 240_000);

  it("the relaunch says what its configure step is on, and how far the restore is", async () => {
    // 2026-12-09 devnet: val-0's configure ran 20 minutes restoring 6 GB and
    // showed nothing but "relaunch in progress"
    const w = await backedUp();
    const before = row(w, "val-0");
    await w.fleet.requestRelaunch(w.db.getLaunch("fl")!, before);
    w.services.api.leaseStates.set(before.dseq, "closed");
    w.services.ssh.failHosts.add(`${before.ssh_host}:${before.ssh_port}`);
    const labels: string[] = [];
    const set = w.db.setFleetOpProgress.bind(w.db);
    w.db.setFleetOpProgress = (id, progress) => {
      if (progress) labels.push(progress.label);
      set(id, progress);
    };
    expect((await driveOps(w)).status).toBe("completed");
    expect(labels.some((l) => l.includes("waiting for val-0's new container"))).toBe(true);
    expect(labels.some((l) => l.includes("uploading val-0's keys and config"))).toBe(true);
    const height = dataBackups(w.db, "fl")[0]!.height;
    expect(labels.some((l) => l.includes(`restoring val-0's chain data from the backup at height ${height}`))).toBe(true);
    // and nothing is left on the op once it is over
    const op = w.db.listFleetOps("fl").find((o) => o.kind === "relaunch")!;
    expect(op.progress_json ?? null).toBeNull();
  }, 240_000);

  it("measures a restore against the size its backup recorded, when it recorded one", () => {
    const record = { name: "data-20261209T200000Z-h585900.tar.zst.age", height: 585900, takenAt: "2026-12-09T20:00:00Z", from: "sentry-0" };
    const sized = restoreProgress("val-0", { ...record, dataMb: 6000 }, 600, 3000);
    expect(sized.label).toBe("restoring val-0's chain data from the backup at height 585900 (3,000 of 6,000 MB)");
    expect(sized.percent).toBe(50);
    expect(sized.etaSeconds).toBe(600);
    expect(sized.elapsedSeconds).toBe(600);
    // du can end a little past the recorded size: never over 100%
    expect(restoreProgress("val-0", { ...record, dataMb: 6000 }, 1200, 6010).percent).toBe(100);
    // an older backup has no size: the megabytes alone, no bar and no guess
    const unsized = restoreProgress("val-0", record, 600, 3000);
    expect(unsized.label).toBe("restoring val-0's chain data from the backup at height 585900 (3,000 MB)");
    expect(unsized.percent).toBeUndefined();
    expect(unsized.etaSeconds).toBeUndefined();
  });

  it("a restore that dies is stopped before the relaunched node starts, which then syncs from peers", async () => {
    const w = await backedUp();
    const before = row(w, "val-0");
    await w.fleet.requestRelaunch(w.db.getLaunch("fl")!, before);
    w.services.api.leaseStates.set(before.dseq, "closed");
    w.services.ssh.failHosts.add(`${before.ssh_host}:${before.ssh_port}`);
    // every node the relaunch could land on loses its restore script
    const scriptsDie = w.services.ssh.scriptsDie;
    w.services.ssh.scriptsDie = { has: () => true } as unknown as Set<string>;
    expect((await driveOps(w)).status).toBe("completed");
    w.services.ssh.scriptsDie = scriptsDie;
    const id = sshId(w, "val-0");
    expect(w.services.ssh.restoredFrom.has(id)).toBe(false);
    expect(w.services.ssh.stoppedScripts).toContain(`${id}|sd-restore`);
  }, 240_000);

  it("not when automatic restore is off, nor after an upgrade", async () => {
    const off = await backedUp();
    off.fleet.setAutoRestore(off.db.getLaunch("fl")!, false);
    const v = row(off, "val-0");
    await off.fleet.requestRelaunch(off.db.getLaunch("fl")!, v);
    off.services.api.leaseStates.set(v.dseq, "closed");
    off.services.ssh.failHosts.add(`${v.ssh_host}:${v.ssh_port}`);
    expect((await driveOps(off)).status).toBe("completed");
    expect(off.services.ssh.restoredFrom.size).toBe(0);

    const upgraded = await backedUp();
    const opId = upgraded.db.createFleetOp("fl", "upgrade", {});
    upgraded.db.setFleetOpStatus(opId, "done");
    const view = (await upgraded.fleet.fleetForOwner("akash1owner")).fleets.find((f) => f.launchId === "fl")!;
    expect(view.dataBackups!.backups[0]!.blocker).toMatch(/predates the fleet's upgrade/);
    const s1 = row(upgraded, "sentry-1");
    expect(() => upgraded.fleet.requestDataRestore(upgraded.db.getLaunch("fl")!, s1, view.dataBackups!.backups[0]!.name)).toThrow(
      /predates/,
    );
  }, 300_000);

  it("replaces a running node's data in place and starts it again", async () => {
    const w = await backedUp();
    const name = dataBackups(w.db, "fl")[0]!.name;
    const opId = w.fleet.requestDataRestore(w.db.getLaunch("fl")!, row(w, "sentry-0"), name);
    expect((await driveOps(w)).status).toBe("completed");
    expect(w.db.listFleetOps("fl").find((o) => o.id === opId)!.status).toBe("done");
    const id = sshId(w, "sentry-0");
    expect(w.services.ssh.restoredFrom.get(id)).toBe(name);
    expect(w.services.ssh.started.has(id)).toBe(true);
    expect(w.services.ssh.holds.has(id)).toBe(false);
  }, 240_000);
});

describe("the copy a halt upgrade keeps of the chain's state before it", () => {
  const image = "sparkdreamnft/sparkdreamd-testnet-ssh:v1.2.0";
  const nodes = (w: World) => w.db.listFleetComponents("fl").filter((c) => /^(val|sentry)-/.test(c.key));
  /** Every node on the old binary stops with the plan's line, as x/upgrade prints it. */
  function planHalts(w: World, plan: string, height: number) {
    const realLogs = w.services.provider.leaseLogs.bind(w.services.provider);
    w.services.provider.leaseLogs = async (...args: Parameters<typeof realLogs>) =>
      `${await realLogs(...args)}ERR UPGRADE "${plan}" NEEDED at height: ${height}: \n`;
  }

  it("holds one spare sentry back on the old image, copies it, then upgrades it", async () => {
    const w = await launched();
    const plan = "phoenix-index";
    planHalts(w, plan, 10);
    const opId = w.fleet.requestHaltUpgrade(w.db.getLaunch("fl")!, image, 10, plan);

    const result = await driveOps(w);
    expect(result.failedStep, w.db.getStep("fl", result.failedStep ?? "")?.error ?? "").toBeUndefined();
    expect(w.db.listFleetOps("fl").find((o) => o.id === opId)!.status).toBe("done");

    // the spare sentry, never the serving one
    expect(w.db.stepOutput("fl", `op${opId}:pre-copy-pick`)).toEqual({ source: "sentry-1", height: 9 });
    const id = sshId(w, "sentry-1");
    expect(w.services.ssh.containerRestarts.get(sshId(w, "sentry-0"))).toBeUndefined();

    // the copy: the state below the upgrade height, kept, checked, under its own prefix
    const [record] = dataBackups(w.db, "fl");
    expect(record).toMatchObject({ from: "sentry-1", height: 9, verified: true });
    expect(record!.name).toMatch(/^kept-[0-9TZ]+-h9\.tar\.zst\.age$/);
    expect(record!.kept).toBe(`before the upgrade to ${image} at height 10 ("${plan}")`);
    expect([...w.services.ssh.s3Objects]).toEqual([`bk/sparkdream-launcher/sparkdream-1/chain-data/${record!.name}`]);
    // told not to become latest.json nor to prune
    expect(w.services.ssh.files.get(`${id}|/tmp/sd-verify.env`)).toContain("KEPT=");

    // it was swapped apart from the others, after its copy, and runs again
    const updates = w.db.stepOutput<{ updated: string[] }>("fl", `op${opId}:update-all`)!.updated;
    expect(updates).not.toContain("sentry-1");
    expect(w.db.stepOutput("fl", `op${opId}:pre-copy-release`)).toEqual({ released: true, upgraded: true, copy: record!.name });
    for (const c of nodes(w)) expect(c.image).toBe(image);
    expect(w.services.ssh.holds.has(id)).toBe(false);
    expect(w.services.ssh.started.has(id)).toBe(true);
    expect(w.db.stepOutput("fl", `op${opId}:finish`)).toMatchObject({ preUpgradeCopy: record!.name });
    // a plan upgrade never sets halt-height, on the held sentry either
    expect(w.services.ssh.execLog.filter((e) => e.command.includes("halt-height ="))).toEqual([]);
    w.db.close();
  }, 240_000);

  it("moves a validator its provider would not update, from an upgraded sentry's data, and finishes the upgrade", async () => {
    // 2026-12-09 devnet: the plan halted the chain, a sentry took the new
    // image, val-0's provider refused its manifest, and the chain stayed
    // down through four hand-run operations
    const w = await launched();
    const plan = "phoenix-index";
    planHalts(w, plan, 10);
    const before = row(w, "val-0");
    w.services.provider.manifestUnchangedDseqs.add(before.dseq);
    const opId = w.fleet.requestHaltUpgrade(w.db.getLaunch("fl")!, image, 10, plan);

    const stopped = await driveOps(w);
    expect(stopped.failedStep).toBe(`op${opId}:update-all`);
    const error = w.db.getStep("fl", stopped.failedStep!)!.error!;
    expect(error).toContain("Not updated: val-0");
    // nothing to recover from before the swap stopped, and now one validator
    const recovery = w.fleet.upgradeRecoveryPlan(w.db.getLaunch("fl")!)!;
    expect(recovery.validators.map((v) => v.key)).toEqual(["val-0"]);
    expect(recovery.source!.key).toBe("sentry-0");

    const started = await w.fleet.requestUpgradeRecovery(w.db.getLaunch("fl")!);
    expect(started).toMatchObject({ validators: ["val-0"], source: "sentry-0" });
    w.services.api.leaseStates.set(before.dseq, "closed");
    w.services.ssh.failHosts.add(`${before.ssh_host}:${before.ssh_port}`);

    const result = await driveOps(w);
    expect(result.failedStep, w.db.getStep("fl", result.failedStep ?? "")?.error ?? "").toBeUndefined();
    for (const o of w.db.listFleetOps("fl")) expect(`${o.kind}:${o.status}`).toBe(`${o.kind}:done`);

    // the validator moved, onto the new image, from the copy taken off the upgraded sentry
    const after = row(w, "val-0");
    expect(after.dseq).not.toBe(before.dseq);
    expect(after.image).toBe(image);
    const copy = dataBackups(w.db, "fl").find((b) => !b.kept)!;
    expect(copy).toMatchObject({ from: "sentry-0", verified: true });
    expect(w.services.ssh.restoredFrom.get(sshId(w, "val-0"))).toBe(copy.name);
    // and the upgrade went on to its end: every node on the image, the held sentry released
    for (const c of nodes(w)) expect(c.image).toBe(image);
    expect(w.services.ssh.holds.size).toBe(0);
    w.db.close();
  }, 300_000);

  it("offers no recovery when no halt upgrade is stopped on a validator", async () => {
    const w = await launched();
    expect(w.fleet.upgradeRecoveryPlan(w.db.getLaunch("fl")!)).toBeNull();
    await expect(w.fleet.requestUpgradeRecovery(w.db.getLaunch("fl")!)).rejects.toThrow(/no halt upgrade/);
    w.db.close();
  }, 120_000);

  it("with a halt-height upgrade the held sentry keeps its halt until its copy is safe", async () => {
    const w = await launched();
    const opId = w.fleet.requestHaltUpgrade(w.db.getLaunch("fl")!, image, 10);
    const result = await driveOps(w);
    expect(result.failedStep, w.db.getStep("fl", result.failedStep ?? "")?.error ?? "").toBeUndefined();

    const id = sshId(w, "sentry-1");
    const sed = w.services.ssh.execLog.filter((e) => e.command.includes("halt-height = 0"));
    // halt-clear left it alone; pre-copy-release cleared it last, after the upload started
    expect(sed[sed.length - 1]!.target).toBe(id);
    const log = w.services.ssh.execLog;
    const uploadAt = log.findIndex((e) => e.target === id && e.command.includes("bash /tmp/sd-backup.sh"));
    expect(uploadAt).toBeGreaterThan(-1);
    const clearedAt = sed.filter((e) => e.target === id).map((e) => log.indexOf(e));
    expect(clearedAt.length).toBeGreaterThan(0);
    expect(Math.min(...clearedAt)).toBeGreaterThan(uploadAt);

    expect(dataBackups(w.db, "fl")[0]).toMatchObject({ from: "sentry-1", height: 9, verified: true });
    expect(dataBackups(w.db, "fl")[0]!.kept).toBe(`before the upgrade to ${image} at height 10`);
    expect(w.services.ssh.haltedNodes()).toEqual([]);
    expect(w.services.rpc.chainHalted).toBe(false);
    for (const c of nodes(w)) expect(c.image).toBe(image);
    expect(w.services.ssh.started.has(id)).toBe(true);
    expect(w.db.listFleetOps("fl").find((o) => o.id === opId)!.status).toBe("done");
    w.db.close();
  }, 240_000);

  const refusal = (dseq: string) =>
    new Error(`provider PUT /deployment/${dseq}/manifest: HTTP 422 manifest version validation failed`);

  it("waits out a provider slow to see the update, and sends the validators first", async () => {
    const w = await launched();
    const seen = new Set<string>();
    const order: string[] = [];
    const realPush = w.services.provider.sendManifest.bind(w.services.provider);
    w.services.provider.sendManifest = async (...args: Parameters<typeof realPush>) => {
      // every node's first PUT comes before its provider has seen the tx
      if (args[3]?.includes(image) && !seen.has(args[2])) {
        seen.add(args[2]);
        throw refusal(args[2]);
      }
      await realPush(...args);
      if (args[3]?.includes(image)) order.push(nodes(w).find((c) => c.dseq === args[2])!.key);
    };
    const opId = w.fleet.requestHaltUpgrade(w.db.getLaunch("fl")!, image, 10);
    const result = await driveOps(w);
    expect(result.failedStep, w.db.getStep("fl", result.failedStep ?? "")?.error ?? "").toBeUndefined();
    expect(w.db.listFleetOps("fl").find((o) => o.id === opId)!.status).toBe("done");
    for (const c of nodes(w)) expect(c.image).toBe(image);
    // the swap's sentry (sentry-0) after every validator; the held one last, in its own step
    const firstSentry = order.findIndex((k) => k.startsWith("sentry-"));
    expect(firstSentry).toBeGreaterThan(0);
    expect(order.slice(0, firstSentry).every((k) => k.startsWith("val-"))).toBe(true);
    w.db.close();
  }, 240_000);

  it("a sentry whose provider refuses its manifest does not keep the validators back", async () => {
    const w = await launched();
    const stuck = row(w, "sentry-0").dseq;
    let refusing = true;
    const sent: string[] = [];
    const realPush = w.services.provider.sendManifest.bind(w.services.provider);
    w.services.provider.sendManifest = async (...args: Parameters<typeof realPush>) => {
      if (refusing && args[2] === stuck) throw refusal(stuck);
      await realPush(...args);
      if (args[3]?.includes(image)) sent.push(nodes(w).find((c) => c.dseq === args[2])!.key);
    };
    const opId = w.fleet.requestHaltUpgrade(w.db.getLaunch("fl")!, image, 10);
    const result = await driveOps(w);
    expect(result.failedStep).toBe(`op${opId}:update-all`);
    const error = w.db.getStep("fl", `op${opId}:update-all`)!.error!;
    expect(error).toContain("Not updated: sentry-0");
    expect(error).toContain("took the new manifest");
    const vals = nodes(w).filter((c) => c.key.startsWith("val-"));
    expect(vals.length).toBeGreaterThan(0);
    for (const v of vals) expect(v.image).toBe(image);
    expect(row(w, "sentry-0").image).not.toBe(image);
    expect(sent).toEqual(vals.map((v) => v.key));

    // the provider recovers: a retry sends the sentry alone, with no new signature
    refusing = false;
    const signedBefore = w.signer.signed.length;
    const again = await driveOps(w);
    expect(again.failedStep, w.db.getStep("fl", again.failedStep ?? "")?.error ?? "").toBeUndefined();
    expect(sent.filter((k) => k.startsWith("val-"))).toEqual(vals.map((v) => v.key));
    expect(sent).toContain("sentry-0");
    for (const c of nodes(w)) expect(c.image).toBe(image);
    // only the held sentry's own update was signed after the retry
    expect(w.signer.signed.slice(signedBefore).flat().filter((m) => m.typeUrl.endsWith("MsgUpdateDeployment"))).toHaveLength(1);
    expect(w.db.listFleetOps("fl").find((o) => o.id === opId)!.status).toBe("done");
    w.db.close();
  }, 240_000);

  it("asks for no second signature when the update reached the chain and its hash never came back", async () => {
    const w = await launched();
    // the chain keeps each deployment's version, as Akash does
    const land = (msgs: { typeUrl: string; value: any }[]) => {
      for (const m of msgs) {
        if (m.typeUrl.endsWith("MsgUpdateDeployment")) w.services.api.deploymentHashes.set(String(m.value.id.dseq), m.value.hash);
      }
    };
    let lost = false;
    const realSign = w.signer.sign.bind(w.signer);
    w.signer.sign = async (msgs) => {
      land(msgs as { typeUrl: string; value: any }[]);
      if (!lost && msgs.filter((m) => m.typeUrl.endsWith("MsgUpdateDeployment")).length > 1) {
        // broadcast and confirmed, but the launcher never hears of it
        lost = true;
        throw new Error("the conductor restarted before the wallet reported the tx");
      }
      return realSign(msgs);
    };
    const opId = w.fleet.requestHaltUpgrade(w.db.getLaunch("fl")!, image, 10);
    await expect(driveOps(w)).rejects.toThrow(/restarted before the wallet/);
    expect(w.db.getPendingTx("fl", `op${opId}:update-all`)!.status).toBe("pending");

    const signedBefore = w.signer.signed.length;
    const result = await driveOps(w);
    expect(result.failedStep, w.db.getStep("fl", result.failedStep ?? "")?.error ?? "").toBeUndefined();
    expect(w.db.getPendingTx("fl", `op${opId}:update-all`)).toBeUndefined();
    // the only update signed afterwards is the held sentry's
    const updates = w.signer.signed.slice(signedBefore).flat().filter((m) => m.typeUrl.endsWith("MsgUpdateDeployment"));
    expect(updates).toHaveLength(1);
    for (const c of nodes(w)) expect(c.image).toBe(image);
    expect(w.db.listFleetOps("fl").find((o) => o.id === opId)!.status).toBe("done");
    w.db.close();
  }, 240_000);

  it("is not taken without a sentry to spare, and the upgrade says so and goes on", async () => {
    const w = await launched(spec(1));
    const opId = w.fleet.requestHaltUpgrade(w.db.getLaunch("fl")!, image, 10);
    expect((await driveOps(w)).status).toBe("completed");
    const pick = w.db.stepOutput<{ skipped?: string }>("fl", `op${opId}:pre-copy-pick`)!;
    expect(pick.skipped).toContain("a sentry other than the serving one");
    expect(w.db.stepOutput("fl", `op${opId}:finish`)).toMatchObject({ noPreUpgradeCopy: pick.skipped });
    expect(dataBackups(w.db, "fl")).toEqual([]);
    expect(w.services.ssh.holds.size).toBe(0);
    for (const c of nodes(w)) expect(c.image).toBe(image);
    w.db.close();
  }, 240_000);

  it("stays out of the rolling pair, is never what a node starts from, and goes when deleted", async () => {
    const w = await launched();
    planHalts(w, "phoenix-index", 10);
    w.fleet.requestHaltUpgrade(w.db.getLaunch("fl")!, image, 10, "phoenix-index");
    expect((await driveOps(w)).status).toBe("completed");
    const kept = dataBackups(w.db, "fl")[0]!.name;
    expect(lastDataBackup(w.db, "fl")).toBeNull();

    // three backups later the pair has turned over twice and the kept copy is still there
    for (let i = 0; i < 3; i++) {
      w.fleet.requestDataBackup(w.db.getLaunch("fl")!);
      expect((await driveOps(w)).status).toBe("completed");
    }
    const records = dataBackups(w.db, "fl");
    expect(records.filter((r) => !r.kept)).toHaveLength(2);
    expect(records.filter((r) => r.kept).map((r) => r.name)).toEqual([kept]);
    expect(lastDataBackup(w.db, "fl")!.name).toBe(records[0]!.name);
    // the node-side prune lists the rolling prefix only, and a kept copy's check skips it
    expect(VERIFY_SCRIPT).toContain('if [ -z "$KEPT" ]; then');
    expect(VERIFY_SCRIPT).toMatch(/ls "s3:\/\/\$S3_BUCKET\/\$S3_PREFIX\/data-\*"/);

    // the dashboard shows it as kept and not restorable
    const view = (await w.fleet.fleetForOwner("akash1owner")).fleets.find((f) => f.launchId === "fl")!.dataBackups!.backups;
    const shown = view.find((b) => b.name === kept)!;
    expect(shown.kept).toContain("before the upgrade to");
    expect(shown.blocker).toContain("not to start a node from");
    expect(() => w.fleet.requestDataRestore(w.db.getLaunch("fl")!, row(w, "sentry-1"), kept)).toThrow(/not to start a node from/);

    await w.fleet.deleteDataBackup(w.db.getLaunch("fl")!, kept);
    expect(dataBackups(w.db, "fl").some((r) => r.name === kept)).toBe(false);
    expect([...w.services.ssh.s3Objects].some((o) => o.endsWith(kept))).toBe(false);
    w.db.close();
  }, 480_000);

  it("after a rollback keeps nothing and lets the held sentry go on the old image", async () => {
    const w = await launched();
    const was = new Map(nodes(w).map((c) => [c.key, c.image]));
    // the new binary dies at the handshake on every boot
    const onNew = new Set<string>();
    const realStatus = w.services.rpc.status.bind(w.services.rpc);
    w.services.rpc.status = async (url: string) => {
      if (onNew.size > 0) throw new Error("fetch failed");
      return realStatus(url);
    };
    const realLogs = w.services.provider.leaseLogs.bind(w.services.provider);
    w.services.provider.leaseLogs = async (...args: Parameters<typeof realLogs>) =>
      onNew.has(args[2])
        ? "Error: error during handshake: error on replay: collections: encoding error: value " +
          "decode: proto: wrong wireType = 0 for field MaxTipsSentPerEpoch\n"
        : realLogs(...args);
    const realPush = w.services.provider.sendManifest.bind(w.services.provider);
    w.services.provider.sendManifest = async (...args: Parameters<typeof realPush>) => {
      await realPush(...args);
      if (args[3]?.includes(image)) onNew.add(args[2]);
      else onNew.delete(args[2]);
    };
    const opId = w.fleet.requestHaltUpgrade(w.db.getLaunch("fl")!, image, 10);
    const result = await driveOps(w);
    expect(result.failedStep).toBe(`op${opId}:finish`);
    expect(w.db.getStep("fl", `op${opId}:finish`)!.error).toContain("rolled back");

    expect(w.db.stepOutput("fl", `op${opId}:pre-copy-upload`)).toEqual({ skipped: true });
    expect(w.db.stepOutput("fl", `op${opId}:pre-copy-release`)).toEqual({ released: true, upgraded: false });
    expect(dataBackups(w.db, "fl")).toEqual([]);
    const id = sshId(w, "sentry-1");
    expect(w.services.ssh.holds.has(id)).toBe(false);
    expect(w.services.ssh.started.has(id)).toBe(true);
    expect(w.services.ssh.haltedNodes()).toEqual([]);
    for (const c of nodes(w)) expect(c.image).toBe(was.get(c.key));
    w.db.close();
  }, 240_000);
});
