import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { chainId, headscaleDomain, isServicesFleet, nodes, resolveTopology, serviceComponents, tunnelPort, type NodeRef } from "@sparkdream/launch-spec";
import { ensureSession } from "../sessions.js";
import { AwaitUser, RerunFrom, type StepCtx, type StepDef } from "../engine.js";
import { replaceRerunSteps } from "../services-steps.js";
import { TypeUrl } from "@sparkdream/akash-tx";
import { updateDeploymentMsgs } from "../akash/update.js";
import { linkPeersStep, linkRelayerStep } from "./relayer-link.js";
import { configureMastodonStep, linkStandaloneBridge } from "./mastodon.js";
import { configureBattleStep } from "./battle.js";
import { configureScannerStep } from "./scanner.js";
import { configureVerifierStep } from "./verifier.js";
import { descriptorFor } from "../components/index.js";
import { useNtfyForAlerts } from "../components/ntfy.js";
import { isManifestVersionRejected } from "../akash/client.js";
import { placeholder, type GenerateKeysOutput } from "./phase-a.js";
import { originInstruction, pointDns, pointOrigins, publicEndpointRecords } from "../dns-steps.js";
import { extractForwardedPort, loadCert, nodeRpcUrl, nodeTarget, type Assignments, type DeploymentPlan, type PreauthKeys, type SshEndpoints } from "./phase-bcd.js";
import type { SshTarget } from "../services.js";
import { NODE_HOME, rpcUrl, socatTunnelCmd, START_NODE_CMD, VAL_PEER_TUNNEL_PORT, WITNESS_RPC_PORT } from "../node-ops.js";
import { buildTmkmsSetup, SIGNER_CONNECTED_PROBE, VALIDATOR_STATUS_PROBE, probeSaysConnected, statusConsensusPubkey } from "../tmkms.js";
import { phaseGSteps } from "./phase-g.js";
import { resolveStateSyncTrust } from "./join.js";
import { repointSigner, signerDepsOf, tryManaged } from "../local-signer.js";

const UPLOAD_MARKER = `${NODE_HOME}/.node-data-uploaded`;

// --- Phase E ---

export const uploadNodeDataStep: StepDef = {
  name: "upload-node-data",
  async run(ctx) {
    const ssh = ctx.output<SshEndpoints>("send-manifests");
    for (const node of nodes(ctx.spec)) {
      const target = nodeTarget(ctx, node.key);
      const marker = await ctx.services.ssh.exec(target, `test -f ${UPLOAD_MARKER} && echo yes || echo no`);
      if (marker.stdout.trim() === "yes") continue; // idempotent (§5 step 16)
      const bundle = path.join(ctx.dirs.bundles, `${node.key}.tgz`);
      await ctx.services.ssh.upload(target, bundle, "/tmp/node-data.tgz");
      await ctx.services.ssh.exec(
        target,
        `mkdir -p ${NODE_HOME} && tar xzf /tmp/node-data.tgz -C ${NODE_HOME}` +
          `${externalAddressSed(ssh?.p2p?.[node.key])} && touch ${UPLOAD_MARKER}`,
      );
    }
    return { uploaded: nodes(ctx.spec).map((n) => n.key) };
  },
};

/**
 * advertise-peers (§5 "Public peering & the join bundle"): stamp the
 * sentry's provider-forwarded 26656 into external_address so PEX gossips a
 * reachable peer string instead of the container-internal address. Rides
 * the node-data extraction command so the marker file still gates both.
 */
export function externalAddressSed(ep: { host: string; port: number } | undefined): string {
  if (!ep) return "";
  return ` && sed -i 's|^external_address = .*|external_address = "${ep.host}:${ep.port}"|' ${NODE_HOME}/config/config.toml`;
}

export interface MeshTable {
  /** node key → tailnet IPv4. */
  ips: Record<string, string>;
}

const MESH_SOCK = `${NODE_HOME}/tailscale/tailscaled.sock`;

/** A node's assigned tailnet IPv4, or undefined if it has not joined yet.
 *  An unreachable node is "not joined", not an error — the deployment check
 *  below decides whether that is worth waiting out. */
async function meshTailnetIp(ctx: StepCtx, target: SshTarget): Promise<string | undefined> {
  const res = await ctx.services.ssh
    .exec(target, `tailscale --socket=${MESH_SOCK} ip -4 2>/dev/null || true`)
    .catch(() => ({ stdout: "" }));
  const ip = res.stdout.trim().split("\n")[0];
  return ip && /^100\./.test(ip) ? ip : undefined;
}

/**
 * Bypass a black-holed IPv6 path to headscale (§ mesh join). Akash providers
 * routinely give a container an IPv6 stack with no working IPv6 route;
 * headscale sits behind Cloudflare, which advertises AAAA records, so the
 * control client tries IPv6 first and the connection hangs on a dead route —
 * `tailscale up` never completes and the node never joins. Pinning the
 * headscale domain to its IPv4 in /etc/hosts makes the resolver return no
 * AAAA at all (both musl and glibc consult /etc/hosts before DNS and use its
 * entries exclusively for a matched name), so the control connection only
 * ever tries IPv4. Then re-run `tailscale up` to retry the join. Best-effort:
 * a failure here just falls through to the reachability diagnosis.
 */
async function pinHeadscaleIpv4AndRejoin(
  ctx: StepCtx,
  node: NodeRef,
  target: SshTarget,
  domain: string,
  authkey: string | undefined,
): Promise<string> {
  const resolved = await ctx.services.ssh.exec(
    target,
    `nslookup ${domain} 2>/dev/null | awk '/^Address: [0-9]+\\.[0-9]+\\.[0-9]+\\.[0-9]+/{print $2; exit}'`,
  );
  const ipv4 = resolved.stdout.trim().split("\n")[0];
  if (!ipv4 || !/^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/.test(ipv4)) {
    return `could not resolve an IPv4 address for ${domain} from this node`;
  }
  await ctx.services.ssh.exec(
    target,
    `grep -qF ' ${domain}' /etc/hosts || echo '${ipv4} ${domain}' >> /etc/hosts`,
  );
  if (authkey) {
    // timeout-guarded: a pinned-IPv4 up completes in seconds, but never let a
    // wedged up hang the launch
    await ctx.services.ssh.exec(
      target,
      `timeout 90 tailscale --socket=${MESH_SOCK} up --auth-key=${authkey} ` +
        `--login-server=https://${domain} --hostname=${node.key} --accept-dns=false --reset ` +
        `>/dev/null 2>&1 || true`,
    );
  }
  return `pinned ${domain}→${ipv4} in /etc/hosts and re-ran tailscale up (bypassing a likely IPv6 black hole)`;
}

