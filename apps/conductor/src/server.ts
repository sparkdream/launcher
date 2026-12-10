import Fastify, { type FastifyInstance } from "fastify";
import websocket from "@fastify/websocket";
import fs from "node:fs";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import {
  chainId,
  checkSpec,
  isServicesFleet,
  findChainRelease,
  knownChainVersions,
  nodes,
  serviceComponents,
  withDefaults,
  VENDORED_CHAIN_VERSION,
  type LaunchSpec,
  type LaunchSpecInput,
  type RelayerPath,
  imageRefProblem,
} from "@sparkdream/launch-spec";
import {
  bakedSatisfies,
  cacheEntry,
  chainAssetMode,
  chainAssetModeLocked,
  chainRepoSource,
  entryComplete,
  imageSemver,
  listCache,
  lsRemoteHead,
  lsRemoteTag,
  setChainAssetMode,
} from "./chain-assets/index.js";
import type { ConductorDb, FleetComponentRow } from "./db.js";
import { manualBidRequired } from "./akash/policy.js";
import { dropStaleFailures, launchDirs, runLaunch, type StepDef } from "./engine.js";
import { AuthService } from "./auth.js";
import {
  buildTmkmsSetup,
  parseNetcheck,
  parseSignerPeers,
  probeSaysConnected,
  relayLatencyMs,
  statusConsensusPubkey,
  SIGNER_CONNECTED_PROBE,
  TAILSCALE_NETCHECK_PROBE,
  TAILSCALE_STATUS_PROBE,
  VALIDATOR_STATUS_PROBE,
  type NetcheckInfo,
  type SignerPeerInfo,
} from "./tmkms.js";
import { toSsh2CompatiblePrivateKey } from "./keys.js";
import { readSecretFile } from "./secrets.js";
import { extractForwardedPort } from "./steps/phase-bcd.js";
import { queryJson } from "./steps/phase-g.js";
import type { GenerateKeysOutput } from "./steps/phase-a.js";
import type {
  Assignments,
  DeploymentPlan,
  HeadscaleOutput,
  SshEndpoints,
} from "./steps/phase-bcd.js";
import type { SshTarget } from "./services.js";
import { sessionRoles, type SessionRole } from "./sessions.js";
import { readMastodonSecrets, stashSmtpPassword } from "./components/mastodon-secrets.js";
import { resolveSmtpPasswordSource, servicesSpecDraft, servicesSpecFrom, type ServicesDraft } from "./services-spec.js";
import { describePendingTx, FleetService, STALE_BACKUP_WARNING, uploadDirFor } from "./fleet.js";
import { BackupError, BackupService } from "./backup.js";
import { buildOpSteps, buildPreLaunchOpSteps } from "./fleet-ops.js";
import { resolveSharedHeadscale } from "./headscale-reuse.js";
import { resolveRelayCounterparty } from "./relayer.js";
import { CHAIN_PRESETS, defaultPeerPolicySummary, detectChain, sisterFleets } from "./relayer-settings.js";
import { founderAccount } from "./peering.js";
import { resolveVerifierTarget } from "./verifier.js";
import { resolveBridgeTarget } from "./bridge-target.js";
import { servicesSteps } from "./services-steps.js";
import { gentxResponseFromSignedTx, unsignedTxJsonFromSignDoc } from "./gentx.js";
import { prefillSpecFromGenesis } from "./genesis-prefill.js";
import { joinSpecFromBundle } from "./join-prefill.js";
import { estimateLaunchCost } from "./estimate.js";
import { feeConfig } from "./fee.js";
import type { Services } from "./services.js";
import { autoRestoreEnabled, s3ObjectSize, s3ObjectStream } from "./data-backup.js";
import { mastodonAutoRestore } from "./mastodon-backup.js";
import { publicAlertSettings, setAlertSettings, type AlertSettings } from "./incidents.js";
import { setUnattendedSettings, UNATTENDED_FEE_DENOM } from "./unattended.js";
import { CloudflareDns, cloudflareToken, setCloudflareToken } from "./dns.js";
import { battleWeb3Options } from "./battle-options.js";

export interface ServerDeps {
  db: ConductorDb;
  services: Services;
  workRoot: string;
  steps: StepDef[];
  /** Health monitor cadence; 0 disables the background loop (tests tick manually). */
  monitorIntervalMs?: number;
  /**
   * Wallet-session auth (M6, §2): when set, every /api route (except
   * /api/auth/*) requires a bearer token, and the session's address is the
   * owner scope. Unset = local mode (owner via request parameter).
   */
  auth?: { allowlist: string[] };
  /** Launcher-on-Akash flag (§2): adds the mainnet warning at create. */
  onAkash?: boolean;
}

/**
 * Backend API (§8). Owner scoping: the owner address accompanies launch
 * creation and is stored server-side; wallet-session auth (signArbitrary +
 * allowlist) lands with M4/M6 — routes are factored so it drops in as a
 * fastify preHandler.
 */

/** Slow signer-path probes behind the polled tmkms status route. netcheck
 *  takes seconds and the RPC URL comes from a provider lease-status call, so
 *  both ride a 60s cache; the fast probes (SSH reads of local state) run
 *  every poll. */
const SLOW_PROBE_CACHE_MS = 60_000;
const netcheckCache = new Map<string, { at: number; info: NetcheckInfo | null }>();
const chainRpcCache = new Map<string, { at: number; url: string | null }>();

/**
 * A join draft is named "<origin>-join", which collides the second time the
 * same chain is expanded (and the name is how headscale.reuseFleet and the
 * fleet list identify a fleet). Bump it to the first free variant instead
 * of handing back a name the operator has to notice is taken.
 */
function nameFleetUniquely(db: ConductorDb, spec: LaunchSpecInput): void {
  const taken = new Set(
    db.listLaunches().map((l) => {
      try {
        return (JSON.parse(l.spec_json) as LaunchSpec).network.name;
      } catch {
        return "";
      }
    }),
  );
  const wanted = spec.network.name;
  if (!taken.has(wanted)) return;
  const stem = wanted.slice(0, 29).replace(/-+$/, "");
  for (let n = 2; n <= 99; n++) {
    if (!taken.has(`${stem}-${n}`)) {
      spec.network.name = `${stem}-${n}`;
      return;
    }
  }
}

/** A waiting step's stored extras: a bare WalletRequest, or the funding
 *  rows (relayer keys to send to) with an optional request beside them. */
function waitingExtras(stored: any): {
  wallet?: unknown;
  funding?: unknown[];
  peerSetup?: unknown;
  override?: { token: string; label: string };
} {
  if (stored && (Array.isArray(stored.funding) || stored.peerSetup || stored.override)) {
    return {
      ...(stored.wallet ? { wallet: stored.wallet } : {}),
      ...(Array.isArray(stored.funding) ? { funding: stored.funding } : {}),
      ...(stored.peerSetup ? { peerSetup: stored.peerSetup } : {}),
      ...(stored.override ? { override: stored.override } : {}),
    };
  }
  return { wallet: stored };
}

