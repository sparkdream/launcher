/**
 * Is a fleet ready for a chain upgrade? Each chain node's provider must still
 * take manifests for the node's deployment and let the launcher into the
 * container, and there should be a backup a node can be moved from.
 *
 * The check runs as a fleet op ("upgrade-readiness"), one step per node, so
 * its progress shows like any other operation and its result is kept on the
 * fleet instead of living in one browser alert. Nothing is changed by it: a
 * step that finds a problem records it and completes, and the report says
 * what was found. The halt-upgrade request reads the same checks
 * (FleetService.haltUpgradeGate).
 */
import fs from "node:fs";
import path from "node:path";
import type { LaunchSpec } from "@sparkdream/launch-spec";
import { loadSdl, sdlArtifacts } from "./akash/sdl-groups.js";
import { autoRestoreEnabled, lastDataBackup, latestRestorable, type DataBackupRecord } from "./data-backup.js";
import type { ConductorDb, FleetComponentRow } from "./db.js";
import type { StepCtx, StepDef } from "./engine.js";
import {
  probeManifest,
  upgradeBlockers,
  upgradeWarnings,
  type ManifestProbeDeps,
  type ManifestProbeResult,
} from "./manifest-probe.js";
import type { Services } from "./services.js";
import { loadCert } from "./steps/phase-bcd.js";

/** Placing a deployment, booting it and joining the mesh, before the restore starts. */
const RELAUNCH_OVERHEAD_MIN = 10;
/** The restore pace seen live (6 GB in 20 minutes, devnet 2026-12-09). */
const RESTORE_MB_PER_SEC = 5;
/** How long a stored result stands in for a fresh check when a halt upgrade is requested. */
export const READINESS_FRESH_MS = 10 * 60_000;

/** What a readiness check found. */
export interface UpgradeReadiness {
  checkedAt: string;
  nodes: Array<{
    key: string;
    provider: string;
    image: string | null;
    /** accepted: the provider tracks the deployment; refused: it would refuse an upgrade too */
    manifest: ManifestProbeResult["status"];
    manifestDetail?: string;
    /** whether the launcher can run a command in the container through the provider */
    shell: "ok" | "no answer";
  }>;
  /** the backup a moved node would start from, or null */
  backup: { name: string; height: number; ageHours: number; dataMb?: number } | null;
  /** rough time to move one node onto another provider from that backup */
  relaunchMinutes?: number;
  /** reasons not to start an upgrade as the fleet stands */
  blockers: string[];
  warnings: string[];
}

/** One node's part of a check. */
export interface NodeFinding {
  node: UpgradeReadiness["nodes"][number];
  probe: ManifestProbeResult;
  /** set when the provider did not let the launcher into the container */
  shellError?: string;
}

/** The backup part of a check. */
export interface BackupFinding {
  backup: UpgradeReadiness["backup"];
  relaunchMinutes?: number;
  warning?: string;
}

export interface UpgradeReadinessParams {
  /** the chain nodes to check, as the fleet stood when the check was asked for */
  nodes: string[];
}

type Creds = Parameters<Services["provider"]["sendManifest"]>[0];

/** Whether a component is a chain node. */
export const isChainNode = (key: string): boolean => /^(val|sentry)-\d+$/.test(key);

/** How the manifest probe reaches the chain, the provider and the launcher's SDL files. */
export function manifestProbeDeps(services: Services, creds: Creds, sdlDir: string): ManifestProbeDeps {
  return {
    deploymentInfo: (owner, dseq) => services.api.deploymentInfo(owner, dseq),
    sendManifest: (hostUri, dseq, manifestJson) => services.provider.sendManifest(creds, hostUri, dseq, manifestJson),
    artifacts: (key) => {
      const sdlPath = path.join(sdlDir, `${key}.yaml`);
      if (!fs.existsSync(sdlPath)) return undefined;
      const a = sdlArtifacts(loadSdl(sdlPath));
      return { manifestJson: a.manifestJson, hash: Buffer.from(a.hash).toString("base64") };
    },
    sleep: (ms) => services.sleep(ms),
  };
}