/** Is headscale reachable from this node at all — the difference between an
 *  IPv6 black hole (IPv4 works) and provider egress filtering (nothing works). */
async function headscaleReachable(ctx: StepCtx, target: SshTarget, domain: string): Promise<boolean> {
  const res = await ctx.services.ssh
    .exec(
      target,
      `wget --no-check-certificate -q -O /dev/null -T 10 https://${domain}/health && echo REACH_OK || echo REACH_FAIL`,
    )
    .catch(() => ({ stdout: "REACH_FAIL" }));
  return res.stdout.includes("REACH_OK");
}

export const awaitMeshStep: StepDef = {
  name: "await-mesh",
  async run(ctx): Promise<MeshTable> {
    const ips: Record<string, string> = {};
    const domain = headscaleDomain(ctx.spec);
    const preauth = ctx.output<PreauthKeys>("configure-headscale");
    const plan = ctx.output<DeploymentPlan>("create-deployments");
    const addr = ctx.db.getLaunch(ctx.launchId)?.owner ?? "";
    const maxAttempts = 30;
    // ~20s of no-join before assuming the IPv6-black-hole path and pinning IPv4
    const remediateAfter = 4;
    for (const node of nodes(ctx.spec)) {
      const target = nodeTarget(ctx, node.key);
      let remediated = false;
      let ip: string | undefined;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        ip = await meshTailnetIp(ctx, target);
        if (ip) break;
        // A node whose deployment is closed can never join — polling it for
        // the full budget wastes minutes and, worse, holds the launch driver
        // so a relaunch the user just requested cannot start (drive() is a
        // no-op while a run is in flight). Bail out immediately and say what
        // to do. Only positive evidence counts; an LCD hiccup keeps waiting.
        const dseq = plan?.perNode[node.key]?.dseq;
        if (dseq && addr) {
          const info = await ctx.services.api.deploymentInfo(addr, dseq).catch(() => undefined);
          if (info && info.state !== "active") {
            throw new AwaitUser(
              "await-mesh",
              `${node.key}'s deployment (dseq ${dseq}) is closed, so it can never join the mesh. ` +
                `Use relaunch on ${node.key} to re-place it on another provider, then resume.`,
            );
          }
        }
        if (!remediated && attempt >= remediateAfter) {
          remediated = true;
          const note = await pinHeadscaleIpv4AndRejoin(
            ctx,
            node,
            target,
            domain,
            preauth?.perNode[node.key],
          ).catch((e) => `IPv4 pin failed: ${String(e).slice(0, 120)}`);
          ctx.log(`${node.key}: not on the mesh yet — ${note}`);
        }
        await ctx.services.sleep(5000);
      }
      if (!ip) {
        // Name the culprit instead of timing out blindly. The decisive
        // question is whether headscale is unreachable for EVERYONE or just
        // for this node: probe it from the node AND from the launcher.
        // Getting that backwards costs hours — a headscale whose public
        // endpoint was down once sent us re-placing a blameless sentry
        // across three providers.
        const fromNode = await headscaleReachable(ctx, target, domain);
        const fromLauncher = await ctx.services.rpc
          .httpOk(`https://${domain}/health`)
          .catch(() => false);
        if (!fromLauncher) {
          throw new AwaitUser(
            "await-mesh",
            `${node.key} cannot join the mesh because headscale at ${domain} is not answering ` +
              `from anywhere — the launcher cannot reach it either. No node can register until ` +
              `it does: check the domain's DNS/Cloudflare and that the headscale deployment is ` +
              `serving, then resume. (This is not a problem with ${node.key} or its provider.)`,
          );
        }
        throw new Error(
          fromNode
            ? `${node.key} never joined the mesh, though headscale at ${domain} answers from it — ` +
              `check the node's tailscaled log; the control connection is failing for a reason ` +
              `beyond the network path (which was already pinned to IPv4).`
            : `${node.key} never joined the mesh: headscale at ${domain} answers for the launcher ` +
              `but NOT from this node's Akash provider — an egress or path problem specific to ` +
              `that provider. Relaunch ${node.key} to re-place it elsewhere.`,
        );
      }
      ips[node.key] = ip;
    }
    return { ips };
  },
};

export const wireTunnelsStep: StepDef = {
  name: "wire-tunnels",
  async run(ctx) {
    const mesh = ctx.output<MeshTable>("await-mesh")!;
    const topo = resolveTopology(ctx.spec);
    for (let s = 0; s < ctx.spec.topology.sentries.count; s++) {
      const target = nodeTarget(ctx, `sentry-${s}`);
      // replace boot-time placeholder tunnels with real validator IPs (§5
      // step 18). ^socat: an unanchored -f pattern also matches this
      // command's own sh wrapper — pkill then kills the wrapper mid-command
      await ctx.services.ssh.exec(target, "pkill -f '^socat TCP-LISTEN' || true");
      for (const v of topo.sentryValidators[s] ?? []) {
        const port = tunnelPort(v);
        const ip = mesh.ips[`val-${v}`];
        if (!ip) throw new Error(`no tailnet IP for val-${v}`);
        await ctx.services.ssh.exec(target, socatTunnelCmd(port, ip));
      }
      // sentry mesh (render-configs): substitute the other sentries' tailnet
      // IPs into this sentry's persistent_peers placeholders. Tailnet only —
      // sentries advertise their public external_address and run pex, so
      // CometBFT can still find direct public routes on its own.
      const seds: string[] = [];
      for (let s2 = 0; s2 < ctx.spec.topology.sentries.count; s2++) {
        if (s2 === s) continue;
        const ip = mesh.ips[`sentry-${s2}`];
        if (!ip) throw new Error(`no tailnet IP for sentry-${s2}`);
        seds.push(`s|${placeholder.tailnetIp(`sentry-${s2}`)}|${ip}|g`);
      }
      if (seds.length > 0) {
        await ctx.services.ssh.exec(
          target,
          `sed -i '${seds.join("; ")}' ${NODE_HOME}/config/config.toml`,
        );
      }
    }
    return { wired: true };
  },
};

/**
 * Write a validator's whole `persistent_peers` line: one entry per sentry it
 * peers through. A sentry whose public p2p endpoint answers from the
 * validator is peered over that one direct TCP hop (§5 public-first: the
 * mesh path rides a DERP relay whose silent stalls drop votes in bursts).
 * Otherwise the FIRST sentry is dialed through the local proxy on
 * VAL_PEER_TUNNEL_PORT (userspace tailscale cannot dial a tailnet IP from a
 * normal socket), so the validator re-establishes that link itself the
 * moment it is back, instead of waiting out the sentry's exponential redial
 * backoff, which grows to hours. Any further mesh-only sentry is left at its
 * tailnet IP and still reaches the validator through its own dial-in tunnel.
 *
 * The line is replaced, not patched with seds: a sed only fixes the address
 * it expects to find, and a validator home whose line names something else
 * entirely (seen live: the validator itself, written by collect-gentxs on a
 * reset) went on booting with no route to its sentry at all.
 */