export function buildServer(deps: ServerDeps): FastifyInstance {
  const app = Fastify();
  app.addContentTypeParser(
    "application/octet-stream",
    { parseAs: "buffer" },
    (_req, body, done) => done(null, body),
  );
  const running = new Set<string>();
  const fleet = new FleetService(deps.db, deps.services, deps.workRoot);

  /** Why no op may be started for `image`, or null: its registry says a
   *  provider could not pull it (image-probe.ts). A registry that cannot be
   *  asked refuses nothing, and a launcher whose environment pins offline
   *  mode (CHAIN_ASSET_MODE=baked) asks no registry at all. */
  const imageUnavailable = async (image: string): Promise<string | null> => {
    if (chainAssetModeLocked() && chainAssetMode(deps.db) === "baked") return null;
    const found = await deps.services.images?.(image);
    if (!found || found.state === "available") return null;
    if (found.state === "unknown") {
      app.log.warn(`image ${image}: availability not checked: ${found.why}`);
      return null;
    }
    return `Nothing was started: providers could not pull "${image}": ${found.why}. Push the image, or correct the name, and try again.`;
  };
  const backup = new BackupService(deps.db, deps.workRoot);
  const auth = deps.auth ? new AuthService(deps.auth.allowlist) : undefined;

  // §2 scoping rule: with auth on, owner comes from the session; locally,
  // from the request (single connected wallet)
  const sessionOwner = (req: { headers: Record<string, unknown> }): string | undefined => {
    const header = String(req.headers.authorization ?? "");
    return auth?.ownerFor(header.replace(/^Bearer /, "") || undefined);
  };

  app.get("/api/auth/mode", async () => ({ required: Boolean(auth) }));

  if (auth) {
    app.post("/api/auth/nonce", async (req) => {
      const { address } = req.body as { address: string };
      return { nonce: auth.issueNonce(address) };
    });
    app.post("/api/auth/verify", async (req, reply) => {
      const { address, signature } = req.body as { address: string; signature: any };
      try {
        return { token: await auth.verify(address, signature) };
      } catch (e) {
        return reply.status(401).send({ error: String(e) });
      }
    });
    app.addHook("preHandler", async (req, reply) => {
      // a download is opened by the browser itself, which sends no session:
      // its ticket, handed out to a session that owns the launch, stands in
      if (!req.url.startsWith("/api") || req.url.startsWith("/api/auth/") || req.url.startsWith("/api/download/")) return;
      const owner = sessionOwner(req as any);
      if (!owner) return reply.status(401).send({ error: "wallet session required" });
      (req as any).owner = owner;
    });
  }

  const requestOwner = (req: any, fallback?: string): string | undefined =>
    (req.owner as string | undefined) ?? fallback;

  // §2 scoping rule: the preHandler only proves a valid session exists —
  // every launch-scoped route must also verify the session owns the launch
  const denyForeign = (req: any, reply: any, launch: { owner: string }): boolean => {
    if (auth && launch.owner !== requestOwner(req)) {
      reply.status(403).send({ error: "not your launch" });
      return true;
    }
    return false;
  };

  // WS /api/fleet/events (§8): health/runway deltas pushed from the monitor
  const sockets = new Set<{ send(data: string): void }>();
  app.register(websocket);
  app.register(async (scope) => {
    scope.get("/api/fleet/events", { websocket: true }, (socket) => {
      sockets.add(socket);
      (socket as any).on("close", () => sockets.delete(socket));
    });
  });
  const broadcast = (event: unknown) => {
    const data = JSON.stringify(event);
    for (const s of sockets) {
      try {
        s.send(data);
      } catch {
        sockets.delete(s);
      }
    }
  };

  // §5 "Fleet health monitor": background cadence, cache served by GET /api/fleet
  const interval = deps.monitorIntervalMs ?? 45_000;
  if (interval > 0) {
    const timer = setInterval(async () => {
      // launches are independent — sweep them concurrently so one hung
      // provider can't delay every other fleet's health refresh
      // a launch paused on a federation peer's setup elsewhere resumes by
      // itself once that chain shows the work done (peerSetupReady), and one
      // paused on a member's session grant once the grant is on chain
      await Promise.all(
        deps.db
          .listLaunches()
          .filter((l) => l.status === "paused" && !running.has(l.id))
          .map(async (launch) => {
            if (
              (await fleet.peerSetupReady(launch.id).catch(() => false)) ||
              (await fleet.walletSessionReady(launch.id).catch(() => false))
            ) {
              drive(launch.id, JSON.parse(launch.spec_json));
            } else if (
              await fleet
                .signUnattended(launch.id)
                .catch((e) => (app.log.warn(`launch ${launch.id}: unattended signing: ${e}`), false))
            ) {
              // an auto-recovery op parked on a signature the grant now covers
              drive(launch.id, JSON.parse(launch.spec_json));
            } else if (await fleet.autoRetryDue(launch.id).catch(() => false)) {
              // an auto-recovery op stopped by a broken connection: nobody
              // is there to press Retry, so the failed step is run again
              app.log.info(`launch ${launch.id}: re-running an automatic op's step that failed on a network error`);
              drive(launch.id, JSON.parse(launch.spec_json));
            } else {
              // a fleet paused inside an op (failed, or waiting on the user)
              // is still running: keep its health current and its outages
              // alerted beyond what the op is working on. Watching only
              // completed launches left a fleet unwatched for as long as a
              // failed relink sat there.
              await fleet.tick(launch.id).catch(() => {});
              await fleet.trackIncidents(launch.id).catch(() => {});
              // headscale's recovery, started past an automatic op that is
              // stopped waiting on the mesh: run it (its steps come first)
              if (fleet.autoStarted.delete(launch.id)) drive(launch.id, JSON.parse(launch.spec_json));
              broadcast({ type: "health", launchId: launch.id, health: deps.db.listComponentHealth(launch.id) });
            }
          }),
      );
      await Promise.all(
        deps.db.listCompletedLaunches().map(async (launch) => {
          await fleet.tick(launch.id).catch(() => {});
          // outages with a start, a cause and a fix; alerts when they open/close
          await fleet.trackIncidents(launch.id).catch(() => {});
          // auto-recovery started a fix for one of them
          if (fleet.autoStarted.delete(launch.id)) drive(launch.id, JSON.parse(launch.spec_json));
          // scheduled chain-data backup (off unless the fleet turned it on)
          if (!running.has(launch.id) && fleet.dataBackupDue(launch.id)) {
            try {
              fleet.requestDataBackup(launch, { auto: true });
              drive(launch.id, JSON.parse(launch.spec_json));
            } catch {
              // not possible right now (no second sentry, an op started): next pass
            }
          }
          // scheduled Mastodon backup (off unless the fleet turned it on)
          if (!running.has(launch.id) && fleet.mastodonBackupDue(launch.id)) {
            try {
              fleet.requestMastodonBackup(launch, { auto: true });
              drive(launch.id, JSON.parse(launch.spec_json));
            } catch {
              // not possible right now (an op started): next pass
            }
          }
          // no usable chain-data backup (or only an old one): a moved node
          // would replay the chain for hours; alerted at most once a day
          await fleet.backupStaleCheck(launch.id).catch(() => {});
          // a provider that no longer takes manifests for a node would
          // refuse an upgrade's too: asked once a day, the fleet settled
          if (!running.has(launch.id)) {
            await fleet.manifestProbeCheck(launch.id).catch((e) => app.log.warn(`launch ${launch.id}: manifest probe: ${e}`));
          }
          // a tmkms signer on this machine: repoint a stale addr, restart a
          // signer that lost its session (never while the launch is driven)
          if (!running.has(launch.id)) await fleet.signerWatchdog(launch.id).catch(() => {});
          // leftover nodes of replaced components still on the mesh (a
          // provider that kept a closed lease's container running): evicted
          // while the fleet is settled, never mid-op
          if (!running.has(launch.id)) {
            await fleet.evictMeshStrays(launch.id).catch((e) => app.log.warn(`launch ${launch.id}: mesh strays: ${e}`));
          }
          const queued = await fleet.settleFleetTxs(launch.id).catch((): string[] => []);
          for (const other of queued) {
            const l = deps.db.getLaunch(other);
            if (l) drive(other, JSON.parse(l.spec_json));
          }
          // another wallet's relayer asked this fleet to open its gRPC
          if (fleet.undrivenPublicGrpc(launch.id)) drive(launch.id, JSON.parse(launch.spec_json));
          // a sister fleet's sentry moved: re-read its public ports
          if (fleet.queueStaleRelayLink(launch.id)) drive(launch.id, JSON.parse(launch.spec_json));
          // daemon session keys renew unattended: local signing, no wallet
          if (await fleet.sessionsDue(launch.id).catch(() => false)) {
            if (fleet.requestSessions(launch) !== undefined) drive(launch.id, JSON.parse(launch.spec_json));
          }
          // councils' recurring payments to the operators the launcher holds
          // keys for are claimed unattended too
          if (await fleet.claimsDue(launch.id).catch(() => false)) {
            if (fleet.requestClaims(launch) !== undefined) drive(launch.id, JSON.parse(launch.spec_json));
          }
          broadcast({ type: "health", launchId: launch.id, health: deps.db.listComponentHealth(launch.id) });
        }),
      );
    }, interval);
    timer.unref();
    app.addHook("onClose", async () => clearInterval(timer));
  }

  // Fire-and-forget: SSH phases run for minutes, HTTP must not block on
  // them. The UI polls GET /api/launches/:id + pending-tx. (WS events: M4.)
  // A drive requested while one is active re-runs when it finishes, so a
  // tx-result landing mid-run is never stranded.
  const rerun = new Set<string>();
  // fleet ops (relaunch/upgrade) compose onto the launch's step list —
  // completed launch steps checkpoint-skip, then op steps run. Restore runs
  // ahead of them all: the launch step it would otherwise queue behind is
  // usually the one failing for want of the block history it restores.
  const planFor = (id: string, spec: LaunchSpec) => [
    ...buildPreLaunchOpSteps(deps.db, id),
    // a services fleet has no chain: its own, shorter pipeline
    ...(isServicesFleet(spec) ? servicesSteps() : deps.steps),
    ...buildOpSteps(deps.db, id),
  ];

  /** Every step of the launch pipeline itself (ops aside) has finished. */
  const launchStepsDone = (id: string, spec: LaunchSpec): boolean => {
    const done = new Set(
      deps.db.listSteps(id).filter((s) => s.status === "done").map((s) => s.name),
    );
    return (isServicesFleet(spec) ? servicesSteps() : deps.steps).every((s) => done.has(s.name));
  };

  const drive = (id: string, spec: LaunchSpec): "started" | "already-running" => {
    if (running.has(id)) {
      rerun.add(id);
      return "already-running";
    }
    running.add(id);
    const steps = planFor(id, spec);
    void runLaunch(deps.db, id, spec, deps.workRoot, steps, deps.services, (m) =>
      app.log.info(`launch ${id}: ${m}`),
    )
      .catch((e) => {
        deps.db.setLaunchStatus(id, "paused");
        app.log.error(e, `launch ${id} driver crashed`);
      })
      .finally(async () => {
        running.delete(id);
        if (rerun.delete(id)) {
          drive(id, spec);
          return;
        }
        // parked on a signature an auto-recovery op may sign with the
        // wallet's grant: sign it and carry on (unattended.ts)
        if (await fleet.signUnattended(id).catch((e) => (app.log.warn(`launch ${id}: unattended signing: ${e}`), false))) {
          drive(id, JSON.parse(deps.db.getLaunch(id)!.spec_json));
        }
      });
    return "started";
  };

  // Boot resume: a conductor restart orphans any launch whose driver was
  // mid-step — status stays "running", the UI shows a forever-running step,
  // and Retry never appears (that's for errors, not orphans). Re-drive:
  // checkpointed steps skip, the interrupted step re-runs. Long-running
  // fleet ops (reset, upgrades) make this the norm, not an edge case.
  for (const l of deps.db.listRunningLaunches()) {
    app.log.info(`launch ${l.id}: driver was mid-run at shutdown — resuming`);
    drive(l.id, JSON.parse(l.spec_json));
  }

  // service fee schedule — lets the UI show exact day-2 fee amounts and
  // honor env overrides (the fee is always visible in the Keplr prompt too)
  app.get("/api/fee", async () => feeConfig());

  // pre-launch running-cost estimate for a spec — read-only market data,
  // callable before any wallet is connected
  app.post("/api/estimate", async (req, reply) => {
    let spec: LaunchSpec;
    try {
      spec = withDefaults((req.body as { spec: unknown }).spec);
    } catch (e) {
      return reply.status(400).send({ error: "schema", detail: String(e) });
    }
    return estimateLaunchCost(spec);
  });

  // §13: chain-asset visibility + a resolution preview for the launch
  // panel. With ?image= it answers "what would prepare-chain-assets do":
  // baked | cache | release (manifest commit) | tag | pin | prompt (needs
  // a commit — headCommit is the proposal) | unavailable (offline, a known
  // release with no local assets) | unknown (offline, not in the manifest —
  // typo or newer than this build; escalate).
  app.get("/api/chain-assets", async (req) => {
    const { image, pin } = req.query as { image?: string; pin?: string };
    const mode = chainAssetMode(deps.db);
    const base = {
      mode,
      locked: chainAssetModeLocked(),
      bakedVersion: VENDORED_CHAIN_VERSION,
      knownVersions: knownChainVersions(),
      cached: listCache(deps.workRoot).map((c) => ({
        image: c.image,
        commit: c.meta.commit,
        via: c.meta.via,
        manifestDigest: c.meta.manifestDigest,
        dirty: c.meta.dirty ?? false,
        lastUsedAt: c.meta.lastUsedAt,
        complete: c.complete,
      })),
    };
    if (!image) return base;
    if (bakedSatisfies(image)) return { ...base, resolution: "baked" };
    if (entryComplete(cacheEntry(deps.workRoot, image))) return { ...base, resolution: "cache" };
    const release = findChainRelease(image);
    if (mode === "baked") {
      return { ...base, resolution: release ? "unavailable" : "unknown" };
    }
    if (release) return { ...base, resolution: "release", commit: release.release.commit };
    const source = chainRepoSource();
    const version = imageSemver(image);
    const tagCommit = version ? await lsRemoteTag(source, version).catch(() => null) : null;
    if (tagCommit) return { ...base, resolution: "tag", commit: tagCommit };
    if (pin) return { ...base, resolution: "pin", commit: pin };
    const headCommit = await lsRemoteHead(source).catch(() => null);
    return { ...base, resolution: "prompt", headCommit };
  });

  // §13: the user-facing Offline/Online toggle. 409 when the operator's
  // CHAIN_ASSET_MODE env pins the mode.
  app.post("/api/chain-assets/mode", async (req, reply) => {
    const { mode } = (req.body ?? {}) as { mode?: string };
    if (chainAssetModeLocked()) {
      return reply
        .status(409)
        .send({ error: "mode is locked by the CHAIN_ASSET_MODE environment variable" });
    }
    try {
      return { mode: setChainAssetMode(deps.db, mode ?? ""), locked: false };
    } catch (e) {
      return reply.status(400).send({ error: String((e as Error).message) });
    }
  });

  // "Prefill spec from genesis" (spec editor helper): reverse-map a pasted
  // genesis document into a spec draft + notes. Read-only — genesis is
  // never an input to the launch pipeline itself.
  app.post("/api/spec-prefill", async (req, reply) => {
    const { genesis } = req.body as { genesis: unknown };
    try {
      const result = prefillSpecFromGenesis(genesis as Record<string, unknown>);
      const check = checkSpec(result.spec);
      return {
        ...result,
        issues: [...check.errors, ...check.warnings.map((w) => ({ ...w, warning: true }))],
      };
    } catch (e) {
      return reply.status(400).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });

  // "Prefill spec from join bundle" (§5): fan a fleet's published join
  // bundle out into the four places its fields live in a spec. Read-only,
  // and the draft is reviewed in the editor like any other.
  app.post("/api/join-prefill", async (req, reply) => {
    const { bundle } = req.body as { bundle: unknown };
    try {
      const result = joinSpecFromBundle(bundle);
      nameFleetUniquely(deps.db, result.spec);
      const check = checkSpec(result.spec);
      return {
        ...result,
        issues: [...check.errors, ...check.warnings.map((w) => ({ ...w, warning: true }))],
      };
    } catch (e) {
      return reply.status(400).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });

  app.post("/api/launches", async (req, reply) => {
    const body = req.body as { spec: unknown; owner?: string };
    // schema and cross-field failures share one issue-list shape
    const result = checkSpec(body.spec);
    if (!result.ok || !result.spec) {
      return reply.status(400).send({ error: "validation", issues: result.errors });
    }
    const spec: LaunchSpec = result.spec;
    const warnings = [...result.warnings];
    // shared mesh: resolve reuseFleet now — the stored spec carries the
    // owning fleet's launch id + domain so every later consumer (SDL env,
    // tmkms panel, relaunch ops) reads a plain resolved value
    if (spec.topology.headscale.reuseFleet) {
      try {
        const shared = resolveSharedHeadscale(
          deps.db,
          spec,
          requestOwner(req, body.owner) ?? "",
        )!;
        spec.topology.headscale.reuseFleet = shared.launchId;
        spec.topology.headscale.domain = shared.domain;
      } catch (e) {
        return reply.status(400).send({
          error: "validation",
          issues: [
            {
              path: "topology.headscale.reuseFleet",
              message: String(e instanceof Error ? e.message : e),
            },
          ],
        });
      }
    }
    // relayer paths to other fleets: resolve each reference to its launch id
    // (the relayer's tunnels and funding are keyed by it), check the fleet
    // can be relayed to, and route it: mesh when shared, public otherwise
    const relayer = spec.topology.components.relayer;
    for (const [i, p] of (relayer?.enabled ? relayer.paths : []).entries()) {
      if (!("fleet" in p.counterparty)) continue;
      try {
        resolveRelayCounterparty(deps.db, spec, requestOwner(req, body.owner) ?? "", p.counterparty);
      } catch (e) {
        return reply.status(400).send({
          error: "validation",
          issues: [
            {
              path: `topology.components.relayer.paths.${i}.counterparty.fleet`,
              message: String(e instanceof Error ? e.message : e),
            },
          ],
        });
      }
    }
    // a verifier of another fleet's chain: resolve the reference to its
    // launch id and check the account it will sign as
    const verifier = spec.topology.components.verifier;
    if (verifier?.enabled && verifier.target) {
      try {
        verifier.target.fleet = resolveVerifierTarget(
          deps.db,
          spec,
          requestOwner(req, body.owner) ?? "",
          verifier.target.fleet,
        );
      } catch (e) {
        return reply.status(400).send({
          error: "validation",
          issues: [{ path: "topology.components.verifier.target.fleet", message: String(e instanceof Error ? e.message : e) }],
        });
      }
    }
    // a standalone bridge: resolve its Mastodon fleet to a launch id and the
    // instance's domain, which its SDL and peer are named after
    const bridge = spec.topology.components.bridge;
    if (bridge?.enabled) {
      try {
        bridge.target = resolveBridgeTarget(deps.db, requestOwner(req, body.owner) ?? "", bridge.target.fleet);
      } catch (e) {
        return reply.status(400).send({
          error: "validation",
          issues: [{ path: "topology.components.bridge.target.fleet", message: String(e instanceof Error ? e.message : e) }],
        });
      }
    }
    if (deps.onAkash && spec.network.type === "mainnet") {
      // §2 security model: mainnet secrets do not belong on provider disk
      warnings.push({
        path: "network.type",
        message:
          "this launcher runs ON Akash: launch-time secrets live on an untrusted provider — run a local launcher for mainnet (and use tmkms + external operators)",
      });
    }
    const id = randomUUID();
    // a password named by source fleet (the services spec builder's) is read
    // from that fleet's secret store, then stashed like a typed one
    try {
      resolveSmtpPasswordSource(deps.db, deps.workRoot, requestOwner(req, body.owner) ?? "", spec);
    } catch (e) {
      return reply.status(400).send({
        error: "validation",
        issues: [{ path: "topology.components.mastodon.smtp.passwordFromFleet", message: String(e instanceof Error ? e.message : e) }],
      });
    }
    // secrets never live in the stored spec
    stashSmtpPassword(launchDirs(deps.workRoot, id).secrets, spec);
    deps.db.createLaunch(id, JSON.stringify(spec), requestOwner(req, body.owner) ?? "");
    return reply.status(201).send({ id, warnings });
  });

  app.get("/api/launches/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const launch = deps.db.getLaunch(id);
    if (!launch) return reply.status(404).send({ error: "not found" });
    if (denyForeign(req, reply, launch)) return;
    return {
      id,
      status: launch.status,
      spec: JSON.parse(launch.spec_json),
      steps: deps.db.listSteps(id).map((s) => ({
        name: s.name,
        status: s.status,
        error: s.error,
        started_at: s.started_at,
        finished_at: s.finished_at,
        // what a wallet must sign to get a waiting step going again
        ...(s.status === "waiting" && s.wallet_json ? waitingExtras(JSON.parse(s.wallet_json)) : {}),
      })),
    };
  });

  app.post("/api/launches/:id/start", startOrResume);
  app.post("/api/launches/:id/resume", startOrResume);

  async function startOrResume(req: any, reply: any) {
    const { id } = req.params as { id: string };
    const launch = deps.db.getLaunch(id);
    if (!launch) return reply.status(404).send({ error: "not found" });
    if (denyForeign(req, reply, launch)) return;
    if (launch.status === "completed") {
      // nothing to drive; a failure left by a step no longer in the plan
      // is cleared, or the panel's Retry would show it forever
      if (!running.has(id)) dropStaleFailures(deps.db, id, planFor(id, JSON.parse(launch.spec_json)));
      return { status: "completed" };
    }
    if (launch.status === "aborted") {
      return reply
        .status(409)
        .send({ error: "launch aborted — its fleet was shut down; start a new launch" });
    }
    // the pause card's second button: the user takes the waiting step's own
    // override instead of doing what it asked. Only a token the waiting step
    // itself offered is pinned, so a stale or guessed token changes nothing.
    const override = (req.body as { override?: unknown } | undefined)?.override;
    if (typeof override === "string") {
      const offered = deps.db
        .listSteps(id)
        .filter((s) => s.status === "waiting" && s.wallet_json)
        .map((s) => waitingExtras(JSON.parse(s.wallet_json!)).override?.token)
        .includes(override);
      if (!offered || !/^[A-Za-z0-9:_-]{1,80}$/.test(override)) {
        return reply.status(409).send({ error: "no waiting step offers that choice; reload and try again" });
      }
      const dirs = launchDirs(deps.workRoot, id);
      fs.mkdirSync(dirs.root, { recursive: true });
      fs.writeFileSync(path.join(dirs.root, `${override}.pin`), new Date().toISOString());
    }
    return { status: drive(id, JSON.parse(launch.spec_json)) };
  }

  // permanently delete a shut-down launch (records + work dir with secrets);
  // "export fleet bundle" beforehand is the archival path
  app.delete("/api/launches/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const launch = deps.db.getLaunch(id);
    if (!launch) return reply.status(404).send({ error: "not found" });
    if (denyForeign(req, reply, launch)) return;
    if (running.has(id)) return reply.status(409).send({ error: "launch is currently driving — try again shortly" });
    try {
      await fleet.deleteLaunch(launch);
      return { status: "deleted" };
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });

  app.post("/api/launches/:id/abort", async (req, reply) => {
    const { id } = req.params as { id: string };
    const launch = deps.db.getLaunch(id);
    if (!launch) return reply.status(404).send({ error: "not found" });
    if (denyForeign(req, reply, launch)) return;
    deps.db.setLaunchStatus(id, "aborted");
    // teardown plan (close deployments) is enqueued by the fleet layer (M5)
    return { status: "aborted" };
  });

  // --- Keplr signing loop (§8) ---

  app.get("/api/launches/:id/pending-tx", async (req, reply) => {
    const { id } = req.params as { id: string };
    const launch = deps.db.getLaunch(id);
    if (!launch) return reply.status(404).send({ error: "not found" });
    if (denyForeign(req, reply, launch)) return;
    const pending = deps.db.nextPendingTx(id);
    if (!pending) return reply.status(204).send();
    return {
      step: pending.step,
      msgs: JSON.parse(pending.msgs_json),
      ...describePendingTx(deps.db, id, pending.step),
    };
  });

  // dismiss the queued request instead of signing it: nothing is broadcast,
  // and the queue is oldest-first, so an unwanted head would otherwise
  // shadow every later fleet action until it was signed
  app.delete("/api/launches/:id/pending-tx", async (req, reply) => {
    const { id } = req.params as { id: string };
    const { step } = req.query as { step?: string };
    const launch = deps.db.getLaunch(id);
    if (!launch) return reply.status(404).send({ error: "not found" });
    if (denyForeign(req, reply, launch)) return;
    const pending = deps.db.nextPendingTx(id);
    if (!pending) return reply.status(409).send({ error: "nothing is waiting for a signature" });
    // the caller names the step it displayed: the queue head can advance
    // between the poll and the click, and dismissing a request the user
    // never saw is exactly the surprise this endpoint exists to prevent
    if (step && step !== pending.step) {
      return reply.status(409).send({
        error: `the signing queue has moved on to ${pending.step}: reload and dismiss that one if you meant to`,
      });
    }
    const described = describePendingTx(deps.db, id, pending.step);
    if (!deps.db.discardUnsignedPendingTx(id, pending.step)) {
      return reply
        .status(409)
        .send({ error: `${pending.step} was signed already: it cannot be recalled` });
    }
    return { status: "dismissed", step: pending.step, ...described };
  });

  app.post("/api/launches/:id/tx-result", async (req, reply) => {
    const { id } = req.params as { id: string };
    const { txHash } = req.body as { txHash: string };
    // LCDs answer 5xx (not 404) for malformed hashes — reject here so the
    // signing loop never polls tx status with garbage
    if (!/^[0-9A-Fa-f]{64}$/.test(txHash ?? "")) {
      return reply.status(400).send({ error: "txHash must be 64 hex chars" });
    }
    const launch = deps.db.getLaunch(id);
    if (!launch) return reply.status(404).send({ error: "not found" });
    if (denyForeign(req, reply, launch)) return;
    const pending = deps.db.nextPendingTx(id);
    if (!pending) return reply.status(409).send({ error: "no pending tx" });
    deps.db.setPendingTxSigned(id, pending.step, txHash);
    if (pending.step.startsWith("fleet:")) {
      // fleet actions settle outside the launch step engine
      const queued = await fleet.settleFleetTxs(id);
      // a closed bridge re-syncs its Mastodon's wallet sign-in chains
      for (const other of queued) {
        const l = deps.db.getLaunch(other);
        if (l) drive(other, JSON.parse(l.spec_json));
      }
      // ...except the close of a mid-launch re-place: the launch then has to
      // run again to deploy the replacement (requestReplace reset its
      // manifests step), and nothing else would start it
      const settled = deps.db.getLaunch(id);
      if (
        pending.step.startsWith("fleet:close:") &&
        settled &&
        settled.status !== "completed" &&
        settled.status !== "aborted" &&
        deps.db.getStep(id, "create-leases")?.status === "done" &&
        deps.db.getStep(id, "send-manifests")?.status !== "done"
      ) {
        return { status: "settled", resumed: drive(id, JSON.parse(settled.spec_json)) };
      }
      return { status: "settled" };
    }
    // resume in the background: requireTx verifies inclusion on-chain
    return { status: drive(id, JSON.parse(launch.spec_json)) };
  });

  // --- fleet (M5, §8) — owner from query param until M6 session auth ---

  app.get("/api/fleet", async (req, reply) => {
    const owner = requestOwner(req, (req.query as { owner?: string }).owner);
    if (!owner) return reply.status(400).send({ error: "owner required" });
    return fleet.fleetForOwner(owner);
  });

  app.post("/api/fleet/:launchId/:dseq/actions", async (req, reply) => {
    const { launchId, dseq } = req.params as { launchId: string; dseq: string };
    const body = req.body as {
      action:
        | "close"
        | "restart"
        | "relaunch"
        | "upgrade"
        | "halt-upgrade"
        | "topup"
        | "unjail"
        | "resume-signing"
        | "restore-archive"
        | "repair"
        | "force-redeploy"
        | "serve"
        | "clear-halt-height"
        | "reset-data"
        | "resize"
        | "mastodon-settings"
        | "bridge-peers"
        | "battle-web3"
        | "remove";
      confirm?: boolean;
      /** battle-web3: the game's battle.web3 settings (target, account or
       *  wallet, session), or null to turn its onchain records off. */
      web3?: Record<string, unknown> | null;
      /** mastodon-settings: who may sign up, and wallet sign-in (merged into
       *  the current settings). */
      registrations?: "open" | "approved" | "none";
      mediaCacheDays?: number;
      walletLogin?: Record<string, unknown>;
      /** bridge-peers (Mastodon): the other servers bridged as their own peers. */
      peers?: string[];
      /** resize: the size to move to (Mastodon: small | standard; a chain
       *  node: small | standard | large). */
      size?: "small" | "standard" | "large";
      image?: string;
      components?: string[];
      amount?: string;
      haltHeight?: number;
      /** halt-upgrade: the x/upgrade plan scheduled at haltHeight, when the
       *  chain halts itself there. */
      planName?: string;
      /** restore-archive: where the blocks_*.jsonl.gz live, and how far to
       *  replay (both resolved on the node when absent). */
      archiveDir?: string;
      validate?: boolean;
      endHeight?: number;
      /** relaunch: park at the lease step and let the operator pick the bid. */
      manualBid?: boolean;
      /** relaunch: a new deployment on the provider the component runs on,
       *  when it bids (RelaunchParams.stayOn); the policy places it otherwise. */
      stayOn?: boolean;
    };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    // SSH-mutating actions carry no signature — session must own the fleet (§2)
    if (denyForeign(req, reply, launch)) return;
    fleet.materialize(launchId);
    const component = deps.db.getFleetComponentByDseq(launchId, dseq);
    if (!component) return reply.status(404).send({ error: "component not found" });
    const spec = JSON.parse(launch.spec_json) as LaunchSpec;

    switch (body.action) {
      case "close": {
        const warnings = fleet.closeWarnings(launch, component);
        if (warnings.length > 0 && !body.confirm) {
          // pre-action guard (§5): the UI re-posts with confirm after the dialog
          return reply.status(409).send({ warnings });
        }
        const { step } = fleet.requestClose(launch, component);
        return { status: "awaiting-signature", step };
      }
      case "restart": {
        await fleet.restart(launch, component);
        return { status: "restarted" };
      }
      case "relaunch": {
        // the spec can make every placement of a component the operator's
        // (providers.policy.manualBid, or the component group's override),
        // in which case the relaunch parks for a pick whether asked or not
        const picksBids = body.manualBid === true || manualBidRequired(spec, component.key);
        if (body.stayOn === true && launch.status !== "completed" && !launchStepsDone(launchId, spec)) {
          return reply.status(409).send({
            error: `${component.key} can be relaunched on the same provider only once the launch has finished: until then a relaunch re-places it through the launch itself, on another provider`,
          });
        }
        // "Move this component to another provider" is one user intent; how
        // it is carried out depends on whether the launch has finished. A
        // relaunch OP cannot run mid-launch (buildOpSteps appends op steps
        // AFTER the launch steps, so a paused launch never reaches them), so
        // the same intent is served by re-placing the component through the
        // launch itself. The caller does not need to know the difference.
        // "Finished" means the launch's own steps are all done, not that its
        // status reads completed: a relaunch or upgrade op that fails or waits
        // on a signature leaves a finished chain "paused" too. Re-placing
        // through the launch there resets send-manifests and every bootstrap
        // step after it across the whole fleet, and closes the op's fresh
        // deployment (seen live: re-clicking relaunch on an explorer whose
        // relaunch op was in verify).
        if (launch.status !== "completed" && !launchStepsDone(launchId, spec)) {
          // mid-launch the move runs through the launch's own re-place step,
          // which has no op row — the pick is requested on the launch instead
          // (§6.6), and the step parks with the bid list when it gets there
          // The usual relaunch warnings (double-sign window, sentry
          // isolation) are about a live chain — before start-chain nothing
          // is signing or serving, so they would only be noise.
          if (deps.db.getStep(launchId, "start-chain")?.status === "done") {
            const warnings = fleet.relaunchWarnings(launch, component);
            if (warnings.length > 0 && !body.confirm) {
              return reply.status(409).send({
                warnings,
                ...(component.key.startsWith("val-") ? { confirmPrompt: "Proceed?" } : {}),
              });
            }
          }
          try {
            const { step, closing } = await fleet.requestReplace(launch, component);
            // asked only once the re-place is accepted, so a refused one leaves
            // no stray pick request behind
            if (picksBids) deps.db.requestBidPick(launchId, component.key);
            if (closing) return { status: "awaiting-signature", step };
            // a driver already mid-step cannot start this now; it re-drives
            // when the current step finishes, so say so rather than looking
            // like the click did nothing
            const started = drive(launchId, spec);
            const where = picksBids
              ? "and will pause with its bids for you to pick"
              : "on another provider";
            return {
              status: "replacing",
              note:
                started === "started"
                  ? `${component.key} is being re-placed ${where}`
                  : `${component.key} will be re-placed when the current step finishes ${where}`,
            };
          } catch (e) {
            return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
          }
        }
        const scratch = await fleet.scratchSyncWarnings(launch, component.key);
        const warnings = [...fleet.relaunchWarnings(launch, component), ...scratch];
        if (warnings.length > 0 && !body.confirm) {
          // a validator relaunch note is informational (the op is safe by
          // design), so it confirms with "Proceed?"; sentry isolation and
          // the other guards warn against the action ("Proceed anyway?")
          return reply.status(409).send({
            warnings,
            // a backup would turn hours of replay into minutes: the UI offers it first
            ...(scratch.length > 0 ? { backupFirst: true } : {}),
            // a backup exists, only too far back (the chain's only validator)
            ...(scratch[0]?.startsWith(STALE_BACKUP_WARNING) ? { backupBehind: true } : {}),
            ...(component.key.startsWith("val-") ? { confirmPrompt: "Proceed?" } : {}),
          });
        }
        let opId: number;
        try {
          opId = await fleet.requestRelaunch(launch, component, {
            manualBid: picksBids && body.stayOn !== true,
            ...(body.stayOn === true ? { stayOn: true } : {}),
          });
        } catch (e) {
          return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
        }
        drive(launchId, spec);
        return { status: "relaunch-started", opId, manualBid: picksBids && body.stayOn !== true };
      }
      case "remove": {
        try {
          if (/^sentry-\d+$/.test(component.key)) {
            const { unreachable } = await fleet.removeSentry(launch, component.key);
            return {
              status: "removed",
              key: component.key,
              note:
                `${component.key} removed; the running nodes drop it from their peers at their next restart` +
                (unreachable.length > 0 ? ` (not reached: ${unreachable.join(", ")}; a repair finishes them)` : ""),
            };
          }
          fleet.removeComponent(launch, component.key);
          return { status: "removed", key: component.key };
        } catch (e) {
          return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
        }
      }
      case "bridge-peers": {
        if (!Array.isArray(body.peers) || body.peers.some((p) => typeof p !== "string")) {
          return reply.status(400).send({ error: "peers must be a list of server domains" });
        }
        try {
          const ops = fleet.requestBridgePeers(launch, body.peers);
          for (const o of ops) {
            const l = deps.db.getLaunch(o.launchId);
            if (l) drive(o.launchId, JSON.parse(l.spec_json));
          }
          return { status: "bridge-peers-started", ops };
        } catch (e) {
          return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
        }
      }
      case "resize": {
        if (/^(val|sentry)-\d+$/.test(component.key)) {
          if (body.size !== "small" && body.size !== "standard" && body.size !== "large") {
            return reply.status(400).send({ error: 'size must be "small", "standard" or "large"' });
          }
          // the op runs after the launch's own steps, so a launch still
          // underway has to finish first (as a relaunch op's would)
          if (launch.status !== "completed" && !launchStepsDone(launchId, spec)) {
            return reply.status(409).send({ error: "the launch has not finished: resize its nodes once it has" });
          }
          try {
            const warnings = await fleet.nodeResizeWarnings(launch, component, body.size);
            if (!body.confirm) {
              const backupFirst = (await fleet.scratchSyncWarnings(launch, component.key)).length > 0;
              return reply.status(409).send({
                warnings,
                confirmPrompt: `Resize ${component.key} to "${body.size}"?`,
                ...(backupFirst ? { backupFirst: true } : {}),
              });
            }
            const opId = await fleet.requestNodeResize(launch, component, body.size);
            drive(launchId, spec);
            return { status: "resize-started", opId, size: body.size };
          } catch (e) {
            return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
          }
        }
        if (body.size !== "small" && body.size !== "standard") {
          return reply.status(400).send({ error: 'size must be "small" or "standard"' });
        }
        try {
          const opId = await fleet.requestMastodonResize(launch, component, body.size);
          drive(launchId, spec);
          return { status: "resize-started", opId, size: body.size };
        } catch (e) {
          return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
        }
      }
      case "mastodon-settings": {
        if (body.registrations === undefined && body.walletLogin === undefined && body.mediaCacheDays === undefined) {
          return reply.status(400).send({ error: "nothing to change: give registrations, mediaCacheDays and/or walletLogin" });
        }
        const settings = {
          ...(body.registrations !== undefined ? { registrations: body.registrations } : {}),
          ...(body.mediaCacheDays !== undefined ? { mediaCacheDays: body.mediaCacheDays } : {}),
          ...(body.walletLogin !== undefined ? { walletLogin: body.walletLogin } : {}),
        };
        try {
          // turning sign-in on or off moves the instance: say so first
          if (!body.confirm && fleet.mastodonSettingsMove(launch, settings)) {
            return reply.status(409).send({
              warnings: [
                "Turning wallet sign-in on or off adds or removes a service, which Akash cannot do to a running " +
                  "deployment. Mastodon moves to a new deployment at its current size, data and all, as a resize does: " +
                  "backup, close (the instance goes down), deploy and lease (signatures), restore, restart. " +
                  "Posts made between the backup and the close are not carried over.",
              ],
              confirmPrompt: "Move Mastodon to a new deployment?",
            });
          }
          const { opId, move } = fleet.requestMastodonSettings(launch, component, settings);
          // the op's steps are built from the spec just written
          drive(launchId, JSON.parse(deps.db.getLaunch(launchId)!.spec_json));
          return { status: move ? "mastodon-move-started" : "mastodon-settings-started", opId, move };
        } catch (e) {
          return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
        }
      }
      case "battle-web3": {
        if (body.web3 === undefined || (body.web3 !== null && typeof body.web3 !== "object")) {
          return reply.status(400).send({ error: "web3 must be the battle.web3 settings, or null to turn onchain records off" });
        }
        try {
          const opId = fleet.requestBattleWeb3(launch, component, body.web3);
          // the op's steps are built from the spec just written
          drive(launchId, JSON.parse(deps.db.getLaunch(launchId)!.spec_json));
          return { status: "battle-web3-started", opId };
        } catch (e) {
          return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
        }
      }
      case "upgrade": {
        if (!body.image) return reply.status(400).send({ error: "image required" });
        const badImage = imageRefProblem(body.image);
        if (badImage) return reply.status(400).send({ error: `"${body.image}" is not a valid image: ${badImage}` });
        // rolling scope: given components or the whole node fleet (§5).
        // Defaulting to nodes only — the image is a sparkdreamd tag;
        // explorer/frontend upgrades name their component explicitly.
        const components =
          body.components ??
          deps.db
            .listFleetComponents(launchId)
            .filter((c) => c.state === "active" && /^(val|sentry)-/.test(c.key))
            .map((c) => c.key);
        const gone = await imageUnavailable(body.image);
        if (gone) return reply.status(409).send({ error: gone });
        const opId = fleet.requestUpgrade(launch, components, body.image);
        drive(launchId, spec);
        return { status: "upgrade-started", opId, components };
      }
      case "halt-upgrade": {
        if (!body.image || !body.haltHeight) {
          return reply.status(400).send({ error: "image and haltHeight required" });
        }
        const badHaltImage = imageRefProblem(body.image);
        if (badHaltImage) return reply.status(400).send({ error: `"${body.image}" is not a valid image: ${badHaltImage}` });
        const planName = typeof body.planName === "string" ? body.planName.trim() : "";
        if (planName.length > 140 || /["\n\r]/.test(planName)) {
          return reply.status(400).send({ error: "planName is not a valid upgrade name" });
        }
        const goneHalt = await imageUnavailable(body.image);
        if (goneHalt) return reply.status(409).send({ error: goneHalt });
        // Is every node's provider still taking manifests? A validator's
        // that is not leaves the chain halted at the height (devnet,
        // 2026-12-09). A halt height can still be moved, so that is refused;
        // a plan halts the chain whatever the launcher does, so that is said
        // and left to the operator. A check that cannot run stops nothing.
        if (!body.confirm) {
          const gate = await fleet.haltUpgradeGate(launch, planName || undefined);
          if (gate) return reply.status(409).send(gate);
        }
        const opId = fleet.requestHaltUpgrade(launch, body.image, body.haltHeight, planName || undefined);
        drive(launchId, spec);
        return { status: "halt-upgrade-started", opId };
      }
      case "unjail": {
        try {
          // pre-action guard (§5): slow/relayed vote path → re-jail + slash
          const warnings = await fleet.unjailWarnings(launch, component);
          if (warnings.length > 0 && !body.confirm) return reply.status(409).send({ warnings });
          const opId = fleet.requestUnjail(launch, component);
          drive(launchId, spec);
          return { status: "unjail-started", opId };
        } catch (e) {
          return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
        }
      }
      case "topup": {
        if (!body.amount) return reply.status(400).send({ error: "amount required" });
        try {
          const { step } = await fleet.requestTopUp(launch, component, body.amount);
          // the queue signs oldest-first: say so when something else is ahead
          const head = deps.db.nextPendingTx(launchId);
          const note =
            head && head.step !== step
              ? `top-up queued behind ${describePendingTx(deps.db, launchId, head.step).origin}: sign or dismiss that first`
              : undefined;
          return { status: "awaiting-signature", step, note };
        } catch (e) {
          return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
        }
      }
      case "resume-signing": {
        try {
          // no pre-action guard: the op itself parks until the signer session
          // is back, then restarts the process and watches it sign
          const opId = fleet.requestResumeSigning(launch, component);
          drive(launchId, spec);
          return { status: "resume-signing-started", opId };
        } catch (e) {
          return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
        }
      }
      case "restore-archive": {
        try {
          // pre-action guard (§5): the node is down for the whole replay
          const warnings = fleet.restoreArchiveWarnings(launch, component);
          if (warnings.length > 0 && !body.confirm) return reply.status(409).send({ warnings });
          const opId = fleet.requestRestoreArchive(launch, component, {
            ...(body.archiveDir ? { archiveDir: body.archiveDir } : {}),
            ...(body.validate !== undefined ? { validate: body.validate } : {}),
            ...(body.endHeight ? { endHeight: body.endHeight } : {}),
          });
          drive(launchId, spec);
          return { status: "restore-archive-started", opId };
        } catch (e) {
          return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
        }
      }
      case "repair": {
        try {
          // pre-action guard (§5): the corrected components restart in place
          const warnings = fleet.repairWarnings(launch);
          if (warnings.length > 0 && !body.confirm) return reply.status(409).send({ warnings });
          const opId = fleet.requestRepair(launch, component);
          drive(launchId, spec);
          return { status: "repair-started", opId };
        } catch (e) {
          return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
        }
      }
      case "serve": {
        try {
          // this sentry takes over the public endpoints, the explorer and
          // the relayers; the one serving until now is left as it is
          const opId = fleet.requestSwitchSentry(launch, component);
          drive(launchId, spec);
          return { status: "switch-sentry-started", opId };
        } catch (e) {
          return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
        }
      }
      case "force-redeploy": {
        try {
          // the container is re-created in place: same deployment, same
          // provider, one signature to move the manifest version
          const opId = fleet.requestForceRedeploy(launch, component);
          drive(launchId, spec);
          return { status: "force-redeploy-started", opId };
        } catch (e) {
          return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
        }
      }
      case "clear-halt-height": {
        try {
          // pre-action guard (§5): nothing is started, and the operator has to
          // know that before they expect a halted chain to come back on its own
          const warnings = fleet.clearHaltHeightWarnings(launch);
          if (warnings.length > 0 && !body.confirm) return reply.status(409).send({ warnings });
          const { cleared } = await fleet.clearHaltHeight(launch);
          return {
            status: "halt-height-cleared",
            cleared,
            note:
              `halt-height reset to 0 on ${cleared.join(", ") || "no chain nodes"}. Nodes are ` +
              "left as they were — restart a halted node to resume on its current image, or run " +
              "an upgrade to bring it back on a new one.",
          };
        } catch (e) {
          return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
        }
      }
      case "reset-data": {
        try {
          // pre-action guard (§5), and the loudest one: this destroys blocks
          const warnings = fleet.resetDataWarnings(launch, component);
          if (warnings.length > 0 && !body.confirm) {
            return reply.status(409).send({ warnings, confirmPrompt: "Erase the chain data?" });
          }
          await fleet.resetData(launch, component);
          return {
            status: "reset",
            note:
              `${component.key}: chain data erased, node left stopped. Run restore to replay ` +
              "the archives from block 1, or restart to re-sync it from its peers.",
          };
        } catch (e) {
          return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
        }
      }
      default:
        return reply.status(400).send({ error: "unknown action" });
    }
  });

  // Push a file into a component's container. Body is the raw file bytes
  // (octet-stream); the destination filename rides in x-filename. The file is
  // written verbatim into the component's upload directory (the chain home for
  // nodes, /data for the explorer) — no unpacking; the user moves or extracts
  // it from the Akash shell. Like restart, this carries no signature: the
  // session must own the fleet (§2 scoping rule).
  app.post(
    "/api/fleet/:launchId/components/:key/upload",
    { bodyLimit: 256 * 1024 * 1024 },
    async (req, reply) => {
      const { launchId, key } = req.params as { launchId: string; key: string };
      const launch = deps.db.getLaunch(launchId);
      if (!launch) return reply.status(404).send({ error: "launch not found" });
      if (denyForeign(req, reply, launch)) return;
      const component = deps.db.listFleetComponents(launchId).find((c) => c.key === key);
      if (!component) return reply.status(404).send({ error: "component not found" });

      // sanitize: basename only, restricted charset, length-capped
      const raw = String(req.headers["x-filename"] ?? "upload.bin");
      const safe =
        path.basename(raw).replace(/[^A-Za-z0-9._-]/g, "").slice(0, 128) || "upload.bin";
      let remotePath: string;
      try {
        remotePath = `${uploadDirFor(component.key)}/${safe}`;
      } catch (e) {
        return reply
          .status(400)
          .send({ error: String(e instanceof Error ? e.message : e) });
      }

      const tmp = fs.mkdtempSync(`${deps.workRoot}/upload-`);
      try {
        const local = path.join(tmp, safe);
        fs.writeFileSync(local, req.body as Buffer);
        await fleet.uploadToNode(launch, component, local, remotePath);
        return { ok: true, remotePath };
      } catch (e) {
        return reply
          .status(500)
          .send({ error: String(e instanceof Error ? e.message : e) });
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  app.get("/api/fleet/:launchId/:dseq/logs", async (req, reply) => {
    const { launchId, dseq } = req.params as { launchId: string; dseq: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    const component = deps.db.getFleetComponentByDseq(launchId, dseq);
    if (!component) return reply.status(404).send({ error: "component not found" });
    const text = await fleet.logs(launch, component, Number((req.query as any).tail ?? 100));
    return reply.type("text/plain").send(text);
  });

  // the rendered SDL a component was deployed with (paste into Console)
  app.get("/api/fleet/:launchId/:dseq/sdl", async (req, reply) => {
    const { launchId, dseq } = req.params as { launchId: string; dseq: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    const component = deps.db.getFleetComponentByDseq(launchId, dseq);
    if (!component) return reply.status(404).send({ error: "component not found" });
    return reply.type("text/yaml").send(fleet.componentSdl(launch, component));
  });

  // live block height of a node (polled frequently for a real-time indicator)
  app.get("/api/fleet/:launchId/:dseq/height", async (req, reply) => {
    const { launchId, dseq } = req.params as { launchId: string; dseq: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    const component = deps.db.getFleetComponentByDseq(launchId, dseq);
    if (!component) return reply.status(404).send({ error: "component not found" });
    const h = await fleet.componentHeight(launch, component).catch(() => null);
    if (!h) return reply.status(503).send({ error: "rpc unreachable" });
    return h;
  });

  // how full a chain node's data volume is (polled about once a minute)
  app.get("/api/fleet/:launchId/:dseq/disk", async (req, reply) => {
    const { launchId, dseq } = req.params as { launchId: string; dseq: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    const component = deps.db.getFleetComponentByDseq(launchId, dseq);
    if (!component) return reply.status(404).send({ error: "component not found" });
    const disk = await fleet.componentDisk(launch, component);
    if (!disk) return reply.status(503).send({ error: "disk usage unreadable" });
    return disk;
  });

  // the resize dialog's sizes, estimates and disk use (FleetService.resizeOptions)
  app.get("/api/fleet/:launchId/:dseq/resize-options", async (req, reply) => {
    const { launchId, dseq } = req.params as { launchId: string; dseq: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    const component = deps.db.getFleetComponentByDseq(launchId, dseq);
    if (!component || !/^(val|sentry)-\d+$/.test(component.key)) return reply.status(404).send({ error: "no chain node at that dseq" });
    return fleet.resizeOptions(launch, component);
  });

  // what the battle game's onchain dialog starts from: its stored settings,
  // the chain fleets it could write to, and (with ?target=&account=) that
  // account as the picked chain sees it
  app.get("/api/fleet/:launchId/:dseq/battle-web3", async (req, reply) => {
    const { launchId, dseq } = req.params as { launchId: string; dseq: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    const component = deps.db.getFleetComponentByDseq(launchId, dseq);
    if (component?.key !== "battle") return reply.status(404).send({ error: "no battle game at that dseq" });
    const q = req.query as { target?: string; account?: string };
    try {
      return await battleWeb3Options(deps.db, deps.services.rpc, launch, q);
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });

  // the chain's genesis.json (identical for every node)
  app.get("/api/launches/:id/genesis", async (req, reply) => {
    const { id } = req.params as { id: string };
    const launch = deps.db.getLaunch(id);
    if (!launch) return reply.status(404).send({ error: "not found" });
    if (denyForeign(req, reply, launch)) return;
    const file = path.join(launchDirs(deps.workRoot, id).node("val-0"), "config", "genesis.json");
    if (!fs.existsSync(file)) return reply.status(404).send({ error: "genesis not built yet" });
    return reply.type("application/json").send(fs.readFileSync(file, "utf8"));
  });

  // join bundle (§5 "Public peering & the join bundle"): the public
  // document a third-party operator pastes into their own launcher's spec
  // join block — peer strings computed live from lease status
  app.get("/api/fleet/:launchId/join-bundle", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "not found" });
    if (denyForeign(req, reply, launch)) return;
    try {
      const bundle = await fleet.joinBundle(launch);
      return reply.type("application/json").send(JSON.stringify(bundle, null, 2));
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });

  // join spec (§5 "Join mode"): the self-expansion path — this fleet's own
  // spec, stripped of everything that belongs to the chain or is already
  // spoken for by the running fleet, with the live join block filled in.
  // A draft for the editor, not a launchable file: what it drops, it says.
  // the wallets a services fleet is shared with (its card's "share…")
  app.post("/api/fleet/:launchId/sharing", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const body = (req.body ?? {}) as { wallets?: unknown };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "not found" });
    if (denyForeign(req, reply, launch)) return;
    if (!Array.isArray(body.wallets) || body.wallets.some((w) => typeof w !== "string")) {
      return reply.status(400).send({ error: "wallets must be a list of akash1... addresses" });
    }
    try {
      return { wallets: fleet.setSharing(launch, body.wallets as string[]) };
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });

  // a services fleet spec (kind: services) from scratch: the launch card's
  // "New services fleet…" action
  app.post("/api/services-spec", async (req, reply) => {
    const body = (req.body ?? {}) as Partial<ServicesDraft>;
    if (!body.name || !body.domain || !body.owner?.username || !body.owner?.email) {
      return reply.status(400).send({ error: "name, domain and owner (username, email) are required" });
    }
    const result = servicesSpecDraft({
      name: body.name,
      ...(body.type ? { type: body.type } : {}),
      domain: body.domain,
      ...(body.streamingDomain ? { streamingDomain: body.streamingDomain } : {}),
      owner: body.owner,
      ...(body.size ? { size: body.size } : {}),
      ...(body.registrations ? { registrations: body.registrations } : {}),
      ...(body.smtp ? { smtp: body.smtp } : {}),
      ...(Array.isArray(body.sharing) ? { sharing: body.sharing } : {}),
    });
    nameFleetUniquely(deps.db, result.spec as unknown as LaunchSpecInput);
    const check = checkSpec(result.spec);
    return { ...result, issues: [...check.errors, ...check.warnings.map((w) => ({ ...w, warning: true }))] };
  });

  // a services fleet spec (kind: services) drafted from this fleet's
  // Mastodon settings: the launcher's "services spec" action
  // Is the fleet ready for a chain upgrade? Asked before a proposal is
  // submitted: an op that probes every node's provider and changes nothing.
  // Its result is kept on the fleet (FleetView.upgradeReadiness).
  app.post("/api/fleet/:launchId/upgrade-readiness", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "not found" });
    if (denyForeign(req, reply, launch)) return;
    try {
      const started = fleet.requestUpgradeReadiness(launch);
      drive(launchId, JSON.parse(launch.spec_json));
      return { status: "upgrade-readiness-started", ...started };
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });

  // A halt upgrade stopped on a validator its provider would not update:
  // copy the upgraded chain data from a sentry, move the validator onto it,
  // and let the upgrade carry on (FleetService.requestUpgradeRecovery).
  app.post("/api/fleet/:launchId/upgrade-recovery", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "not found" });
    if (denyForeign(req, reply, launch)) return;
    try {
      const started = await fleet.requestUpgradeRecovery(launch);
      drive(launchId, JSON.parse(deps.db.getLaunch(launchId)!.spec_json));
      return { status: "upgrade-recovery-started", ...started };
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });

  app.get("/api/fleet/:launchId/services-spec", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const q = req.query as { name?: string; domain?: string; streamingDomain?: string; sharing?: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "not found" });
    if (denyForeign(req, reply, launch)) return;
    if (!q.name || !q.domain) return reply.status(400).send({ error: "name and domain are required" });
    const base = withDefaults(JSON.parse(launch.spec_json) as LaunchSpecInput);
    const stored = readMastodonSecrets(launchDirs(deps.workRoot, launchId).secrets)?.smtpPassword;
    const result = servicesSpecFrom(base, {
      name: q.name,
      domain: q.domain,
      ...(q.streamingDomain ? { streamingDomain: q.streamingDomain } : {}),
      ...(stored && base.topology.components.mastodon?.smtp ? { smtpPasswordFrom: launchId } : {}),
      ...(q.sharing ? { sharing: q.sharing.split(",").map((w) => w.trim()).filter(Boolean) } : {}),
    });
    nameFleetUniquely(deps.db, result.spec as unknown as LaunchSpecInput);
    const check = checkSpec(result.spec);
    return {
      ...result,
      issues: [...check.errors, ...check.warnings.map((w) => ({ ...w, warning: true }))],
    };
  });

  app.get("/api/fleet/:launchId/join-spec", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "not found" });
    if (denyForeign(req, reply, launch)) return;
    try {
      const bundle = await fleet.joinBundle(launch);
      const base = JSON.parse(launch.spec_json) as LaunchSpec;
      // only the nodes' own providers: a shared headscale provider costs
      // the new pair nothing, and over-excluding shrinks the bid pool
      const colocatedProviders = [
        ...new Set(
          deps.db
            .listFleetComponents(launchId)
            .filter((c) => /^(val|sentry)-/.test(c.key) && c.state !== "closed")
            .map((c) => c.provider)
            .filter(Boolean),
        ),
      ];
      const result = joinSpecFromBundle(bundle, { base, colocatedProviders });
      nameFleetUniquely(deps.db, result.spec);
      const check = checkSpec(result.spec);
      return {
        ...result,
        issues: [...check.errors, ...check.warnings.map((w) => ({ ...w, warning: true }))],
      };
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });

  // abandon a stuck op (e.g. relaunch on a broken provider)
  app.post("/api/fleet/:launchId/ops/:opId/abort", async (req, reply) => {
    const { launchId, opId } = req.params as { launchId: string; opId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    try {
      const result = await fleet.requestAbortOp(launch, Number(opId));
      // the op's steps are gone, so nothing is left to pause on — but the
      // launch stays "paused" (the UI's launching view, with no failed step
      // to Retry) until a driver walks the remaining steps to "completed"
      drive(launchId, JSON.parse(launch.spec_json) as LaunchSpec);
      return { status: "aborted", ...result };
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });

  // manual bid selection, launch-made placement: name the bid the launch's
  // own re-place step should lease (the op-scoped twin is below)
  app.post("/api/fleet/:launchId/bid", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const { key, provider } = (req.body ?? {}) as { key?: string; provider?: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    if (!key || !provider) return reply.status(400).send({ error: "key and provider required" });
    const pick = deps.db.getBidPick(launchId, key);
    if (!pick?.offers_json) {
      return reply.status(409).send({ error: `${key} is not waiting for a bid to be picked` });
    }
    const offers = JSON.parse(pick.offers_json) as Array<{ provider: string }>;
    if (!offers.some((o) => o.provider === provider)) {
      return reply.status(409).send({ error: `${provider} did not bid on deployment ${pick.dseq}` });
    }
    deps.db.setBidPick(launchId, key, provider);
    drive(launchId, JSON.parse(launch.spec_json) as LaunchSpec);
    return { status: "bid-chosen", key, provider };
  });

  // manual bid selection: name the bid a parked relaunch should lease
  app.post("/api/fleet/:launchId/ops/:opId/bid", async (req, reply) => {
    const { launchId, opId } = req.params as { launchId: string; opId: string };
    const { provider } = (req.body ?? {}) as { provider?: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    if (!provider) return reply.status(400).send({ error: "provider required" });
    try {
      const { key } = fleet.chooseBid(launch, Number(opId), provider);
      // the lease step is parked as 'waiting'; driving re-runs it, and it
      // now finds the pick recorded on the op row
      drive(launchId, JSON.parse(launch.spec_json) as LaunchSpec);
      return { status: "bid-chosen", key, provider };
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });

  // wallet-global provider avoid/prefer lists (relaunch of ANY of the
  // owner's launches consults them). Scoped by the launch's owner, reached
  // via the fleet route the UI already uses.
  app.get("/api/fleet/:launchId/provider-prefs", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    return fleet.providerPrefs(launch.owner);
  });

  app.post("/api/fleet/:launchId/provider-prefs", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const { provider, kind, name } = req.body as {
      provider: string;
      kind: "avoid" | "prefer" | "none";
      name?: string;
    };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    if (!provider || !["avoid", "prefer", "none"].includes(kind)) {
      return reply.status(400).send({ error: "provider and kind (avoid|prefer|none) required" });
    }
    fleet.setProviderPref(launch.owner, provider, kind, name);
    return fleet.providerPrefs(launch.owner);
  });

  // change component domains / public endpoints after launch (retarget op):
  // updates the stored spec, then MsgUpdateDeployment + manifests re-point
  // the accept-domain ingress and the frontend's endpoint env
  app.post("/api/fleet/:launchId/domains", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    const body = (req.body ?? {}) as {
      explorer?: string;
      frontend?: string;
      api?: string;
      rpc?: string;
      explorerRoute?: string;
    };
    try {
      const opId = fleet.requestDomainUpdate(launch, body);
      // drive with the UPDATED spec — requestDomainUpdate just rewrote it
      drive(launchId, JSON.parse(deps.db.getLaunch(launchId)!.spec_json));
      return { status: "retarget-started", opId };
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });

  // add a service component to a running fleet (add-component op): enables
  // it in the stored spec, then renders, opens the sentries for it, deploys,
  // leases and health-gates it the way a relaunch places a component
  app.post("/api/fleet/:launchId/components", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    const body = (req.body ?? {}) as {
      key?: string;
      domain?: string;
      image?: string;
      paths?: RelayerPath[];
      settings?: Record<string, unknown>;
      manualBid?: boolean;
    };
    if (!body.key) return reply.status(400).send({ error: "key is required" });
    const gone = body.image ? await imageUnavailable(body.image) : null;
    if (gone) return reply.status(409).send({ error: gone });
    try {
      const opId = fleet.requestAddComponent(launch, body.key, {
        ...(body.domain ? { domain: body.domain } : {}),
        ...(body.image ? { image: body.image } : {}),
        ...(body.paths ? { paths: body.paths } : {}),
        ...(body.settings ? { settings: body.settings } : {}),
        ...(body.manualBid === true ? { manualBid: true } : {}),
      });
      // drive with the UPDATED spec — requestAddComponent just rewrote it
      drive(launchId, JSON.parse(deps.db.getLaunch(launchId)!.spec_json));
      return { status: "add-component-started", opId };
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });

  // the relayer's addresses per chain and the channels it opened (from its
  // last link); 404 when the fleet has never linked one
  app.get("/api/fleet/:launchId/relayer", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    const state = fleet.relayerState(launch);
    if (!state) return reply.status(404).send({ error: "no relayer linked in this fleet" });
    return state;
  });

  // everything the relayer settings editor starts from: the stored paths and
  // caps, what the last link opened, the sister fleets a path could lead to
  // (with their route), well-known chains, and a federation peer's policy
  app.get("/api/fleet/:launchId/relayer/settings", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    const spec = withDefaults(JSON.parse(launch.spec_json));
    const relayer = spec.topology.components.relayer;
    return {
      chainId: chainId(spec),
      // the launcher signs this chain's end of a federation peer itself
      founderHeld: founderAccount(spec) !== undefined,
      symbol: spec.token.displayDenom,
      decimals: spec.token.exponent,
      paths: relayer?.paths ?? [],
      maxBalance: relayer?.maxBalance ?? null,
      genesisBalance: relayer?.genesisBalance ?? null,
      state: fleet.relayerState(launch) ?? null,
      sisters: sisterFleets(deps.db, launchId, launch.owner),
      presets: CHAIN_PRESETS,
      peerPolicy: defaultPeerPolicySummary(),
    };
  });

  // probe a chain from its endpoints for the settings editor: chain id,
  // prefix, gas price, and whether it is a Spark Dream chain (x/federation)
  app.post("/api/relayer/detect", async (req, reply) => {
    const body = (req.body ?? {}) as { rpc?: string; lcd?: string };
    const isUrl = (u: unknown): u is string => typeof u === "string" && /^https?:\/\/\S+$/.test(u);
    if (!isUrl(body.rpc)) return reply.status(400).send({ error: "rpc (an http(s) URL) is required" });
    if (body.lcd !== undefined && body.lcd !== "" && !isUrl(body.lcd)) {
      return reply.status(400).send({ error: "lcd must be an http(s) URL" });
    }
    try {
      return await detectChain(deps.services.rpc, body.rpc, body.lcd || undefined);
    } catch (e) {
      return reply.status(422).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });

  // every relayer key with its live balance, its cap, what a top-up should
  // be, and how the browser's Keplr can send it (the funds panel)
  app.get("/api/fleet/:launchId/relayer/funds", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    return { funds: await fleet.relayerFunds(launch) };
  });

  // send a relayer key's balance on one chain (less the fee) back out: to
  // `to`, or the owner's own address on that chain
  app.post("/api/fleet/:launchId/relayer/withdraw", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    const body = (req.body ?? {}) as { chainId?: string; to?: string };
    if (!body.chainId) return reply.status(400).send({ error: "chainId is required" });
    try {
      return await fleet.withdrawRelayerFunds(launch, body.chainId, body.to);
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });

  // replace a running relayer's paths (relayer-paths op): add or drop a
  // chain it relays to; the relayer links to the new set
  app.post("/api/fleet/:launchId/relayer/paths", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    const body = (req.body ?? {}) as { paths?: RelayerPath[]; maxBalance?: string };
    if (!Array.isArray(body.paths)) return reply.status(400).send({ error: "paths (an array) is required" });
    if (body.maxBalance !== undefined && typeof body.maxBalance !== "string") {
      return reply.status(400).send({ error: "maxBalance must be a string of base units" });
    }
    try {
      const opId = fleet.requestRelayerPaths(
        launch,
        body.paths,
        body.maxBalance !== undefined ? { maxBalance: body.maxBalance } : {},
      );
      if (opId === undefined) return { status: "relayer-settings-saved" };
      // the op's steps are built from the spec just written
      drive(launchId, JSON.parse(deps.db.getLaunch(launchId)!.spec_json));
      return { status: "relayer-paths-started", opId };
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });

  // what the fleet card's add dialog offers, with estimates and steps
  app.get("/api/fleet/:launchId/add-options", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    return fleet.addOptions(launch);
  });

  // a second (third, ...) sentry for a running chain fleet (add-sentry op)
  app.post("/api/fleet/:launchId/add-sentry", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    const { size, manualBid } = (req.body ?? {}) as { size?: string; manualBid?: boolean };
    if (size !== undefined && size !== "small" && size !== "standard" && size !== "large") {
      return reply.status(400).send({ error: 'size must be "small", "standard" or "large"' });
    }
    try {
      const started = fleet.requestAddSentry(launch, { ...(size ? { size } : {}), ...(manualBid === true ? { manualBid: true } : {}) });
      drive(launchId, JSON.parse(deps.db.getLaunch(launchId)!.spec_json));
      return { status: "add-sentry-started", ...started };
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });

  // chain-data backups (data-backup.ts): back up now, schedule, restore in place
  app.post("/api/fleet/:launchId/data-backup", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    const { schedule, autoRestore, source } = (req.body ?? {}) as { schedule?: string; autoRestore?: boolean; source?: string | null };
    // a malformed request is the caller's (400); a refusal of a valid one is a conflict (409)
    if (schedule !== undefined && schedule !== "off" && schedule !== "daily" && schedule !== "weekly") {
      return reply.status(400).send({ error: 'schedule must be "off", "daily" or "weekly"' });
    }
    if (autoRestore !== undefined && typeof autoRestore !== "boolean") {
      return reply.status(400).send({ error: "autoRestore must be true or false" });
    }
    if (source !== undefined && source !== null && typeof source !== "string") {
      return reply.status(400).send({ error: "source must be a sentry key, or null for the automatic pick" });
    }
    try {
      if (schedule !== undefined || autoRestore !== undefined || source !== undefined) {
        if (schedule !== undefined) fleet.setDataBackupSchedule(launch, schedule);
        if (autoRestore !== undefined) fleet.setAutoRestore(launch, autoRestore);
        if (source !== undefined) fleet.setDataBackupSource(launch, source);
        return {
          schedule: fleet.dataBackupSchedule(launchId),
          autoRestore: autoRestoreEnabled(deps.db, launchId),
          source: deps.db.getSetting(`data-backup-source:${launchId}`),
        };
      }
      const started = fleet.requestDataBackup(launch);
      drive(launchId, JSON.parse(launch.spec_json));
      return { status: "data-backup-started", ...started };
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });
  /** Backup files a browser may fetch through the launcher, by ticket (in memory: a restart ends them). */
  const downloads = new Map<
    string,
    { launchId: string; bucket: "chain" | "mastodon"; key: string; file: string; expires: number }
  >();
  /** A ticket's address: the file through the launcher, which picks up where the bucket cuts a response short. */
  const saveUrl = (d: { launchId: string; bucket: "chain" | "mastodon"; key: string; file: string; expiresAt: string }): string => {
    for (const [t, old] of downloads) if (old.expires < Date.now()) downloads.delete(t);
    const ticket = randomBytes(24).toString("hex");
    downloads.set(ticket, { launchId: d.launchId, bucket: d.bucket, key: d.key, file: d.file, expires: Date.parse(d.expiresAt) });
    return `/api/download/${ticket}`;
  };
  app.get("/api/download/:ticket", async (req, reply) => {
    const d = downloads.get((req.params as { ticket: string }).ticket);
    const launch = d && d.expires > Date.now() ? deps.db.getLaunch(d.launchId) : undefined;
    if (!d || !launch) return reply.status(404).send({ error: "this download link has expired: ask for a new one in the backups dialog" });
    const storage = d.bucket === "chain" ? fleet.dataBackupBucket(launch) : fleet.mastodonBackupBucket(launch);
    if (!storage) return reply.status(409).send({ error: "the backup bucket is no longer set" });
    let size: number;
    try {
      size = await s3ObjectSize(storage, d.key);
    } catch (e) {
      return reply.status(502).send({ error: String(e instanceof Error ? e.message : e) });
    }
    const body = Readable.from(s3ObjectStream(storage, d.key, size));
    body.on("error", (e) => app.log.warn(`download of ${d.file}: ${String(e instanceof Error ? e.message : e)}`));
    return reply
      .type("application/octet-stream")
      .header("content-length", size)
      .header("content-disposition", `attachment; filename="${d.file}"`)
      .send(body);
  });
  app.get("/api/fleet/:launchId/data-backups/:name/download", async (req, reply) => {
    const { launchId, name } = req.params as { launchId: string; name: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    try {
      const { key, ...link } = fleet.dataBackupDownload(launch, name);
      return { ...link, saveUrl: saveUrl({ launchId, bucket: "chain", key, file: name, expiresAt: link.expiresAt }) };
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });
  app.delete("/api/fleet/:launchId/data-backups/:name", async (req, reply) => {
    const { launchId, name } = req.params as { launchId: string; name: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    try {
      await fleet.deleteDataBackup(launch, name);
      return { status: "deleted", name };
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });
  app.post("/api/fleet/:launchId/data-restore", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    const { key, name } = (req.body ?? {}) as { key?: string; name?: string };
    const component = deps.db.listFleetComponents(launchId).find((c) => c.key === key);
    if (!component || !name) return reply.status(400).send({ error: "key and name required" });
    try {
      const opId = fleet.requestDataRestore(launch, component, name);
      drive(launchId, JSON.parse(launch.spec_json));
      return { status: "data-restore-started", opId };
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });

  // Mastodon backups (mastodon-backup.ts): back up now, schedule, bucket,
  // restore in place
  app.post("/api/fleet/:launchId/mastodon-backup", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    const { schedule, autoRestore } = (req.body ?? {}) as { schedule?: string; autoRestore?: boolean };
    if (schedule !== undefined && schedule !== "off" && schedule !== "daily" && schedule !== "weekly") {
      return reply.status(400).send({ error: 'schedule must be "off", "daily" or "weekly"' });
    }
    if (autoRestore !== undefined && typeof autoRestore !== "boolean") {
      return reply.status(400).send({ error: "autoRestore must be true or false" });
    }
    try {
      if (schedule !== undefined || autoRestore !== undefined) {
        if (schedule !== undefined) fleet.setMastodonBackupSchedule(launch, schedule);
        if (autoRestore !== undefined) fleet.setMastodonAutoRestore(launch, autoRestore);
        return { schedule: fleet.mastodonBackupSchedule(launchId), autoRestore: mastodonAutoRestore(deps.db, launchId) };
      }
      const opId = fleet.requestMastodonBackup(launch);
      drive(launchId, JSON.parse(launch.spec_json));
      return { status: "mastodon-backup-started", opId };
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });
  // where the backups go: the S3 settings (a blank secret reuses one the
  // launcher holds for the access key), or { clear: true } for the default
  app.post("/api/fleet/:launchId/mastodon-backup/storage", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    const body = (req.body ?? {}) as {
      clear?: boolean;
      endpoint?: string;
      bucket?: string;
      region?: string;
      accessKeyId?: string;
      secret?: string;
      path?: string;
    };
    try {
      fleet.setMastodonBackupStorage(
        launch,
        body.clear
          ? null
          : {
              endpoint: body.endpoint ?? "",
              bucket: body.bucket ?? "",
              accessKeyId: body.accessKeyId ?? "",
              ...(body.region ? { region: body.region } : {}),
              ...(body.secret ? { secret: body.secret } : {}),
              ...(body.path ? { path: body.path } : {}),
            },
      );
      return { status: "saved" };
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });
  app.get("/api/fleet/:launchId/mastodon-backups/:name/download", async (req, reply) => {
    const { launchId, name } = req.params as { launchId: string; name: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    try {
      const links = fleet.mastodonBackupDownload(launch, name);
      return {
        ...links,
        files: links.files.map(({ key, ...f }) => ({
          ...f,
          saveUrl: saveUrl({ launchId, bucket: "mastodon", key, file: f.file, expiresAt: links.expiresAt }),
        })),
      };
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });
  app.delete("/api/fleet/:launchId/mastodon-backups/:name", async (req, reply) => {
    const { launchId, name } = req.params as { launchId: string; name: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    try {
      await fleet.deleteMastodonBackup(launch, name);
      return { status: "deleted", name };
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });
  app.post("/api/fleet/:launchId/mastodon-restore", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    const { name } = (req.body ?? {}) as { name?: string };
    if (!name) return reply.status(400).send({ error: "name required" });
    try {
      const opId = fleet.requestMastodonRestore(launch, name);
      drive(launchId, JSON.parse(launch.spec_json));
      return { status: "mastodon-restore-started", opId };
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });

  // Cloudflare token for DNS updates after a move (dns.ts). Launcher-wide;
  // the token itself is never sent back.
  // what the token reached when it was saved: zones, and whether it may
  // edit origin rules (the sentry's public API/RPC ports)
  const dnsReach = (): { zones: string[]; originRules: boolean } => {
    const raw = deps.db.getSetting("cloudflare-zones");
    const parsed = raw ? (JSON.parse(raw) as string[] | { zones: string[]; originRules: boolean }) : [];
    return Array.isArray(parsed) ? { zones: parsed, originRules: false } : parsed;
  };
  app.get("/api/dns", async () => {
    const set = cloudflareToken(deps.workRoot) !== null;
    return { cloudflare: set, ...(set ? dnsReach() : { zones: [], originRules: false }) };
  });
  app.post("/api/dns", async (req, reply) => {
    const { token } = (req.body ?? {}) as { token?: string | null };
    if (!token) {
      setCloudflareToken(deps.workRoot, null);
      deps.db.deleteSetting("cloudflare-zones");
      return { cloudflare: false, zones: [], originRules: false };
    }
    const checked = await new CloudflareDns(() => token).check(token.trim());
    if (!checked.ok) return reply.status(400).send({ error: checked.reason });
    setCloudflareToken(deps.workRoot, token);
    const reach = { zones: checked.zones, originRules: checked.originRules };
    deps.db.setSetting("cloudflare-zones", JSON.stringify(reach));
    return { cloudflare: true, ...reach };
  });

  // unattended recovery (unattended.ts): the wallet's grant to the
  // launcher's key, its settings, and each fleet's auto-recovery policy
  app.get("/api/unattended", async (req, reply) => {
    const owner = requestOwner(req, (req.query as { owner?: string }).owner);
    if (!owner) return reply.status(400).send({ error: "owner required" });
    return fleet.unattendedStatus(owner);
  });
  app.get("/api/unattended/msgs", async (req, reply) => {
    const q = req.query as { owner?: string; kind?: string; days?: string; feeLimit?: string };
    const owner = requestOwner(req, q.owner);
    if (!owner) return reply.status(400).send({ error: "owner required" });
    try {
      return {
        msgs: await fleet.unattendedMsgs(
          owner,
          q.kind === "revoke" ? "revoke" : "grant",
          q.days ? Number(q.days) : undefined,
          q.feeLimit ? { denom: UNATTENDED_FEE_DENOM, amount: q.feeLimit } : undefined,
        ),
      };
    } catch (e) {
      return reply.status(400).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });
  app.post("/api/unattended/settings", async (req, reply) => {
    const body = (req.body ?? {}) as { owner?: string; enabled?: boolean; dailyCap?: string };
    const owner = requestOwner(req, body.owner);
    if (!owner) return reply.status(400).send({ error: "owner required" });
    try {
      return setUnattendedSettings(deps.db, owner, {
        ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
        ...(body.dailyCap !== undefined ? { dailyCap: { denom: "uact", amount: String(body.dailyCap) } } : {}),
      });
    } catch (e) {
      return reply.status(400).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });
  app.post("/api/fleet/:launchId/auto-recover", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    const body = (req.body ?? {}) as Partial<Record<"enabled" | "validators" | "sentries" | "headscale" | "services", boolean>>;
    const clean = Object.fromEntries(
      Object.entries(body).filter(([k, v]) => ["enabled", "validators", "sentries", "headscale", "services"].includes(k) && typeof v === "boolean"),
    );
    return fleet.setAutoRecoverPolicy(launch, clean);
  });

  // alert channels for incidents (incidents.ts): ntfy and/or a webhook.
  // Launcher-wide, like the rest of the System panel.
  app.get("/api/alerts", async () => publicAlertSettings(deps.db));
  app.post("/api/alerts", async (req, reply) => {
    try {
      setAlertSettings(deps.db, (req.body ?? {}) as AlertSettings);
      return publicAlertSettings(deps.db);
    } catch (e) {
      return reply.status(400).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });
  app.post("/api/alerts/test", async () => ({ failures: await fleet.testAlert() }));

  // headscale backup on a running fleet (mesh-backup op, §5 "Headscale
  // backup"): the storage settings of another fleet of this wallet prefill
  // the form (never its secret, which a blank field reuses server-side)
  app.get("/api/fleet/:launchId/mesh-backup", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    return { known: fleet.knownBackupStorage(launch.owner) };
  });
  app.post("/api/fleet/:launchId/mesh-backup", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    const body = (req.body ?? {}) as {
      endpoint?: string;
      bucket?: string;
      region?: string;
      accessKeyId?: string;
      secret?: string;
      path?: string;
    };
    try {
      const opId = fleet.requestMeshBackup(launch, {
        endpoint: body.endpoint ?? "",
        bucket: body.bucket ?? "",
        accessKeyId: body.accessKeyId ?? "",
        ...(body.region ? { region: body.region } : {}),
        ...(body.secret ? { secret: body.secret } : {}),
        ...(body.path ? { path: body.path } : {}),
      });
      drive(launchId, JSON.parse(deps.db.getLaunch(launchId)!.spec_json));
      return { status: "mesh-backup-started", opId };
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });

  // correct a chain fleet's minimum gas price (gas-price op): the spec, the
  // relaunch bundles and every live node's app.toml
  app.post("/api/fleet/:launchId/gas-price", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    const body = (req.body ?? {}) as { minGasPrice?: unknown };
    if (typeof body.minGasPrice !== "string") {
      return reply.status(400).send({ error: "minGasPrice (a decimal string, per gas unit) is required" });
    }
    try {
      const opId = fleet.requestGasPrice(launch, body.minGasPrice);
      drive(launchId, JSON.parse(deps.db.getLaunch(launchId)!.spec_json));
      return { status: "gas-price-started", opId };
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });

  // re-link the relayer (relink op): after anything that wiped IBC state on
  // either end — a chain reset here or on a counterparty fleet
  app.post("/api/fleet/:launchId/relink", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    try {
      const opId = fleet.requestRelink(launch);
      drive(launchId, JSON.parse(launch.spec_json));
      return { status: "relink-started", opId };
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });

  // rotate the daemons' session keys now (sessions op): the fleet panel's
  // "rotate" button, e.g. after a provider incident. Renewal is otherwise
  // automatic (the monitor's sessionsDue).
  app.post("/api/fleet/:launchId/sessions/rotate", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    const body = (req.body ?? {}) as { role?: unknown };
    if (body.role !== undefined && !["verifier", "bridge", "scanner", "battle"].includes(String(body.role))) {
      return reply.status(400).send({ error: "role must be verifier, bridge, scanner or battle" });
    }
    try {
      const roles = body.role
        ? [body.role as SessionRole]
        : sessionRoles(withDefaults(JSON.parse(launch.spec_json)));
      if (roles.length === 0) throw new Error("this fleet runs no daemon with a session key");
      const opId = fleet.requestSessions(launch, roles);
      drive(launchId, JSON.parse(launch.spec_json));
      return { status: "rotation-started", opId };
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });

  // wipe the chain and restart from a rebuilt genesis on the same
  // deployments (reset-chain op, for state-breaking upgrades): the posted
  // spec replaces the stored one — accounts/members/chainParams/token
  // changes take effect and the keyring is rebuilt; the chain-id does not
  // move, so the op stops for signer state to be cleared before the restart
  app.post("/api/fleet/:launchId/reset-chain", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    const body = (req.body ?? {}) as { spec?: unknown };
    // a reset onto a new chain image swaps every node to it
    const resetImage = (body.spec as { images?: { sparkdreamd?: unknown } } | undefined)?.images?.sparkdreamd;
    if (typeof resetImage === "string" && resetImage !== (JSON.parse(launch.spec_json) as LaunchSpec).images.sparkdreamd) {
      const gone = await imageUnavailable(resetImage);
      if (gone) return reply.status(409).send({ error: gone });
    }
    try {
      const opId = fleet.requestChainReset(launch, body.spec ?? JSON.parse(launch.spec_json));
      // drive with the UPDATED spec — requestChainReset just rewrote it
      drive(launchId, JSON.parse(deps.db.getLaunch(launchId)!.spec_json));
      return { status: "reset-started", opId };
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });

  // named accounts (generate-keys): addresses openly; the mnemonic reveal is
  // a separate per-account call so seeds never ride the list response
  app.get("/api/fleet/:launchId/accounts", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    try {
      return { accounts: fleet.accounts(launch) };
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });

  app.get("/api/fleet/:launchId/accounts/:name/mnemonic", async (req, reply) => {
    const { launchId, name } = req.params as { launchId: string; name: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    try {
      return { mnemonic: fleet.mnemonic(launch, name) };
    } catch (e) {
      return reply.status(404).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });

  // shut down the whole fleet: batched closes through the signing loop
  app.post("/api/fleet/:launchId/shutdown", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    try {
      return await fleet.requestShutdown(launch);
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });

  // fleet bundle export (§5): age-encrypted with the launch's recipient —
  // the user's stashed identity decrypts it
  app.get("/api/fleet/:launchId/bundle", async (req, reply) => {
    const { launchId } = req.params as { launchId: string };
    const launch = deps.db.getLaunch(launchId);
    if (!launch) return reply.status(404).send({ error: "launch not found" });
    if (denyForeign(req, reply, launch)) return;
    const file = await fleet.exportBundle(launch);
    return reply
      .type("application/octet-stream")
      .header("content-disposition", `attachment; filename="fleet-${launchId.slice(0, 8)}.tar.age"`)
      .send(fs.createReadStream(file));
  });

  // guided tmkms signer setup (M7, §5 step 19): everything the local
  // signer machine needs, per validator
  app.get("/api/launches/:id/tmkms", async (req, reply) => {
    const { id } = req.params as { id: string };
    const launch = deps.db.getLaunch(id);
    if (!launch) return reply.status(404).send({ error: "not found" });
    if (denyForeign(req, reply, launch)) return;
    const spec = withDefaults(JSON.parse(launch.spec_json));
    if (spec.security.keyMode !== "tmkms") {
      return reply.status(400).send({ error: "launch is not in tmkms mode" });
    }
    const mesh = deps.db.stepOutput<{ ips: Record<string, string> }>(id, "await-mesh");
    const preauth = deps.db.stepOutput<{ home: string }>(id, "configure-headscale");
    const dirs = launchDirs(deps.workRoot, id);
    return buildTmkmsSetup({
      spec,
      // join-aware: a joined validator signs for the LIVE chain's id
      chainId: chainId(spec),
      meshIps: mesh?.ips,
      homePreauthKey: preauth?.home,
      nodeDir: dirs.node,
    });
  });

  // launcher-managed tmkms signer (local-signer.ts): the signer runs on
  // this machine, so the launcher repoints and restarts it instead of
  // pausing for the operator. Adopt moves the running tmkms process under a
  // systemd user unit; release forgets the binding (the unit keeps running).
  app.get("/api/launches/:id/tmkms/local", async (req, reply) => {
    const { id } = req.params as { id: string };
    const launch = deps.db.getLaunch(id);
    if (!launch) return reply.status(404).send({ error: "not found" });
    if (denyForeign(req, reply, launch)) return;
    return fleet.localSignerView(launch);
  });
  app.post("/api/launches/:id/tmkms/local/:action", async (req, reply) => {
    const { id, action } = req.params as { id: string; action: string };
    const { key, remote } = (req.body ?? {}) as { key?: string; remote?: string };
    const launch = deps.db.getLaunch(id);
    if (!launch) return reply.status(404).send({ error: "not found" });
    if (denyForeign(req, reply, launch)) return;
    if (!key) return reply.status(400).send({ error: "key required" });
    try {
      if (action === "adopt") return { binding: await fleet.adoptLocalSigner(launch, key, remote) };
      if (action === "release") {
        fleet.releaseLocalSigner(launch, key);
        return { released: key };
      }
      return reply.status(404).send({ error: `unknown action ${action}` });
    } catch (e) {
      return reply.status(409).send({ error: String(e instanceof Error ? e.message : e) });
    }
  });

  // live signer status for the guided tmkms setup (§5 step 19): whether an
  // external machine has joined the mesh, and per validator whether a signer
  // holds a privval session right now (the same probe the await-signer gate
  // uses). Polled by the setup panel; every probe failure reports as
  // unknown/null rather than failing the whole status call.
  app.get("/api/launches/:id/tmkms/status", async (req, reply) => {
    const { id } = req.params as { id: string };
    const launch = deps.db.getLaunch(id);
    if (!launch) return reply.status(404).send({ error: "not found" });
    if (denyForeign(req, reply, launch)) return;
    const spec = withDefaults(JSON.parse(launch.spec_json));
    if (spec.security.keyMode !== "tmkms") {
      return reply.status(400).send({ error: "launch is not in tmkms mode" });
    }
    const dirs = launchDirs(deps.workRoot, id);
    const mtls = {
      certPem: fs.readFileSync(path.join(dirs.secrets, "akash-cert.pem"), "utf8"),
      keyPem: readSecretFile(path.join(dirs.secrets, "akash-cert-key.pem")),
    };

    // external machines on the mesh: headscale nodes whose name is not one
    // of the fleet's components (the tmkms host, the operator's laptop, ...)
    const fleetKeys = new Set([
      ...nodes(spec).map((n) => n.key),
      ...serviceComponents(spec).map((c) => c.key),
    ]);
    const externalNodes: { name: string; ip: string; online: boolean }[] = [];
    const hs = deps.db.stepOutput<HeadscaleOutput>(id, "deploy-headscale");
    if (hs) {
      try {
        const res = await deps.services.provider.shellExec(
          mtls,
          hs.hostUri,
          hs.dseq,
          hs.gseq,
          hs.oseq,
          "headscale",
          ["sh", "-c", "headscale nodes list --output json"],
        );
        const list = JSON.parse(res.stdout.trim() || "[]") as Array<Record<string, any>>;
        for (const n of list) {
          const name: string = n.givenName ?? n.name ?? "";
          if (!name || fleetKeys.has(name)) continue;
          externalNodes.push({
            name,
            ip: n.ipAddresses?.[0] ?? n.ip_addresses?.[0] ?? "",
            online: Boolean(n.online ?? n.is_online ?? false),
          });
        }
      } catch {
        // headscale unreachable: report none rather than fail the status call
      }
    }

    // per-validator signer probe (same check the await-signer gate runs)
    const mesh = deps.db.stepOutput<{ ips: Record<string, string> }>(id, "await-mesh");
    const sshEps = deps.db.stepOutput<SshEndpoints>(id, "send-manifests");
    const plan = deps.db.stepOutput<DeploymentPlan>(id, "create-deployments");
    const assigns = deps.db.stepOutput<Assignments>(id, "collect-bids");
    const keys = deps.db.stepOutput<GenerateKeysOutput>(id, "generate-keys");
    // RPC for the slashing reads below, via any active sentry. Cached: the
    // lease-status lookup is a provider round trip per poll otherwise.
    const chainRpc = async (): Promise<string | null> => {
      const hit = chainRpcCache.get(id);
      if (hit && Date.now() - hit.at < SLOW_PROBE_CACHE_MS) return hit.url;
      let url: string | null = null;
      try {
        const sentry = (deps.db.listFleetComponents(id) as FleetComponentRow[]).find(
          (c) => c.key.startsWith("sentry-") && c.state === "active",
        );
        if (sentry) {
          const status = await deps.services.provider.leaseStatus(mtls, sentry.host_uri, sentry.dseq, 1, 1);
          const rpcEp = extractForwardedPort(status, 26657);
          url = `http://${rpcEp.host}:${rpcEp.port}`;
        }
      } catch {
        url = null;
      }
      chainRpcCache.set(id, { at: Date.now(), url });
      return url;
    };
    const validators: {
      key: string;
      tailnetIp: string | null;
      signerConnected: boolean | null;
      expectedPubkey: string | null;
      pubkeyMatches: boolean | null;
      signerPeers: SignerPeerInfo[] | null;
      signerRelayMs: number | null;
      missedBlocks: number | null;
      indexOffset: number | null;
    }[] = [];
    for (let v = 0; v < spec.topology.validators.count; v++) {
      const key = `val-${v}`;
      let connected: boolean | null = null;
      let pubkeyMatches: boolean | null = null;
      let signerPeers: SignerPeerInfo[] | null = null;
      let signerRelayMs: number | null = null;
      let missedBlocks: number | null = null;
      let indexOffset: number | null = null;
      const expectedPubkey = spec.topology.validators.consensusPubkeys?.[v] ?? null;
      const ep = sshEps?.perNode[key];
      if (ep) {
        try {
          const entry = plan?.perNode[key];
          const a = assigns?.perNode[key];
          const target: SshTarget = {
            host: ep.host,
            port: ep.port,
            user: "root",
            privateKeyPem: toSsh2CompatiblePrivateKey(
              readSecretFile(path.join(dirs.secrets, "ssh_ed25519.pem")),
            ),
            ...(a && entry
              ? {
                  shellFallback: {
                    creds: { certPem: mtls.certPem, keyPem: mtls.keyPem },
                    hostUri: a.hostUri,
                    dseq: entry.dseq,
                    gseq: a.gseq,
                    oseq: a.oseq,
                    service: "sparkdreamd",
                  },
                }
              : {}),
          };
          const probe = await deps.services.ssh.exec(target, SIGNER_CONNECTED_PROBE);
          connected = probeSaysConnected(probe.stdout);
          // pinned key: the connected signer must hold it. Only probed on a
          // live session (validator_info comes from the signer); an
          // unparseable answer is unknown, never a mismatch
          if (connected && expectedPubkey) {
            const status = await deps.services.ssh.exec(target, VALIDATOR_STATUS_PROBE);
            const signerKey = statusConsensusPubkey(status.stdout);
            pubkeyMatches = signerKey === null ? null : signerKey === expectedPubkey;
          }
          // signer path, read from the validator's side only: its tailscaled
          // knows the session (relayed? traffic?) and netcheck measures the
          // validator↔relay leg. Nothing probes the signer machine, whose
          // firewall drops inbound by design (the validator cannot ping it).
          const tsStatus = await deps.services.ssh.exec(target, TAILSCALE_STATUS_PROBE);
          signerPeers = parseSignerPeers(tsStatus.stdout, spec.network.name);
          const ncKey = `${id}:${key}`;
          const ncHit = netcheckCache.get(ncKey);
          let netcheck: NetcheckInfo | null;
          if (ncHit && Date.now() - ncHit.at < SLOW_PROBE_CACHE_MS) {
            netcheck = ncHit.info;
          } else {
            try {
              const res = await deps.services.ssh.exec(target, TAILSCALE_NETCHECK_PROBE);
              const info = parseNetcheck(res.stdout);
              netcheck = info.regions.length > 0 ? info : null;
            } catch {
              netcheck = null;
            }
            netcheckCache.set(ncKey, { at: Date.now(), info: netcheck });
          }
          signerRelayMs = relayLatencyMs(netcheck, signerPeers?.[0]?.relay ?? null);
        } catch {
          connected = null; // node unreachable: report unknown, not false
        }
      }
      // signing truth from the chain (slashing counters): needs nothing from
      // the signer machine or the validator, and for a stalled signer it is
      // the difference between "connected" and "connected but signing nothing"
      const signingPubkey = expectedPubkey ?? keys?.consensusPubkeys?.[key] ?? null;
      if (signingPubkey) {
        try {
          const rpc = await chainRpc();
          if (rpc) {
            const out = await queryJson(
              [
                "query",
                "slashing",
                "signing-info",
                JSON.stringify({ "@type": "/cosmos.crypto.ed25519.PubKey", key: signingPubkey }),
              ],
              rpc,
            );
            const info = out.val_signing_info ?? out;
            missedBlocks = Number(info.missed_blocks_counter ?? 0);
            indexOffset = Number(info.index_offset ?? 0);
          }
        } catch {
          missedBlocks = null; // chain not queryable: unknown, not zero
          indexOffset = null;
        }
      }
      validators.push({
        key,
        tailnetIp: mesh?.ips?.[key] ?? null,
        signerConnected: connected,
        expectedPubkey,
        pubkeyMatches,
        signerPeers,
        signerRelayMs,
        missedBlocks,
        indexOffset,
      });
    }
    return { externalNodes, validators };
  });

  // --- full launcher backup (machine migration) ---
  // Both routes sit behind the bearer preHandler like everything else, but
  // note the export crosses owner boundaries: any allowlisted operator gets
  // every launch's secrets. There is no admin tier; allowlisted operators
  // are trusted.

  // POST (not GET) keeps the passphrase out of URLs and access logs
  app.post("/api/backup/export", async (req, reply) => {
    const { passphrase } = (req.body ?? {}) as { passphrase?: string };
    if (!passphrase) return reply.status(400).send({ error: "passphrase required" });
    const file = await backup.exportBackup(passphrase);
    const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
    const stream = fs.createReadStream(file);
    stream.on("close", () => fs.rmSync(file, { force: true }));
    return reply
      .type("application/octet-stream")
      .header("content-disposition", `attachment; filename="launcher-backup-${stamp}.tar.gz.enc"`)
      .send(stream);
  });

  // body is the encrypted archive; passphrase travels in a header so the
  // octet-stream body stays raw
  app.post(
    "/api/backup/import",
    { bodyLimit: 512 * 1024 * 1024 },
    async (req, reply) => {
      const passphrase = String(req.headers["x-backup-passphrase"] ?? "");
      if (!passphrase) return reply.status(400).send({ error: "passphrase required" });
      const tmp = fs.mkdtempSync(`${deps.workRoot}/backup-upload-`);
      try {
        const archive = `${tmp}/backup.tar.gz.enc`;
        fs.writeFileSync(archive, req.body as Buffer);
        return await backup.importBackup(archive, passphrase);
      } catch (e) {
        const status = e instanceof BackupError ? 400 : 500;
        return reply.status(status).send({ error: String(e instanceof Error ? e.message : e) });
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  // bundle import: body is the DECRYPTED tarball (`age -d bundle.tar.age`)
  app.post(
    "/api/fleet/import",
    { bodyLimit: 256 * 1024 * 1024 },
    async (req, reply) => {
      const tmp = fs.mkdtempSync(`${deps.workRoot}/import-`);
      try {
        const tarPath = `${tmp}/bundle.tar.gz`;
        fs.writeFileSync(tarPath, req.body as Buffer);
        const { execFileSync } = await import("node:child_process");
        execFileSync("tar", ["xzf", tarPath, "-C", tmp]);
        const { launchId } = fleet.importBundle(tmp);
        return { launchId };
      } catch (e) {
        return reply.status(400).send({ error: String(e) });
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  // --- gentx signing loop (§5 step 3b: external operators, NEW-chain
  //     offline signatures — verified in build-genesis, never broadcast) ---

  app.get("/api/launches/:id/pending-gentx", async (req, reply) => {
    const { id } = req.params as { id: string };
    const launch = deps.db.getLaunch(id);
    if (!launch) return reply.status(404).send({ error: "not found" });
    if (denyForeign(req, reply, launch)) return;
    const pending = deps.db.nextPendingGentx(id);
    if (!pending) return reply.status(204).send();
    const signDoc = JSON.parse(pending.sign_doc_json);
    // offline signing (airgapped operator keys): the same doc as an
    // unsigned tx file plus the exact command that signs it
    return {
      valIndex: pending.val_index,
      address: pending.address,
      signDoc,
      unsignedTx: JSON.parse(unsignedTxJsonFromSignDoc(signDoc)),
      signCommand:
        `sparkdreamd tx sign unsigned-tx.json --offline --from <key-name> ` +
        `--chain-id ${signDoc.chain_id} --account-number ${signDoc.account_number} ` +
        `--sequence ${signDoc.sequence} --sign-mode amino-json --output-document signed-tx.json`,
    };
  });

  app.post("/api/launches/:id/gentx-result", async (req, reply) => {
    const { id } = req.params as { id: string };
    // response: a wallet's AminoSignResponse (browser path). signedTx: a
    // pasted `tx sign --offline` output (airgapped path) — converted here
    // into the same response shape; build-genesis verifies either.
    const { valIndex, response, signedTx } = req.body as {
      valIndex: number;
      response?: unknown;
      signedTx?: unknown;
    };
    const launch = deps.db.getLaunch(id);
    if (!launch) return reply.status(404).send({ error: "not found" });
    if (denyForeign(req, reply, launch)) return;
    const pending = deps.db.getPendingGentx(id, valIndex);
    if (!pending || pending.status !== "pending") {
      return reply.status(409).send({ error: "no pending gentx for that validator" });
    }
    let stored = response;
    if (stored === undefined) {
      if (signedTx === undefined) {
        return reply.status(400).send({ error: "provide response (wallet) or signedTx (offline)" });
      }
      try {
        stored = gentxResponseFromSignedTx(signedTx, JSON.parse(pending.sign_doc_json));
      } catch (e) {
        return reply.status(400).send({ error: String(e instanceof Error ? e.message : e) });
      }
    }
    deps.db.setGentxSigned(id, valIndex, JSON.stringify(stored));
    // build-genesis verifies the signature on resume; a bad one re-pauses
    return { status: drive(id, JSON.parse(launch.spec_json)) };
  });

  return app;
}