/** Ask one node's provider the two things an upgrade needs of it. */
export async function checkNode(
  services: Services,
  creds: Creds,
  sdlDir: string,
  owner: string,
  row: FleetComponentRow,
): Promise<NodeFinding> {
  const probe = await probeManifest(manifestProbeDeps(services, creds, sdlDir), owner, row);
  // the swap is followed by commands in the container (hold, halt-clear, checks)
  const shellError = await services.provider
    .shellExec(creds, row.host_uri, row.dseq, 1, 1, "sparkdreamd", ["sh", "-c", "true"])
    .then(() => undefined)
    .catch((e) => String(e instanceof Error ? e.message : e).slice(0, 160));
  return {
    probe,
    ...(shellError ? { shellError } : {}),
    node: {
      key: row.key,
      provider: row.host_uri,
      image: row.image,
      manifest: probe.status,
      ...(probe.detail ? { manifestDetail: probe.detail } : {}),
      shell: shellError ? "no answer" : "ok",
    },
  };
}

/** The newest backup a moved node would restore, or why there is none. */
export function usableBackup(
  db: ConductorDb,
  launchId: string,
  nodeDir: (key: string) => string,
): { record?: DataBackupRecord; reason: string } {
  if (!lastDataBackup(db, launchId)) return { reason: "this fleet has no chain-data backup" };
  if (!autoRestoreEnabled(db, launchId)) return { reason: "automatic restore from backups is off" };
  const { record, blocker } = latestRestorable(db, launchId, nodeDir);
  if (!record) return { reason: blocker ?? "no backup can be restored" };
  return { record, reason: "" };
}

/** The backup a node could be moved from, and how long such a move takes. */
export function backupFinding(db: ConductorDb, launchId: string, nodeDir: (key: string) => string): BackupFinding {
  const usable = usableBackup(db, launchId, nodeDir);
  if (!usable.record) {
    return {
      backup: null,
      warning:
        `No chain-data backup a moved node could start from (${usable.reason}): take one before the upgrade, ` +
        "or a node that has to be moved replays the chain from its peers",
    };
  }
  const r = usable.record;
  return {
    backup: {
      name: r.name,
      height: r.height,
      ageHours: Math.round(((Date.now() - Date.parse(r.takenAt)) / 3_600_000) * 10) / 10,
      ...(r.dataMb ? { dataMb: r.dataMb } : {}),
    },
    // blocks since the backup come on top
    ...(r.dataMb ? { relaunchMinutes: Math.round(RELAUNCH_OVERHEAD_MIN + r.dataMb / RESTORE_MB_PER_SEC / 60) } : {}),
  };
}

/** One result from the per-node findings and the backup finding. */
export function assembleReadiness(findings: NodeFinding[], backup: BackupFinding): UpgradeReadiness {
  const probes = findings.map((f) => f.probe);
  const warnings = upgradeWarnings(probes);
  for (const f of findings) {
    if (!f.shellError) continue;
    warnings.push(
      `${f.node.key}: its provider (${f.node.provider}) does not let the launcher into the container (${f.shellError}); ` +
        "an upgrade can still swap its image but cannot hold, check or repair the node there",
    );
  }
  if (backup.warning) warnings.push(backup.warning);
  return {
    checkedAt: new Date().toISOString(),
    nodes: findings.map((f) => f.node),
    backup: backup.backup,
    ...(backup.relaunchMinutes !== undefined ? { relaunchMinutes: backup.relaunchMinutes } : {}),
    blockers: upgradeBlockers(probes),
    warnings,
  };
}

const readinessKey = (launchId: string): string => `upgrade-readiness:${launchId}`;