export async function wireValidatorPeers(
  ctx: StepCtx,
  key: string,
  target: SshTarget,
  sentryIp: (s: number) => string | null | undefined,
  publicEndpoint: (s: number) => Promise<{ host: string; port: number } | undefined>,
): Promise<{ peers: string; publicPeers: string[] }> {
  const v = Number(key.split("-")[1]);
  const sentries = resolveTopology(ctx.spec).validatorSentries[v] ?? [];
  const nodeIds = ctx.output<GenerateKeysOutput>("generate-keys")?.nodeIds ?? {};
  const entries: string[] = [];
  const publicPeers: string[] = [];
  // any remaining placeholder references (tmkms addr blocks) get the IP
  const seds: string[] = [];
  for (const [i, s] of sentries.entries()) {
    const sentryKey = `sentry-${s}`;
    const id = nodeIds[sentryKey];
    if (!id) throw new Error(`no node id recorded for ${sentryKey}`);
    const ip = sentryIp(s);
    if (!ip) throw new Error(`${sentryKey} has no recorded tailnet IP`);
    seds.push(`s|${placeholder.tailnetIp(sentryKey)}|${ip}|g`);
    const pub = await publicEndpoint(s).catch(() => undefined);
    if (pub) {
      const probe = await ctx.services.ssh.exec(
        target,
        `nc -zw 4 ${pub.host} ${pub.port} >/dev/null 2>&1 && echo open || echo closed`,
        { quick: true },
      );
      if (probe.stdout.includes("open")) {
        ctx.log(`${key}: peering with ${sentryKey} over its public endpoint ${pub.host}:${pub.port} (no relay)`);
        entries.push(`${id}@${pub.host}:${pub.port}`);
        publicPeers.push(sentryKey);
        continue;
      }
    }
    if (i === 0) {
      await ctx.services.ssh.exec(target, socatTunnelCmd(VAL_PEER_TUNNEL_PORT, ip, 26656));
      entries.push(`${id}@127.0.0.1:${VAL_PEER_TUNNEL_PORT}`);
      continue;
    }
    entries.push(`${id}@${ip}:26656`);
  }
  const peers = entries.join(",");
  // anchored on the assignment: `^persistent_peers` alone also matches
  // persistent_peers_max_dial_period (see repair's peers pass)
  seds.unshift(`s|^persistent_peers[[:space:]]*=.*|persistent_peers = "${peers}"|`);
  await ctx.services.ssh.exec(target, `sed -i '${seds.join("; ")}' ${NODE_HOME}/config/config.toml`);
  return { peers, publicPeers };
}

export const patchValidatorPeersStep: StepDef = {
  name: "patch-validator-peers",
  async run(ctx) {
    const mesh = ctx.output<MeshTable>("await-mesh")!;
    const p2p = ctx.output<SshEndpoints>("send-manifests")?.p2p;
    const publicPeers: Record<string, string[]> = {};
    for (let v = 0; v < ctx.spec.topology.validators.count; v++) {
      const key = `val-${v}`;
      const wired = await wireValidatorPeers(
        ctx,
        key,
        nodeTarget(ctx, key),
        (s) => mesh.ips[`sentry-${s}`],
        async (s) => p2p?.[`sentry-${s}`],
      );
      if (wired.publicPeers.length > 0) publicPeers[key] = wired.publicPeers;
    }
    return { patched: true, publicPeers };
  },
};

export const awaitSignerStep: StepDef = {
  name: "await-signer",
  async run(ctx) {
    if (ctx.spec.security.keyMode !== "tmkms") return { skipped: true };
    const mesh = ctx.output<MeshTable>("await-mesh")!;
    // stanzas come from the guided-setup generator (single source for the
    // protocol details; a hardcoded copy here drifted to the wrong protocol
    // version once already)
    const setup = buildTmkmsSetup({
      spec: ctx.spec,
      chainId: chainId(ctx.spec),
      meshIps: mesh.ips,
      nodeDir: (k) => ctx.dirs.node(k),
    });
    const stanzas: Record<string, string> = {};
    for (const v of setup.validators) {
      stanzas[v.key] = v.tmkmsToml.slice(v.tmkmsToml.indexOf("[[validator]]"));
    }
    // Pause until a signer actually holds a privval session on each
    // validator. Probing the port alone is vacuous: sparkdreamd binds the
    // backend listener at boot, so nc -z passes with no signer anywhere in
    // sight and the launch sails into a chain that can never sign. The
    // established-session probe only goes green when tmkms dials in through
    // the keepalive proxy. This runs right after start-chain, so poll for a
    // minute first: the node needs a few seconds to bind the listener and a
    // ready signer's reconnect has to land.
    for (let v = 0; v < ctx.spec.topology.validators.count; v++) {
      const target = nodeTarget(ctx, `val-${v}`);
      // a signer on the launcher's own machine, adopted for this launch
      // (local-signer.ts): point it at the validator and restart it
      const ip = mesh.ips[`val-${v}`];
      const local = ip
        ? await tryManaged(signerDepsOf(ctx), (d) => repointSigner(d, `val-${v}`, ip, "launch"))
        : { managed: false, ok: false, note: "" };
      let connected = false;
      for (let attempt = 0; attempt < 12 && !connected; attempt++) {
        if (attempt > 0) await ctx.services.sleep(5000);
        const probe = await ctx.services.ssh.exec(target, SIGNER_CONNECTED_PROBE);
        connected = probeSaysConnected(probe.stdout);
      }
      if (!connected) {
        throw new AwaitUser(
          "await-signer",
          `connect your tmkms signer(s): the setup checklist below walks through it. ` +
            `Resume once every validator reports its signer connected.\n` +
            `${Object.values(stanzas).join("\n")}` +
            local.note,
        );
      }
      // spec-pinned key (hardware signer): a connected session is not enough,
      // the device must hold the key the chain was built with. A confirmed
      // mismatch means the chain rejects every vote this signer produces.
      const pinned = ctx.spec.topology.validators.consensusPubkeys?.[v];
      if (pinned) {
        let signerKey: string | null = null;
        for (let attempt = 0; attempt < 6 && !signerKey; attempt++) {
          if (attempt > 0) await ctx.services.sleep(5000);
          const status = await ctx.services.ssh.exec(target, VALIDATOR_STATUS_PROBE);
          signerKey = statusConsensusPubkey(status.stdout);
        }
        if (signerKey && signerKey !== pinned) {
          throw new AwaitUser(
            "await-signer",
            `the signer connected to val-${v} holds consensus pubkey ${signerKey}, but the spec ` +
              `pins ${pinned}: the chain was built with the pinned key and rejects every vote ` +
              `this signer produces. Point the signer at the pinned key (or relaunch with a ` +
              `corrected consensusPubkeys list), then resume.`,
          );
        }
        if (!signerKey) {
          ctx.log(
            `val-${v}: signer connected but /status did not report a pubkey; cannot verify it ` +
              `against the spec's pinned key, proceeding anyway (the setup panel shows the live match state)`,
          );
        }
      }
    }
    return { stanzas };
  },
};

