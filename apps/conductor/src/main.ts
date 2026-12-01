import path from "node:path";
import fs from "node:fs";
import net from "node:net";
import { fileURLToPath } from "node:url";
import fastifyStatic from "@fastify/static";
import { ConductorDb } from "./db.js";
import { buildServer } from "./server.js";
import { allSteps } from "./index.js";
import { productionServices } from "./adapters.js";
import { LocalHealth } from "./local-health.js";
import { akashOutageProbe, DEFAULT_AKASH_LCDS, DEFAULT_AKASH_RPCS, parseLcds } from "./akash/rest.js";
import { SshSignerHost, SystemdSignerHost } from "./local-signer.js";
import { AkashUnattendedChain, UNATTENDED_FEE_DENOM } from "./unattended.js";
import { CloudflareDns, cloudflareToken } from "./dns.js";

/**
 * How long a connection to one address may take before Node gives up on it
 * and tries the host's next address. Node's default is 250 ms, and on this
 * machine the next address is always an IPv6 one it cannot route (it fails
 * at once with ENETUNREACH), so an IPv4 handshake that took longer than
 * that failed the whole request with ETIMEDOUT. A handshake whose first SYN
 * is lost takes a second or more (the kernel resends it after 1s), and
 * during a monitor pass, which opens dozens of connections at once, that
 * happened often enough to report healthy Cloudflare-fronted services
 * (frontend, explorer, Mastodon...) as down in bursts while they answered
 * curl and a browser (2026-12-01: 48 false outages in 90 minutes, two of
 * them "fixed" by auto-recovery restarting a healthy explorer and frontend). Undici's
 * fetch and ssh2 both connect through net, so this one default covers them.
 */
net.setDefaultAutoSelectFamilyAttemptTimeout(5_000);

/**
 * Conductor entrypoint. Env:
 *   DATA_DIR       state + launch workspaces (default ./data)
 *   PORT           HTTP port (default 8080)
 *   AKASH_LCD      chain REST endpoint(s), comma-separated: tried in order,
 *                  failing over on 5xx and network errors
 *   CONSOLE_API    Console public API for provider metadata
 */
const dataDir = process.env.DATA_DIR ?? path.resolve("data");
fs.mkdirSync(dataDir, { recursive: true });

const db = new ConductorDb(path.join(dataDir, "state.db"));
const services = productionServices({
  lcd: process.env.AKASH_LCD ?? DEFAULT_AKASH_LCDS,
  consoleApi: process.env.CONSOLE_API ?? "https://console-api.akash.network",
});

/**
 * AKASH_RPC        CometBFT RPC(s) the launcher signs unattended-recovery
 *                  txs through, comma-separated: tried in order (default
 *                  DEFAULT_AKASH_RPCS)
 * AKASH_GAS_PRICE  their gas price (default 0.025uakt: Akash nodes take fees
 *                  in uakt only, and refused every uact fee as "insufficient")
 */
services.unattended = new AkashUnattendedChain({
  lcds: parseLcds(process.env.AKASH_LCD ?? DEFAULT_AKASH_LCDS),
  rpcs: parseLcds(process.env.AKASH_RPC ?? DEFAULT_AKASH_RPCS),
  gasPrice: process.env.AKASH_GAS_PRICE ?? `0.025${UNATTENDED_FEE_DENOM}`,
});

// Akash's own API and RPC (the first of each list): auto-recovery moves no
// component while either is down
services.akashOutage = akashOutageProbe(
  parseLcds(process.env.AKASH_LCD ?? DEFAULT_AKASH_LCDS)[0]!,
  parseLcds(process.env.AKASH_RPC ?? DEFAULT_AKASH_RPCS)[0]!,
);

// this machine's own stalls (WSL swapping, a build on every core): bad
// readings taken through one are not counted, and nothing is moved on them
const localHealth = new LocalHealth();
localHealth.start();
services.localHealth = localHealth;

// a tmkms signer on another machine (ssh_config alias, key auth), e.g. a Pi
services.remoteSigner = (remote) => new SshSignerHost(services.ssh, remote);

// DNS updates after a move, once a Cloudflare token is set (System panel)
services.dns = new CloudflareDns(() => cloudflareToken(dataDir));

/**
 * LOCAL_SIGNER  "off" → never manage a tmkms signer on this machine. On by
 * default for a launcher run directly on Linux (a container has no systemd
 * user manager and no view of host processes, so it is off there anyway).
 */
if (
  process.platform === "linux" &&
  process.env.LOCAL_SIGNER !== "off" &&
  process.env.LAUNCHER_ON_AKASH !== "true" &&
  fs.existsSync(`/run/user/${process.getuid?.() ?? 0}/systemd`)
) {
  services.localSigner = new SystemdSignerHost();
}

/**
 * Additional env (M6):
 *   LAUNCHER_SECRET     encrypt secret files at rest (Akash mode)
 *   OPERATOR_ADDRESSES  comma-separated allowlist → enables wallet-session auth
 *   LAUNCHER_ON_AKASH   "true" → mainnet warning at launch creation
 */
const allowlist = (process.env.OPERATOR_ADDRESSES ?? "")
  .split(",")
  .map((a) => a.trim())
  .filter(Boolean);

const app = buildServer({
  db,
  services,
  workRoot: dataDir,
  steps: allSteps(),
  ...(allowlist.length > 0 ? { auth: { allowlist } } : {}),
  onAkash: process.env.LAUNCHER_ON_AKASH === "true",
});
if (allowlist.length > 0) console.log(`wallet auth enabled for ${allowlist.length} operator(s)`);
if (!process.env.LAUNCHER_SECRET) console.log("LAUNCHER_SECRET not set — secrets stored in plaintext (fine locally)");

// Serve the statically-exported web UI when present (single-container mode,
// §2). In dev, run `npm run dev` instead — next dev proxies /api here.
const webDist =
  process.env.WEB_DIST ??
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../web/out");
if (fs.existsSync(path.join(webDist, "index.html"))) {
  app.register(fastifyStatic, { root: webDist });
  console.log(`serving web UI from ${webDist}`);
}

const port = Number(process.env.PORT ?? 8080);

app.listen({ port, host: "0.0.0.0" }).then((address) => {
  console.log(`conductor listening on ${address}`);
});