/** Keep a check's result on the fleet, with the deployments it was made against. */
export function storeReadiness(db: ConductorDb, launchId: string, result: UpgradeReadiness, probes: ManifestProbeResult[]): void {
  db.setSetting(readinessKey(launchId), JSON.stringify({ result, dseqs: Object.fromEntries(probes.map((p) => [p.key, p.dseq])) }));
  // the fleet's standing "not ready" line reads the same probe (FleetService.upgradeRisks)
  db.setSetting(`manifest-probe:${launchId}`, JSON.stringify({ at: result.checkedAt, results: probes }));
}

/**
 * The last check's result, or null when there is none or the fleet has
 * changed under it: a node moved to another deployment, added or removed
 * since makes the result about a fleet that no longer exists.
 */
export function storedReadiness(db: ConductorDb, launchId: string): UpgradeReadiness | null {
  const raw = db.getSetting(readinessKey(launchId));
  if (!raw) return null;
  const { result, dseqs } = JSON.parse(raw) as { result: UpgradeReadiness; dseqs: Record<string, string> };
  const now = (db.listFleetComponents(launchId) as FleetComponentRow[]).filter((c) => c.state === "active" && isChainNode(c.key));
  if (now.length !== Object.keys(dseqs).length || now.some((c) => dseqs[c.key] !== c.dseq)) return null;
  return result;
}

/** The "upgrade-readiness" op: a step per node, the backup, then the report. */
export function upgradeReadinessSteps(opId: number, params: UpgradeReadinessParams, _spec: LaunchSpec): StepDef[] {
  const p = (s: string) => `op${opId}:${s}`;
  const total = params.nodes.length + 1;
  const say = (ctx: StepCtx, done: number, label: string) =>
    ctx.db.setFleetOpProgress(opId, { label, current: done, target: total, percent: Math.round((done / total) * 100), updatedAt: new Date().toISOString() });

  const nodeStep = (key: string, index: number): StepDef => ({
    name: p(`check-${key}`),
    async run(ctx): Promise<NodeFinding | { gone: true }> {
      const row = (ctx.db.listFleetComponents(ctx.launchId) as FleetComponentRow[]).find((c) => c.key === key && c.state === "active");
      // closed or removed since the check was asked for: nothing to ask about
      if (!row) return { gone: true };
      say(ctx, index, `asking ${key}'s provider whether it still takes manifests and lets the launcher in`);
      const owner = ctx.db.getLaunch(ctx.launchId)!.owner;
      const finding = await checkNode(ctx.services, loadCert(ctx), ctx.dirs.sdl, owner, row);
      ctx.log(
        `${key}: manifest ${finding.node.manifest}${finding.probe.detail ? ` (${finding.probe.detail})` : ""}, ` +
          `container shell ${finding.node.shell}`,
      );
      return finding;
    },
  });

  return [
    ...params.nodes.map(nodeStep),
    {
      name: p("backup"),
      async run(ctx): Promise<BackupFinding> {
        say(ctx, params.nodes.length, "looking for a backup a node could be moved from");
        return backupFinding(ctx.db, ctx.launchId, ctx.dirs.node);
      },
    },
    {
      name: p("report"),
      async run(ctx) {
        const findings = params.nodes
          .map((key) => ctx.output<NodeFinding | { gone: true }>(p(`check-${key}`)))
          .filter((f): f is NodeFinding => !!f && !("gone" in f));
        const result = assembleReadiness(findings, ctx.output<BackupFinding>(p("backup"))!);
        storeReadiness(
          ctx.db,
          ctx.launchId,
          result,
          findings.map((f) => f.probe),
        );
        ctx.db.setFleetOpProgress(opId, null);
        ctx.db.setFleetOpStatus(opId, "done");
        const verdict = result.blockers.length > 0 ? "not ready" : result.warnings.length > 0 ? "ready, with warnings" : "ready";
        ctx.log(`upgrade readiness: ${verdict}`);
        return { verdict, blockers: result.blockers.length, warnings: result.warnings.length };
      },
    },
  ];
}