// --- Phase F ---

export const startChainStep: StepDef = {
  name: "start-chain",
  async run(ctx) {
    const start = async (key: string) => {
      const target = nodeTarget(ctx, key);
      const running = await ctx.services.ssh.exec(target, "pgrep -x sparkdreamd >/dev/null && echo yes || echo no");
      if (running.stdout.trim() === "yes") return;
      await ctx.services.ssh.exec(target, START_NODE_CMD);
    };
    if (ctx.spec.join) return startJoinChain(ctx, start);
    // validators near-simultaneously (>2/3 must be online for block 1), then sentries
    await Promise.all(
      Array.from({ length: ctx.spec.topology.validators.count }, (_, v) => start(`val-${v}`)),
    );
    for (let s = 0; s < ctx.spec.topology.sentries.count; s++) await start(`sentry-${s}`);
    return { started: true };
  },
};

/**
 * Join mode (§5 "Join mode", Phase F variant): the chain is already live,
 * so there is no 2/3 start coordination. The state-sync trust anchor is
 * re-resolved right before boot (the render-time one can outlive the
 * light-client trust period when a launch pauses on signatures for days).
 * Sentries start FIRST and must state-sync + catch up to chain head; then
 * validators start and state-sync off their own sentries (a state-synced
 * sentry cannot serve blocks below its snapshot, so validators can never
 * block-sync from height 0) — Phase G only bonds validators that are
 * verified synced here.
 */
async function startJoinChain(ctx: StepCtx, start: (key: string) => Promise<void>) {
  const assignments = ctx.output<Assignments>("collect-bids")!;
  const plan = ctx.output<DeploymentPlan>("create-deployments")!;
  const S = ctx.spec.topology.sentries.count;
  const V = ctx.spec.topology.validators.count;
  const allKeys = [
    ...Array.from({ length: S }, (_, s) => `sentry-${s}`),
    ...Array.from({ length: V }, (_, v) => `val-${v}`),
  ];

  // refresh the trust anchor on every node's config before anything boots
  const trust = await resolveStateSyncTrust(ctx);
  const topo = resolveTopology(ctx.spec);
  const mesh = ctx.output<MeshTable>("await-mesh");
  for (const key of allKeys) {
    // Validators get their OWN sentry as light-client primary, proxied to
    // localhost over the mesh: the bundle's RPCs ride forwarded ports that
    // egress-filtered providers block (observed live: datanode.uk refused
    // every non-443 port and state sync died "no witnesses connected"),
    // and tailnet IPs are not directly dialable (userspace tailscale). The
    // bundle RPCs stay in the list as cross-check witnesses. Sentries keep
    // the bundle list unchanged — they sync from the public network and
    // have no synced sentry of their own to lean on.
    let servers = trust.rpcServers.join(",");
    if (key.startsWith("val-")) {
      const s = topo.validatorSentries[Number(key.split("-")[1])]?.[0];
      const sentryIp = s !== undefined ? mesh?.ips[`sentry-${s}`] : undefined;
      if (sentryIp) {
        await ctx.services.ssh.exec(
          nodeTarget(ctx, key),
          socatTunnelCmd(WITNESS_RPC_PORT, sentryIp, 26657),
        );
        servers = `http://127.0.0.1:${WITNESS_RPC_PORT},${servers}`;
        // p2p: patch-validator-peers already wired this validator to its
        // sentry (public endpoint first, else the dial-out tunnel)
      }
    }
    await ctx.services.ssh.exec(
      nodeTarget(ctx, key),
      `sed -i 's|^rpc_servers = .*|rpc_servers = "${servers}"|; ` +
        `s|^trust_height = .*|trust_height = ${trust.trustHeight}|; ` +
        `s|^trust_hash = .*|trust_hash = "${trust.trustHash}"|' ${NODE_HOME}/config/config.toml`,
    );
  }
  ctx.log(`state-sync trust anchor refreshed at height ${trust.trustHeight}`);

  const disableStateSync = (key: string) =>
    // one-shot bootstrap done — flip [statesync] off so a container restart
    // can't try to re-sync (CometBFT skips it on non-empty state anyway)
    ctx.services.ssh.exec(
      nodeTarget(ctx, key),
      `sed -i '/^\\[statesync\\]$/,/^\\[/ s|^enable = true|enable = false|' ${NODE_HOME}/config/config.toml`,
    );

  await Promise.all(Array.from({ length: S }, (_, s) => start(`sentry-${s}`)));

  const caughtUp: Record<string, number> = {};
  for (let s = 0; s < S; s++) {
    const key = `sentry-${s}`;
    const a = assignments.perNode[key]!;
    const url = await nodeRpcUrl(ctx, a.hostUri, plan.perNode[key]!.dseq, a.gseq, a.oseq);
    // state sync discovers, fetches, and restores a snapshot — minutes, not
    // seconds; poll generously (~20 min) before declaring the join stuck
    const attempts = 240;
    let synced = false;
    let lastProblem = "unreachable";
    for (let i = 0; i < attempts && !synced; i++) {
      if (i > 0) await ctx.services.sleep(5000);
      try {
        const st = await ctx.services.rpc.status(url);
        if (!st.catchingUp && st.latestBlockHeight > 0) {
          caughtUp[key] = st.latestBlockHeight;
          synced = true;
        } else {
          lastProblem = `catching up at height ${st.latestBlockHeight}`;
        }
      } catch (e) {
        lastProblem = `unreachable (${String(e).slice(0, 80)})`;
      }
    }
    if (!synced) {
      throw new Error(
        `${key}: not synced to the network after ~20 min (${lastProblem}). ` +
          "Check that the join peers and state-sync RPCs are reachable and serving snapshots.",
      );
    }
    ctx.log(`${key}: synced at height ${caughtUp[key]}`);
    await disableStateSync(key);
  }

  await Promise.all(Array.from({ length: V }, (_, v) => start(`val-${v}`)));

  // validators state-sync via their sentries, which serve their first
  // snapshot only when the chain height next crosses a snapshot-interval
  // boundary — up to interval×blocktime away, so the budget is generous
  // (~60 min). No public RPC on validators: probe localhost over SSH.
  for (let v = 0; v < V; v++) {
    const key = `val-${v}`;
    const attempts = 720;
    let synced = false;
    let lastProblem = "unreachable";
    for (let i = 0; i < attempts && !synced; i++) {
      if (i > 0) await ctx.services.sleep(5000);
      const probe = await ctx.services.ssh.exec(
        nodeTarget(ctx, key),
        "wget -qO- http://127.0.0.1:26657/status 2>/dev/null || true",
        { quick: true },
      );
      const height = Number(/latest_block_height"?\s*:\s*"?(\d+)/.exec(probe.stdout)?.[1]);
      const catchingUp = /catching_up"?\s*:\s*"?(\w+)/.exec(probe.stdout)?.[1] === "true";
      if (Number.isFinite(height) && height > 0 && !catchingUp) {
        caughtUp[key] = height;
        synced = true;
      } else {
        lastProblem = Number.isFinite(height)
          ? `catching up at height ${height}`
          : "local RPC not answering";
      }
    }
    if (!synced) {
      throw new Error(
        `${key}: not synced after ~60 min (${lastProblem}). Validators state-sync ` +
          "from their own sentries, which serve their first snapshot only after the " +
          "chain crosses a snapshot-interval boundary; check the sentries' snapshot settings.",
      );
    }
    ctx.log(`${key}: synced at height ${caughtUp[key]}`);
    await disableStateSync(key);
  }

  return { started: true, syncedAt: caughtUp };
}

/**
 * The on-chain deployment record, retried past a momentary LCD failure: the
 * caller signs (or refuses to sign) on what this answers, and an endpoint
 * returning one 502 must not read as "the deployment is gone".
 */
export async function deploymentInfoWithRetry(
  ctx: StepCtx,
  owner: string,
  dseq: string,
): Promise<{ state: string; hash?: string } | undefined> {
  for (let i = 1; ; i++) {
    const info = await ctx.services.api.deploymentInfo(owner, dseq).catch(() => undefined);
    if (info || i >= 3) return info;
    await ctx.services.sleep(3000 * i);
  }
}

export const persistStartStep: StepDef = {
  name: "persist-start",
  async run(ctx) {
    // No devnet skip: without persisted env (WAIT_FOR_CONFIG=false + real
    // tunnel IPs) a provider-initiated pod restart leaves the node dead in
    // wait mode behind a placeholder tunnel — observed live on mainnet.
    // Containers must self-heal; devnets pay real uact like everyone else.
    const plan = ctx.output<DeploymentPlan>("create-deployments")!;
    const assignments = ctx.output<Assignments>("collect-bids")!;
    const mesh = ctx.output<MeshTable>("await-mesh")!;
    const addr = ctx.db.getLaunch(ctx.launchId)!.owner;

    // Flip WAIT_FOR_CONFIG + persist real tunnel targets into the SDL env (§5 step 20b)
    const updates = updateDeploymentMsgs({
      spec: ctx.spec,
      owner: addr,
      sdlDir: ctx.dirs.sdl,
      plan,
      mesh: mesh.ips,
    });

    // Reconcile against the on-chain version before signing anything. The
    // provider recomputes the manifest version on every PUT and 422s any
    // mismatch, and this step is re-run far more often than it is first run:
    // a re-placed component (relaunch, send-manifests re-bid) comes back on a
    // fresh deployment carrying the PRE-persist hash, while its neighbours
    // are already persisted. Signing the whole batch again would fail
    // on-chain for the ones that never moved ("invalid: deployment hash"),
    // and signing nothing — what a single confirmed `persist-start` tx used
    // to mean forever — 422'd the re-placed one's PUT. Seen live: a validator
    // relaunched months after the launch first ran 422'd every retry, its
    // deployment still on WAIT_FOR_CONFIG=true.
    const drifted: typeof updates = [];
    const persisted: string[] = [];
    for (const u of updates) {
      const onChain = await deploymentInfoWithRetry(ctx, addr, u.dseq);
      // Both of these would otherwise be signed into a doomed tx: an update
      // against a closed (or unknown) deployment fails on-chain, and a failed
      // tx wedges the signing queue behind a re-signature that can never
      // succeed. Say what is wrong instead.
      if (!onChain) {
        throw new Error(
          `${u.key}: deployment ${u.dseq} is not on-chain (or the LCD did not answer) — retry, ` +
            "and relaunch the component if it stays gone",
        );
      }
      if (onChain.state !== "active") {
        throw new Error(
          `${u.key}: deployment ${u.dseq} is ${onChain.state} — relaunch the component, then retry`,
        );
      }
      if (onChain.hash !== u.hash) drifted.push(u);
      else ctx.log(`${u.key}: on-chain version already persisted`);
    }
    if (drifted.length > 0) {
      // Key scoped to the exact set being signed: a later drift (another
      // re-place) is a different tx, not a confirmed row that skips the
      // signature the provider is waiting for. An older launch's unscoped
      // row stays as history when it was signed; an unsigned one is dropped,
      // since the oldest-first signing queue would surface it ahead of this
      // request and the operator would sign a payload nothing is waiting on.
      ctx.db.discardUnsignedPendingTx(ctx.launchId, "persist-start");
      const tag = createHash("sha256")
        .update(drifted.map((u) => `${u.key}:${u.hash}`).join("|"))
        .digest("hex")
        .slice(0, 8);
      await ctx.requireTx(
        `persist-start:${tag}`,
        drifted.map((u) => u.msg),
      );
    }

    const cert = loadCert(ctx);
    for (const u of updates) {
      const a = assignments.perNode[u.key]!;
      await pushManifest(ctx, cert, u.key, a.hostUri, u.dseq, u.manifestJson);
      persisted.push(u.key);
    }
    return { persisted };
  },
};

/**
 * PUT a manifest to its provider, insisting that it lands.
 *
 * Every caller arrives here having already confirmed that the on-chain
 * deployment version equals this manifest's hash, so the provider is obliged
 * to accept it: one that already runs this manifest holds that same version
 * and validates the push cleanly, changing nothing. An HTTP 422 "manifest
 * version validation failed" therefore does not mean "no change to apply",
 * it means the provider's view of the deployment disagrees with the chain's.
 * Right after an update tx that is usually the provider still catching up,
 * which clears on a retry.
 *
 * It used to be read as the benign case and passed over, which hid a real
 * fault: on 2026-09-18 a provider refused every manifest for two deployments
 * for days, including one pushed an hour after its tx and one sent by a
 * different client entirely, while three upgrades in a row reported success
 * and the containers went on serving the image from before the first of them.
 * A push that never lands is an error now, because the alternative is a fleet
 * that lies about what it runs.
 */
export async function pushManifest(
  ctx: StepCtx,
  cert: ReturnType<typeof loadCert>,
  key: string,
  hostUri: string,
  dseq: string,
  manifestJson: string,
): Promise<void> {
  // sendManifest already waits before each PUT, so this spans ~1 minute —
  // past the lag of a provider that is merely a few blocks behind
  for (let attempt = 1; ; attempt++) {
    try {
      await ctx.services.provider.sendManifest(cert, hostUri, dseq, manifestJson);
      return;
    } catch (e) {
      if (!isManifestVersionRejected(e)) throw e;
      if (attempt >= 4) {
        throw new Error(
          `${key}: the provider kept rejecting the manifest for deployment ${dseq} at the version ` +
            "the chain already carries, so the container would go on running whatever it runs now. " +
            "The provider is not tracking this deployment: relaunch the component to move it, or " +
            "retry the step if the provider has recovered",
        );
      }
      ctx.log(`${key}: provider has not caught up to the new version yet, retrying the push`);
      await ctx.services.sleep(10_000);
    }
  }
}

export const verifyChainStep: StepDef = {
  name: "verify-chain",
  async run(ctx) {
    const assignments = ctx.output<Assignments>("collect-bids")!;
    // sentry RPC must be up with height increasing (§5 step 21)
    const plan = ctx.output<DeploymentPlan>("create-deployments")!;
    const sentryKeys = Object.keys(assignments.perNode).filter((k) => k.startsWith("sentry-"));
    const checks: Record<string, { height: number }> = {};
    for (const key of sentryKeys) {
      const a = assignments.perNode[key]!;
      const url = await nodeRpcUrl(ctx, a.hostUri, plan.perNode[key]!.dseq, a.gseq, a.oseq);
      // Right after persist-start the providers restart the pods, so the
      // RPC may be unreachable for a minute and then blocksyncing — poll
      // patiently (~5 min) for "reachable, synced, height increasing"
      // rather than failing the launch on one unlucky probe.
      const attempts = 60;
      let last: number | undefined;
      let verified = false;
      let lastProblem = "unreachable";
      for (let i = 0; i < attempts && !verified; i++) {
        if (i > 0) await ctx.services.sleep(5000);
        let s;
        try {
          s = await ctx.services.rpc.status(url);
        } catch (e) {
          lastProblem = `unreachable (${String(e).slice(0, 80)})`;
          continue; // node still restarting
        }
        if (s.catchingUp) {
          lastProblem = `still catching up at height ${s.latestBlockHeight}`;
        } else if (last !== undefined && s.latestBlockHeight > last) {
          checks[key] = { height: s.latestBlockHeight };
          verified = true;
        } else {
          lastProblem = `height not increasing (${s.latestBlockHeight})`;
        }
        last = s.latestBlockHeight;
      }
      if (!verified) {
        throw new Error(`${key}: chain not verified after ~5 min — ${lastProblem}`);
      }
      ctx.log(`${key}: verified at height ${checks[key]!.height}`);
    }

    const http = await verifyPublicDomains(ctx, "verify-chain");
    return { sentries: checks, http };
  },
};

/**
 * §5 step 21 continued: the components' domains answering (explorer,
 * frontend, Mastodon's web and streaming), and the public api/rpc serving
 * chain data. The domains are user-created DNS records pointing at provider
 * ingress hosts, so an unreachable one pauses with the exact record needed
 * (headscale DNS-gate pattern). A services fleet runs only this half.
 */
export async function verifyPublicDomains(ctx: StepCtx, stepName: string): Promise<Record<string, string>> {
    const assignments = ctx.output<Assignments>("collect-bids")!;
    const plan = ctx.output<DeploymentPlan>("create-deployments")!;
    const http: Record<string, string> = {};
    const targets: Array<{ name: string; domain: string; url: string; behind: string }> = [];
    for (const c of serviceComponents(ctx.spec)) {
      const ingress = descriptorFor(c.key)?.ingress?.(ctx.spec);
      if (ingress) {
        // a kind with several public domains (mastodon's web + streaming)
        ingress.forEach((i, n) =>
          targets.push({ name: n === 0 ? c.key : `${c.key}:${i.domain}`, domain: i.domain, url: i.healthUrl, behind: c.key }),
        );
        continue;
      }
      if (!c.domain) continue;
      targets.push({ name: c.key, domain: c.domain, url: `https://${c.domain}/`, behind: c.key });
    }
    const pub = isServicesFleet(ctx.spec) ? undefined : ctx.spec.topology.publicEndpoints;
    if (pub?.api) {
      targets.push({
        name: "public-api",
        domain: pub.api,
        url: `https://${pub.api}/cosmos/base/tendermint/v1beta1/node_info`,
        behind: "sentry-0",
      });
    }
    if (pub?.rpc) {
      targets.push({
        name: "public-rpc",
        domain: pub.rpc,
        url: `https://${pub.rpc}/status`,
        behind: "sentry-0",
      });
    }
    const answers = async (t: (typeof targets)[number], tries: number) => {
      for (let i = 0; i < tries; i++) {
        if (i > 0) await ctx.services.sleep(5000);
        if (await ctx.services.rpc.httpOk(t.url)) return true;
      }
      return false;
    };
    const dark: { t: (typeof targets)[number]; instruction: string; automated: boolean }[] = [];
    for (const t of targets) {
      // ~1 min per target — persist-start restarts the pods just before this
      if (await answers(t, 12)) {
        http[t.name] = t.url;
        ctx.log(`${t.name}: reachable at ${t.url}`);
        continue;
      }
      const a = assignments.perNode[t.behind]!;
      const dseq = plan.perNode[t.behind]!.dseq;
      if (t.behind === "sentry-0") {
        // a forwarded port on the provider's host: CNAME plus Origin Rule
        const status = await ctx.services.provider.leaseStatus(loadCert(ctx), a.hostUri, dseq, a.gseq, a.oseq);
        const [record] = publicEndpointRecords(status, [{ name: t.name === "public-api" ? "API" : "RPC", domain: t.domain }]);
        if (!record) {
          dark.push({ t, automated: false, instruction: `${t.domain} → sentry-0's provider (its lease lists no forwarded port for it yet)` });
          continue;
        }
        const automated = (await pointOrigins(ctx, [record])).length > 0;
        dark.push({ t, automated, instruction: originInstruction(record) });
      } else {
        const ingress = await ingressHost(ctx, a.hostUri, dseq, a.gseq, a.oseq, t.domain);
        const automated = (await pointDns(ctx, [{ domain: t.domain, target: ingress }])).length > 0;
        dark.push({ t, automated, instruction: `${t.domain} → CNAME ${ingress} (or an A record to that host's IP)` });
      }
    }
    // records the token just set: a few minutes for them to take
    const failures: string[] = [];
    for (const d of dark) {
      if (d.automated && (await answers(d.t, 36))) {
        http[d.t.name] = d.t.url;
        ctx.log(`${d.t.name}: reachable at ${d.t.url} after its DNS was set`);
        continue;
      }
      // DNS or the provider? A service component whose provider does not
      // serve it on its own hostname either is re-placed, like a dead one
      let verdict = "";
      if (d.t.behind !== "sentry-0") {
        const a = assignments.perNode[d.t.behind]!;
        const v = await ingressVerdict(ctx, { hostUri: a.hostUri, dseq: plan.perNode[d.t.behind]!.dseq, gseq: a.gseq, oseq: a.oseq }, d.t.domain, new URL(d.t.url).pathname);
        if (v.broken) await replaceAtLaunch(ctx, stepName, d.t.behind, a, plan.perNode[d.t.behind]!.dseq, v.detail);
        verdict = ` (checked past DNS: ${v.detail})`;
      }
      failures.push(`${d.t.name}: not reachable at ${d.t.url}${verdict} — set ${d.instruction}. Cloudflare: proxy on, SSL=Flexible.`);
    }
    if (failures.length > 0) {
      throw new AwaitUser(stepName, `${failures.join("\n")}\nThen resume.`);
    }
    return http;
}

/** A services fleet's verify: its components' domains, nothing chain. */
export const verifyServicesStep: StepDef = {
  name: "verify-services",
  async run(ctx) {
    return { http: await verifyPublicDomains(ctx, "verify-services") };
  },
};

/** The hostname the user's DNS record must point at (NOT the :8443 API). */
export async function ingressHost(
  ctx: StepCtx,
  hostUri: string,
  dseq: string,
  gseq: number,
  oseq: number,
  domain: string,
): Promise<string> {
  const status: any = await ctx.services.provider.leaseStatus(
    loadCert(ctx), hostUri, dseq, gseq, oseq,
  );
  return serviceIngressHost(status, domain) ?? new URL(hostUri).hostname;
}

/** Re-placements a launch makes of one component off a broken ingress before it pauses. */
const MAX_LAUNCH_REPLACEMENTS = 2;

/**
 * Move a component the launch placed on a provider whose ingress serves
 * nothing: avoid the provider (the wallet's list, which send-manifests'
 * re-bid honors), close the deployment, and run send-manifests and every
 * later step again, the way the fleet card's re-place does. Returns only
 * when it has already tried MAX_LAUNCH_REPLACEMENTS times.
 */
async function replaceAtLaunch(
  ctx: StepCtx,
  stepName: string,
  key: string,
  a: { hostUri: string; provider: string },
  dseq: string,
  detail: string,
): Promise<void> {
  const counter = `ingress-replace:${ctx.launchId}:${key}`;
  const done = Number(ctx.db.getSetting(counter) ?? 0);
  if (done >= MAX_LAUNCH_REPLACEMENTS) return;
  const owner = ctx.db.getLaunch(ctx.launchId)!.owner;
  const host = new URL(a.hostUri).hostname;
  ctx.log(`${key}: ${detail}; moving it off ${host} (attempt ${done + 1} of ${MAX_LAUNCH_REPLACEMENTS})`);
  ctx.db.setProviderPref(owner, a.provider, "avoid", host);
  const info = await ctx.services.api.deploymentInfo(owner, dseq).catch(() => undefined);
  if (info?.state === "active") {
    await ctx.requireTx(`${stepName}:replace-close:${dseq}`, [
      { typeUrl: TypeUrl.CloseDeployment, value: { id: { owner, dseq } } },
    ]);
  }
  ctx.db.setSetting(counter, String(done + 1));
  throw new RerunFrom(replaceRerunSteps(ctx.spec), `${key}: deployment ${dseq} closed, ${host}'s ingress served nothing`);
}

/**
 * Whether a dark domain is the provider's fault, read past DNS and
 * Cloudflare: the service's own provider-generated hostname, over plain
 * HTTP on the provider's ingress. When the lease says the container is
 * ready and that hostname does not serve `healthPath` either, the ingress
 * routes nowhere (seen live: a provider listing the host and answering 404
 * from its nginx while the container logged no visitor), and no DNS record
 * can fix it: the placement has to move. Anything less certain (the
 * container not ready, no generated hostname, the lease unreadable) is not
 * blamed on the provider. Nor is a container the ingress does reach: when
 * that hostname answers on `/` while `healthPath` does not, the component
 * itself is not serving its health document (`unhealthy`), and moving it
 * only starts it over somewhere else (2026-12-08: the devnet scanner never
 * wrote its manifest.json, and two healthy providers were avoided for it).
 */
export async function ingressVerdict(
  ctx: StepCtx,
  lease: { hostUri: string; dseq: string; gseq: number; oseq: number },
  domain: string,
  healthPath: string,
): Promise<{ broken: boolean; detail: string; provider?: string; unhealthy?: boolean }> {
  const status: any = await ctx.services.provider
    .leaseStatus(loadCert(ctx), lease.hostUri, lease.dseq, lease.gseq, lease.oseq)
    .catch(() => undefined);
  if (!status) return { broken: false, detail: "the lease status could not be read" };
  const services: any[] = Object.values(status?.services ?? {});
  const own = services.find((sv) => (sv?.uris ?? []).includes(domain)) ?? services[0];
  const ready = Number(own?.available_replicas ?? own?.available ?? own?.ready_replicas ?? 0);
  if (ready < 1) return { broken: false, detail: "its container is not ready yet" };
  const generated = serviceIngressHost(status, domain);
  if (!generated) return { broken: false, detail: "the provider lists no hostname of its own for it" };
  for (let i = 0; i < 3; i++) {
    if (i > 0) await ctx.services.sleep(5000);
    if (await ctx.services.rpc.httpOk(`http://${generated}${healthPath}`)) {
      return { broken: false, detail: `the provider serves it at ${generated}: the DNS record is what is missing` };
    }
  }
  if (healthPath !== "/" && (await ctx.services.rpc.httpOk(`http://${generated}/`))) {
    return {
      broken: false,
      unhealthy: true,
      detail: `the provider reaches the container (${generated} answers on /), but the container does not serve ${healthPath}: the fault is in the component, not in DNS or the provider`,
    };
  }
  return {
    broken: true,
    detail: `the container is ready, but the provider's own hostname ${generated} does not serve it either: its ingress routes nowhere`,
    provider: new URL(lease.hostUri).hostname,
  };
}

/**
 * ingressVerdict for a node's public endpoints, which are forwarded ports on
 * the provider's host, not its port-80 ingress: blamed on the provider when
 * none of `ports` answers on host:externalPort directly (no DNS, no
 * Cloudflare) while the node itself answers on its own localhost over SSH.
 * A node that does not answer even there (still restoring or starting) is
 * not the provider's fault.
 */
export async function forwardedVerdict(
  ctx: StepCtx,
  lease: { hostUri: string; dseq: string; gseq: number; oseq: number },
  target: SshTarget,
  ports: { port: number; path: string }[],
): Promise<{ broken: boolean; detail: string; provider?: string }> {
  const status: any = await ctx.services.provider
    .leaseStatus(loadCert(ctx), lease.hostUri, lease.dseq, lease.gseq, lease.oseq)
    .catch(() => undefined);
  if (!status) return { broken: false, detail: "the lease status could not be read" };
  const forwarded: { host: string; port: number; path: string }[] = [];
  for (const p of ports) {
    try {
      const fp = extractForwardedPort(status, p.port);
      forwarded.push({ host: fp.host, port: fp.port, path: p.path });
    } catch {
      // not forwarded (yet)
    }
  }
  if (forwarded.length === 0) return { broken: false, detail: "the lease lists none of the node's public ports" };
  for (let i = 0; i < 3; i++) {
    if (i > 0) await ctx.services.sleep(5000);
    for (const f of forwarded) {
      if (await ctx.services.rpc.httpOk(`http://${f.host}:${f.port}${f.path}`)) {
        return { broken: false, detail: `the provider forwards ${f.host}:${f.port}: the DNS record or origin rule is what is wrong` };
      }
    }
  }
  const local = await ctx.services.ssh
    .exec(target, "curl -s -m 5 localhost:26657/status", { quick: true })
    .catch(() => ({ stdout: "" }));
  if (!/latest_block_height/.test(local.stdout)) {
    return { broken: false, detail: "the node does not answer on its own host yet" };
  }
  return {
    broken: true,
    detail: `the node answers on its own host, but its provider's forwarded ports (${forwarded
      .map((f) => `${f.host}:${f.port}`)
      .join(", ")}) do not`,
    provider: new URL(lease.hostUri).hostname,
  };
}

/**
 * The provider-generated hostname of the service that serves `domain`, from
 * a lease status. Akash gives every exposed service a hostname of its own
 * (Mastodon's web, streaming and login each have one), listed beside the
 * custom domains it accepts: the CNAME target is the one next to `domain`,
 * not the first in the deployment. With no service listing `domain`, the
 * first generated hostname found (a one-service deployment's).
 */
export function serviceIngressHost(status: any, domain: string): string | undefined {
  const services: any[] = Object.values(status?.services ?? {});
  const generated = (s: any): string | undefined => {
    const uris: string[] = (s?.uris ?? []).filter((u: string) => u !== domain);
    return uris.find((u) => /\.ingress\./.test(u)) ?? uris[0];
  };
  const own = services.find((s) => (s?.uris ?? []).includes(domain));
  return (own ? generated(own) : undefined) ?? services.map(generated).find(Boolean);
}

export const finalizeStep: StepDef = {
  name: "finalize",
  async run(ctx) {
    const assignments = ctx.output<Assignments>("collect-bids")!;
    const keys = ctx.output<GenerateKeysOutput>("generate-keys")!;
    const reminders = [
      "sweep generated mnemonics to hardware custody",
      "stash the age identity offline",
      "rotate headscale preauth keys",
      "export + stash the fleet bundle",
      "optionally strip SSH from validator SDLs",
    ];
    return {
      components: Object.fromEntries(
        Object.entries(assignments.perNode).map(([key, a]) => [
          key,
          { provider: a.provider, price: a.price },
        ]),
      ),
      ageRecipient: keys.ageRecipient,
      reminders,
    };
  },
};

/** The standalone bridge's link at launch (a component added later runs the
 *  same steps from its descriptor). */
export const configureBridgeStep: StepDef = {
  name: "configure-bridge",
  async run(ctx) {
    if (!ctx.spec.topology.components.bridge?.enabled) return { skipped: true };
    const linked = await linkStandaloneBridge(ctx, "configure-bridge", ctx.spec);
    return { ...linked, session: await ensureSession(ctx, ctx.spec, "bridge") };
  },
};

export const configureNtfyStep: StepDef = {
  name: "configure-ntfy",
  async run(ctx) {
    if (!ctx.spec.topology.components.ntfy?.enabled) return { skipped: true };
    return useNtfyForAlerts(ctx, ctx.spec);
  },
};

export function phaseEFSteps(): StepDef[] {
  return [
    uploadNodeDataStep,
    awaitMeshStep,
    wireTunnelsStep,
    patchValidatorPeersStep,
    // start-chain before await-signer: containers boot with WAIT_FOR_CONFIG
    // (no sparkdreamd), and the signer gate probes for an ESTABLISHED privval
    // session, which can only exist once the node is up and has bound the
    // backend listener. Gating earlier deadlocked the launch: no backend, no
    // session, ever.
    startChainStep,
    awaitSignerStep,
    persistStartStep,
    verifyChainStep,
    // Phase G (§5 "Join mode"): promote the joined pair to a bonded
    // validator — no-ops outside join mode, runs before the dashboard flip
    ...phaseGSteps(),
    // relayer (no-op without one): after the chain is verified and joined,
    // since opening channels needs blocks on both ends
    linkRelayerStep,
    linkPeersStep,
    // mastodon (no-op without one): owner, registrations, and its bridge
    configureMastodonStep,
    // a standalone bridge (no-op without one): its account on the other
    // fleet's Mastodon, its peer and bond here
    configureBridgeStep,
    // verifier (no-op without one): its federation-verifier bond
    configureVerifierStep,
    configureScannerStep,
    // the battle game's web3 mode (no-op without it): its classes, then its session key
    configureBattleStep,
    // the alerts server (no-op without one): the launcher's alerts go to it
    configureNtfyStep,
    finalizeStep,
  ];
}
