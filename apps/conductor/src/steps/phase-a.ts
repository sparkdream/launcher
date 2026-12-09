import fs from "node:fs";
import path from "node:path";
import {
  chainId,
  fleetBridge,
  nodes,
  resolveTopology,
  serviceComponents,
  tunnelPort,
  validateSpec,
  validatorMoniker,
  type LaunchSpec,
  type NodeRef,
} from "@sparkdream/launch-spec";
import type { StepCtx, StepDef } from "../engine.js";
import { readSecretFile, writeSecretFile } from "../secrets.js";
import { sparkdreamd, run } from "../exec.js";
import { generateAgeKeypair, generateSshKeypair } from "../keys.js";
import {
  applyChainParams,
  applyCommunityPool,
  applyFoundingMembers,
  applyGenesisMembers,
  applyReferenceGenesis,
  assertCompiledFoundersMatch,
  assertMemberNames,
  assertNoSeasonUsername,
  applyMemberNames,
  assertNoReferenceAccounts,
  commissionFlags,
} from "../genesis-params.js";
import {
  assembleGentxJson,
  buildGentxSignDoc,
  gentxResponseFromSignedTx,
  unsignedTxJsonFromSignDoc,
  verifySignedDoc,
  type GentxInputs,
  type GentxSignResponse,
} from "../gentx.js";
import { renderNodeConfigs } from "../render-configs.js";
import { fetchJoinGenesis, resolveStateSyncTrust } from "./join.js";
import { referenceGenesisPath } from "../vendor.js";
import { renderNodeSdl } from "../render-sdl.js";
import { renderComponentSdl } from "../render-component-sdl.js";
import { ensureRelayerMnemonic, RELAYER_ACCOUNT, relayerAddress, servingPeerRow, sisterChainApis } from "../relayer.js";
import { descriptor } from "../components/index.js";
import { BRIDGE_OPERATOR } from "../components/mastodon-secrets.js";
import { SCANNER_OPERATOR } from "../components/scanner-secrets.js";
import { ensureBridgeOperatorKey } from "./mastodon.js";
import { ensureScannerOperatorKey } from "./scanner.js";
import { fleetResolver } from "../verifier.js";
import {
  bakedModeError,
  chainAssetMode,
  fetchChainAssets,
  imageSemver,
  pruneCache,
  resolveChainAssets,
  type ChainAssets,
} from "../chain-assets/index.js";

/**
 * Placeholder for values only known in Phase E (tailnet IPs) or Phase C
 * (preauth keys). Grep-able, never valid in a live config.
 */
export const placeholder = {
  tailnetIp: (nodeKey: string) => `{{TAILNET_IP:${nodeKey}}}`,
  tsAuthkey: (nodeKey: string) => `{{TS_AUTHKEY:${nodeKey}}}`,
};

export interface GenerateKeysOutput {
  nodeIds: Record<string, string>;
  /** name → address for operator + generated initial accounts. External
   *  operators appear here too (op-val-N → supplied address). */
  accounts: Record<string, string>;
  /** val key → base64 ed25519 consensus pubkey (spec-pinned when
   *  topology.validators.consensusPubkeys is set, else comet show-validator). */
  consensusPubkeys: Record<string, string>;
  sshPublicKey: string;
  ageRecipient: string;
}

const masterKey = "val-0";

function masterHome(ctx: StepCtx): string {
  return ctx.dirs.node(masterKey);
}

export const validateSpecStep: StepDef = {
  name: "validate-spec",
  async run(ctx) {
    const result = validateSpec(ctx.spec);
    if (!result.ok) {
      throw new Error(
        "spec invalid: " + result.errors.map((e) => `${e.path}: ${e.message}`).join("; "),
      );
    }
    for (const w of result.warnings) ctx.log(`warning: ${w.path}: ${w.message}`);
    // §13 image checks by mode. OFFLINE (baked): zero network — the release
    // manifest answers for chain images (an unresolvable version escalates
    // to the user here, before any deposit), custom overrides are the
    // user's informed risk. ONLINE (fetch): probe Docker Hub for every
    // image — unpushed images otherwise ImagePullBackOff 15 steps later,
    // after real deposits are on-chain (errors are non-gating, only a
    // positive 404 fails).
    if (chainAssetMode(ctx.db) === "baked") {
      if (!resolveChainAssets(ctx.spec, ctx.workRoot)) {
        throw bakedModeError(ctx.spec.images.sparkdreamd);
      }
      return result;
    }
    // only what this launch deploys: a profile default for a component the
    // spec leaves off (the relayer's image before its first release, say)
    // must not block the launch
    const images = [
      ctx.spec.images.sparkdreamd,
      ...(ctx.spec.topology.headscale.reuseFleet ? [] : [ctx.spec.images.headscale]),
      ...serviceComponents(ctx.spec).flatMap((c) => descriptor(c.key).images?.(ctx.spec) ?? [c.image]),
    ];
    const missing = (
      await Promise.all(
        images.map(async (image) => ((await dockerHubTagMissing(ctx, image)) ? image : null)),
      )
    ).filter((i): i is string => i !== null);
    if (missing.length > 0) {
      throw new Error(
        `image ${missing[0]} not found on Docker Hub — push it (chain repo: ` +
          `make docker-build-*-ssh VERSION=<tag> && docker push) or override spec.images`,
      );
    }
    return result;
  },
};

/**
 * §13 step 0: resolve the spec's chain version into a binary + vendor dir.
 * Baked build and cache hits are instant; fetch mode materializes missing
 * assets (registry-extracted binary, deploy data cloned at the resolved
 * commit) and prunes the cache to the recently used versions afterwards.
 * The returned output is the launch's asset audit record.
 */
const KEEP_CACHED_VERSIONS = 3;

/**
 * The spec's chain assets: resolved (baked build or cache), else fetched in
 * online mode; offline, a version with nothing local stops with the remedies.
 */
export async function ensureChainAssets(ctx: StepCtx): Promise<ChainAssets> {
  const assets = resolveChainAssets(ctx.spec, ctx.workRoot);
  if (assets) return assets;
  if (chainAssetMode(ctx.db) === "baked") throw bakedModeError(ctx.spec.images.sparkdreamd);
  return fetchChainAssets(ctx.spec, ctx.workRoot, ctx.log);
}

export const prepareChainAssetsStep: StepDef = {
  name: "prepare-chain-assets",
  async run(ctx) {
    const mode = chainAssetMode(ctx.db);
    const assets = await ensureChainAssets(ctx);
    // prune AFTER materializing so the new entry counts as most recent;
    // versions referenced by any non-terminal launch are never evicted
    const active = new Set<string>();
    for (const row of ctx.db.listActiveLaunches()) {
      try {
        active.add((JSON.parse(row.spec_json) as LaunchSpec).images.sparkdreamd);
      } catch {
        // unparseable legacy row — nothing to protect
      }
    }
    const evicted = pruneCache(ctx.workRoot, KEEP_CACHED_VERSIONS, active);
    for (const image of evicted) ctx.log(`evicted cached chain assets for ${image}`);
    return { mode, ...assets };
  },
};

/**
 * True only when the image is a Docker Hub `ns/repo:tag` reference AND the
 * registry positively reports the tag absent (404). Network errors and
 * other registries return false — a fail-fast convenience, not a gate.
 */
async function dockerHubTagMissing(ctx: StepCtx, image: string): Promise<boolean> {
  const m = /^([a-z0-9-]+)\/([a-z0-9-_.]+):([\w.-]+)$/.exec(image);
  if (!m) return false;
  const status = await ctx.services.rpc.httpStatus(
    `https://hub.docker.com/v2/repositories/${m[1]}/${m[2]}/tags/${m[3]}`,
  );
  return status === 404;
}

export const generateKeysStep: StepDef = {
  name: "generate-keys",
  async run(ctx): Promise<GenerateKeysOutput> {
    const { spec, dirs } = ctx;
    const cid = chainId(spec);
    fs.mkdirSync(dirs.secrets, { recursive: true, mode: 0o700 });

    // SSH keypair — user-supplied public key wins (spec §4 security.sshPublicKey)
    let sshPublicKey = spec.security.sshPublicKey;
    if (!sshPublicKey) {
      const pair = generateSshKeypair(`launch-${ctx.launchId}`);
      writeSecretFile(path.join(dirs.secrets, "ssh_ed25519.pem"), pair.privateKeyPem);
      fs.writeFileSync(path.join(dirs.secrets, "ssh_ed25519.pub"), pair.publicKeyOpenssh);
      sshPublicKey = pair.publicKeyOpenssh;
    }

    // age keypair for headscale backup (§3)
    const age = generateAgeKeypair();
    writeSecretFile(
      path.join(dirs.secrets, "age.txt"),
      `# recipient: ${age.recipient}\n${age.identity}\n`,
    );

    // Node homes: init creates node_key, priv_validator_key, genesis skeleton
    const nodeIds: Record<string, string> = {};
    const consensusPubkeys: Record<string, string> = {};
    for (const node of nodes(spec)) {
      const home = dirs.node(node.key);
      if (!fs.existsSync(path.join(home, "config", "node_key.json"))) {
        await sparkdreamd([
          "init",
          node.moniker,
          "--chain-id",
          cid,
          "--default-denom",
          spec.token.bondDenom ?? spec.token.baseDenom,
          "--home",
          home,
        ]);
      }
      const { stdout } = await sparkdreamd(["comet", "show-node-id", "--home", home]);
      nodeIds[node.key] = stdout.trim();
      if (node.role === "validator") {
        // a spec-pinned pubkey (hardware tmkms signer, §3) wins over the
        // init-generated key: the device holds the private key, and the
        // binary derives every pubkey from priv_validator_key.json's
        // private half, so the init file is a vestigial placeholder
        const pinned = spec.topology.validators.consensusPubkeys?.[node.index];
        if (pinned) {
          consensusPubkeys[node.key] = pinned;
          continue;
        }
        const { stdout: pub } = await sparkdreamd(["comet", "show-validator", "--home", home]);
        consensusPubkeys[node.key] = (JSON.parse(pub) as { key: string }).key;
      }
    }

    const accounts = await createNamedAccounts(ctx);

    return { nodeIds, accounts, consensusPubkeys, sshPublicKey, ageRecipient: age.recipient };
  },
};

/**
 * Operator + generated accounts in the master keyring (test backend), with
 * their mnemonics persisted to secrets/. Shared by generate-keys and the
 * reset-chain fleet op, which wipes the keyring first and reruns this
 * against the (possibly edited) account list.
 */
export async function createNamedAccounts(ctx: StepCtx): Promise<Record<string, string>> {
  const { spec, dirs } = ctx;
  const accounts: Record<string, string> = {};
  const addAccount = async (name: string) => {
    const { stdout } = await sparkdreamd([
      "keys",
      "add",
      name,
      "--keyring-backend",
      "test",
      "--home",
      masterHome(ctx),
      "--output",
      "json",
    ]);
    const parsed = JSON.parse(stdout) as { address: string; mnemonic: string };
    if (!parsed.address.startsWith(spec.network.bech32Prefix + "1")) {
      throw new Error(
        `binary produced address ${parsed.address} but spec.network.bech32Prefix is ` +
          `"${spec.network.bech32Prefix}" — fix the spec (the chain binary's prefix is baked in)`,
      );
    }
    accounts[name] = parsed.address;
    return parsed;
  };

  const mnemonics: Record<string, string> = {};
  const operators = spec.topology.validators.operators;
  for (let v = 0; v < spec.topology.validators.count; v++) {
    if (Array.isArray(operators)) {
      // external operators (§3): address supplied, key never exists here
      accounts[`op-val-${v}`] = operators[v]!;
    } else {
      const parsed = await addAccount(`op-val-${v}`);
      mnemonics[`op-val-${v}`] = parsed.mnemonic;
    }
  }
  for (const acct of spec.accounts.initial) {
    if (acct.generate) {
      const parsed = await addAccount(`acct-${acct.name}`);
      mnemonics[`acct-${acct.name}`] = parsed.mnemonic;
    }
  }
  // a chain reset rebuilds every account but the bridge and scanner
  // operators': the running daemons carry their addresses (SDA_GRANTER,
  // CS_GRANTER, and the scanner's feed), so they keep their keys. The
  // relayer keeps its key too: the same mnemonic holds its gas on the other
  // chains it relays to, which a reset of this one does not touch (a new
  // one stranded those balances and asked for gas there again)
  const mnemonicsFile = path.join(dirs.secrets, "mnemonics.json");
  const previous: Record<string, string> = fs.existsSync(mnemonicsFile) ? JSON.parse(readSecretFile(mnemonicsFile)) : {};
  if (previous[BRIDGE_OPERATOR]) mnemonics[BRIDGE_OPERATOR] = previous[BRIDGE_OPERATOR];
  if (previous[SCANNER_OPERATOR]) mnemonics[SCANNER_OPERATOR] = previous[SCANNER_OPERATOR];
  if (previous[RELAYER_ACCOUNT]) mnemonics[RELAYER_ACCOUNT] = previous[RELAYER_ACCOUNT];
  // Plaintext on local disk for M1; M6 moves this into encrypted db columns.
  writeSecretFile(mnemonicsFile, JSON.stringify(mnemonics, null, 2));
  // the relayer's key (cosmjs-derived: other chains need other prefixes, so
  // the keyring's single prefix cannot make it); funded in genesis
  // the fleet's bridge (its Mastodon's sidecar or a standalone one) bonds
  // with the operator's own key; funded in genesis
  if (fleetBridge(spec)) {
    accounts[BRIDGE_OPERATOR] = await ensureBridgeOperatorKey(dirs.secrets, masterHome(ctx));
  }
  // the scanner bonds as a content-scanner operator with its own key; funded
  // in genesis
  if (spec.topology.components.scanner?.enabled) {
    accounts[SCANNER_OPERATOR] = await ensureScannerOperatorKey(dirs.secrets, masterHome(ctx));
  }
  if (spec.topology.components.relayer?.enabled) {
    const mnemonic = await ensureRelayerMnemonic(dirs.secrets);
    accounts[RELAYER_ACCOUNT] = await relayerAddress(mnemonic, {
      bech32Prefix: spec.network.bech32Prefix,
      hdPath: "m/44'/118'/0'/0/0",
    });
  }
  return accounts;
}

export const buildGenesisStep: StepDef = {
  name: "build-genesis",
  async run(ctx) {
    // join mode: the chain exists — download + verify its genesis instead
    // of building one (same output shape, so consumers don't branch)
    if (ctx.spec.join) return fetchJoinGenesis(ctx);
    const keys = ctx.output<GenerateKeysOutput>("generate-keys");
    if (!keys) throw new Error("generate-keys output missing");
    return buildGenesisFiles(ctx, keys);
  },
};

/**
 * The genesis pipeline (§5 step 3): reference overlay + members + chain
 * params onto the master's init skeleton, genesis accounts, one gentx per
 * validator (locally signed or browser-signed with verification), collect,
 * validate, distribute to every node home. Shared by build-genesis and the
 * reset-chain fleet op, which re-runs it against a fresh skeleton under
 * the same chain-id.
 */
export async function buildGenesisFiles(
  ctx: StepCtx,
  keys: GenerateKeysOutput,
): Promise<{ chainId: string; genesisSha256: string; gentxCount: number }> {
  const { spec, dirs } = ctx;
  const cid = chainId(spec);
  const master = masterHome(ctx);
  const genesisPath = path.join(master, "config", "genesis.json");
  const bondDenom = spec.token.bondDenom ?? spec.token.baseDenom;

  // 1. reference-network genesis overlay, then spec overrides on top
  const genesis = JSON.parse(fs.readFileSync(genesisPath, "utf8"));
  const reference = JSON.parse(
    fs.readFileSync(referenceGenesisPath(spec.network.type), "utf8"),
  );
  // A relaunch on the image's compiled-in founders must place them where
  // the image expects, or they start without seat, name and handles.
  assertCompiledFoundersMatch(spec, reference, imageSemver(spec.images.sparkdreamd) ?? undefined);
  assertNoSeasonUsername(spec, reference, imageSemver(spec.images.sparkdreamd) ?? undefined);
  assertMemberNames(spec, reference, imageSemver(spec.images.sparkdreamd) ?? undefined);
  applyReferenceGenesis(genesis, reference, spec);
  applyGenesisMembers(genesis, reference, spec, keys.accounts);
  applyMemberNames(genesis, spec, keys.accounts);
  applyFoundingMembers(genesis, spec, keys.accounts);
  applyChainParams(genesis, spec);
  // Nothing address-keyed may survive the overlay unless the spec asked for
  // it. Runs before any genesis account is added, so everything present is
  // either a module address or something the four calls above placed.
  assertNoReferenceAccounts(genesis, reference, [
    ...Object.values(keys.accounts),
    ...spec.accounts.initial.map((a) => a.address).filter((a): a is string => Boolean(a)),
  ]);
  fs.writeFileSync(genesisPath, JSON.stringify(genesis, null, 2));

  // 2. genesis accounts: initial allocations + operator self-delegation
  //    funds. Idempotent: this step re-runs after every gentx pause in
  //    external-operator mode, so skip accounts already present.
  const hasAccount = (address: string): boolean => {
    const g = JSON.parse(fs.readFileSync(genesisPath, "utf8"));
    return (g.app_state?.bank?.balances ?? []).some((b: any) => b.address === address);
  };
  const addGenesisAccount = async (address: string, amount: string) => {
    if (hasAccount(address)) return;
    await sparkdreamd([
      "genesis",
      "add-genesis-account",
      address,
      `${amount}${spec.token.baseDenom}`,
      "--home",
      master,
    ]);
  };

  for (const acct of spec.accounts.initial) {
    const address = acct.address ?? keys.accounts[`acct-${acct.name}`];
    if (!address) throw new Error(`no address for account ${acct.name}`);
    await addGenesisAccount(address, acct.amount);
  }
  for (let v = 0; v < spec.topology.validators.count; v++) {
    await addGenesisAccount(
      keys.accounts[`op-val-${v}`]!,
      spec.accounts.validatorSelfDelegation,
    );
  }
  // the relayer pays gas for every packet this chain's side submits
  const bridgeOperator = keys.accounts[BRIDGE_OPERATOR];
  const bridge = fleetBridge(spec)?.link;
  if (bridgeOperator && bridge) {
    await addGenesisAccount(bridgeOperator, bridge.genesisBalance);
  }
  const scannerOperator = keys.accounts[SCANNER_OPERATOR];
  const scanner = spec.topology.components.scanner;
  if (scannerOperator && scanner?.enabled) {
    await addGenesisAccount(scannerOperator, scanner.genesisBalance);
  }
  const relayerAccount = keys.accounts[RELAYER_ACCOUNT];
  if (relayerAccount && spec.topology.components.relayer?.enabled) {
    await addGenesisAccount(relayerAccount, spec.topology.components.relayer.genesisBalance);
  }

  // 2b. community pool — after accounts (it appends the distribution
  //     module account and extends supply); idempotent across gentx pauses
  if (spec.accounts.communityPool) {
    const withPool = JSON.parse(fs.readFileSync(genesisPath, "utf8"));
    applyCommunityPool(withPool, spec);
    fs.writeFileSync(genesisPath, JSON.stringify(withPool, null, 2));
  }

  // 3. one gentx per validator — locally signed (generated operators) or
  //    browser-signed with verification (external operators, §5 step 3b)
  const gentxDir = path.join(master, "config", "gentx");
  fs.mkdirSync(gentxDir, { recursive: true });
  const operators = spec.topology.validators.operators;
  for (let v = 0; v < spec.topology.validators.count; v++) {
    const home = dirs.node(`val-${v}`);
    if (v !== 0) {
      fs.copyFileSync(genesisPath, path.join(home, "config", "genesis.json"));
    }
    const outputDocument = path.join(gentxDir, `gentx-val-${v}.json`);

    if (Array.isArray(operators)) {
      const inputs: GentxInputs = {
        spec,
        valIndex: v,
        operatorAddress: operators[v]!,
        consensusPubkey: keys.consensusPubkeys[`val-${v}`]!,
        nodeId: keys.nodeIds[`val-${v}`]!,
        chainId: cid,
      };
      const signDoc = buildGentxSignDoc(inputs);
      const responseJson = ctx.requireGentx(v, operators[v]!, JSON.stringify(signDoc));
      const response = JSON.parse(responseJson) as GentxSignResponse;
      const verdict = await verifySignedDoc(signDoc, response, operators[v]!);
      if (!verdict.ok) {
        // never let a bad signature into genesis — it bricks block 1
        ctx.db.resetGentx(ctx.launchId, v);
        throw new Error(`gentx signature for validator ${v} rejected: ${verdict.reason}`);
      }
      fs.writeFileSync(outputDocument, assembleGentxJson(inputs, response));
      continue;
    }

    const commission = commissionFlags(spec);
    // spec-pinned consensus key (hardware signer, §3): the binary's `genesis
    // gentx` derives the pubkey from priv_validator_key.json's PRIVATE half
    // (show-validator ignores the file's pub_key field — verified against the
    // binary), so it cannot pin a key whose private half lives in an HSM.
    // Assemble the gentx like the external-operator path, but sign locally:
    // `tx sign --offline` with the master keyring, the same amino fidelity,
    // verified by the same verifySignedDoc before it may touch genesis.
    const pinned = spec.topology.validators.consensusPubkeys?.[v];
    if (pinned) {
      const inputs: GentxInputs = {
        spec,
        valIndex: v,
        operatorAddress: keys.accounts[`op-val-${v}`]!,
        consensusPubkey: pinned,
        nodeId: keys.nodeIds[`val-${v}`]!,
        chainId: cid,
      };
      const signDoc = buildGentxSignDoc(inputs);
      const unsignedPath = path.join(gentxDir, `unsigned-val-${v}.json`);
      fs.writeFileSync(unsignedPath, unsignedTxJsonFromSignDoc(signDoc));
      const { stdout: signedJson } = await sparkdreamd([
        "tx",
        "sign",
        unsignedPath,
        "--from",
        `op-val-${v}`,
        "--keyring-backend",
        "test",
        "--keyring-dir",
        master,
        "--home",
        master,
        "--offline",
        "--chain-id",
        cid,
        "--account-number",
        "0",
        "--sequence",
        "0",
        "--sign-mode",
        "amino-json",
        "--yes",
      ]);
      const response = gentxResponseFromSignedTx(signedJson, signDoc);
      const verdict = await verifySignedDoc(signDoc, response, keys.accounts[`op-val-${v}`]!);
      if (!verdict.ok) {
        throw new Error(`locally signed gentx for validator ${v} rejected: ${verdict.reason}`);
      }
      fs.writeFileSync(outputDocument, assembleGentxJson(inputs, response));
      continue;
    }
    await sparkdreamd([
      "genesis",
      "gentx",
      `op-val-${v}`,
      `${spec.accounts.validatorSelfDelegation}${bondDenom}`,
      "--chain-id",
      cid,
      "--moniker",
      validatorMoniker(spec, v),
      "--commission-rate",
      commission.rate,
      "--commission-max-rate",
      commission.maxRate,
      "--commission-max-change-rate",
      commission.maxChangeRate,
      "--home",
      home,
      "--keyring-backend",
      "test",
      "--keyring-dir",
      master,
      "--output-document",
      outputDocument,
    ]);
  }

  // 4. collect + validate, then distribute the final genesis everywhere.
  //    collect-gentxs also rewrites the home's persistent_peers from the
  //    gentx memos, which name each validator itself at 127.0.0.1:26656, so
  //    the master validator ends up peering only with itself. On a first
  //    launch render-configs runs later and overwrites it, but the reset op
  //    re-runs this on a home already rendered and re-packs it into the
  //    bundle a relaunch boots from. Seen live: a reset testnet validator
  //    never dialed its sentry again, and the sentry's backoff left the
  //    public RPC frozen for hours after a mesh blip.
  const masterConfig = path.join(master, "config", "config.toml");
  const configBefore = fs.existsSync(masterConfig) ? fs.readFileSync(masterConfig) : null;
  await sparkdreamd(["genesis", "collect-gentxs", "--home", master]);
  if (configBefore) fs.writeFileSync(masterConfig, configBefore);
  await sparkdreamd(["genesis", "validate", genesisPath]);
  for (const node of nodes(spec)) {
    if (node.key === masterKey) continue;
    fs.copyFileSync(genesisPath, path.join(dirs.node(node.key), "config", "genesis.json"));
  }

  const final = JSON.parse(fs.readFileSync(genesisPath, "utf8"));
  return {
    chainId: cid,
    genesisSha256: await sha256File(genesisPath),
    gentxCount: (final.app_state?.genutil?.gen_txs ?? []).length,
  };
}

async function sha256File(p: string): Promise<string> {
  const { createHash } = await import("node:crypto");
  return createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}

export const renderConfigsStep: StepDef = {
  name: "render-configs",
  async run(ctx) {
    const keys = ctx.output<GenerateKeysOutput>("generate-keys");
    if (!keys) throw new Error("generate-keys output missing");
    const topo = resolveTopology(ctx.spec);
    // join mode: sentries boot with [statesync] pointed at the network —
    // the trust anchor is resolved live, cross-checked across two RPCs
    const stateSync = ctx.spec.join ? await resolveStateSyncTrust(ctx) : undefined;
    for (const node of nodes(ctx.spec)) {
      renderNodeConfigs({
        spec: ctx.spec,
        node,
        home: ctx.dirs.node(node.key),
        nodeIds: keys.nodeIds,
        topology: topo,
        tailnetIpPlaceholder: placeholder.tailnetIp,
        ...(stateSync ? { join: { peers: ctx.spec.join!.peers, stateSync } } : {}),
      });
    }
    return { rendered: nodes(ctx.spec).map((n) => n.key), ...(stateSync ? { stateSync } : {}) };
  },
};

export const packageNodeDataStep: StepDef = {
  name: "package-node-data",
  async run(ctx) {
    const { spec, dirs } = ctx;
    fs.mkdirSync(dirs.bundles, { recursive: true });
    const bundles: Record<string, string> = {};
    for (const node of nodes(spec)) {
      const out = path.join(dirs.bundles, `${node.key}.tgz`);
      const args = ["czf", out, "-C", dirs.node(node.key)];
      // tmkms mode: consensus keys never leave the launcher (§3)
      if (node.role === "validator" && spec.security.keyMode === "tmkms") {
        args.push("--exclude", "config/priv_validator_key.json");
      }
      // keyring + gentx are launcher-side artifacts, not node runtime state
      args.push("--exclude", "config/gentx", "--exclude", "keyring-test", "config", "data");
      await run("tar", args);
      bundles[node.key] = out;
    }
    return { bundles };
  },
};

export const renderSdlsStep: StepDef = {
  name: "render-sdls",
  async run(ctx) {
    const keys = ctx.output<GenerateKeysOutput>("generate-keys");
    if (!keys) throw new Error("generate-keys output missing");
    fs.mkdirSync(ctx.dirs.sdl, { recursive: true });
    const topo = resolveTopology(ctx.spec);
    const written: string[] = [];
    for (const node of nodes(ctx.spec)) {
      const outPath = path.join(ctx.dirs.sdl, `${node.key}.yaml`);
      renderNodeSdl({
        spec: ctx.spec,
        node,
        topology: topo,
        sshPublicKey: keys.sshPublicKey,
        outPath,
        placeholder,
      });
      written.push(outPath);
    }
    for (const component of serviceComponents(ctx.spec)) {
      const outPath = path.join(ctx.dirs.sdl, `${component.key}.yaml`);
      renderComponentSdl({
        spec: ctx.spec,
        peerChains: sisterChainApis(ctx.db, ctx.launchId, ctx.spec),
        component,
        sshPublicKey: keys.sshPublicKey,
        outPath,
        placeholder,
        peerTailnetIp: (peer) => servingPeerRow(ctx.db, ctx.launchId, peer)?.tailnet_ip ?? undefined,
        secretsDir: ctx.dirs.secrets,
        resolveFleet: fleetResolver(ctx),
        launchId: ctx.launchId,
      });
      written.push(outPath);
    }
    return { written };
  },
};

/**
 * A services fleet's keys: no nodes, no accounts, no chain binary. The SSH
 * key (for a component that runs sshd) and the age identity the rest of the
 * launcher expects; the output keeps generate-keys' shape so later steps
 * and the fleet read it the same way.
 */
export const generateServicesKeysStep: StepDef = {
  name: "generate-keys",
  async run(ctx): Promise<GenerateKeysOutput> {
    const { spec, dirs } = ctx;
    fs.mkdirSync(dirs.secrets, { recursive: true, mode: 0o700 });
    let sshPublicKey = spec.security.sshPublicKey;
    if (!sshPublicKey) {
      const pair = generateSshKeypair(`launch-${ctx.launchId}`);
      writeSecretFile(path.join(dirs.secrets, "ssh_ed25519.pem"), pair.privateKeyPem);
      fs.writeFileSync(path.join(dirs.secrets, "ssh_ed25519.pub"), pair.publicKeyOpenssh);
      sshPublicKey = pair.publicKeyOpenssh;
    }
    const age = generateAgeKeypair();
    writeSecretFile(path.join(dirs.secrets, "age.txt"), `# recipient: ${age.recipient}\n${age.identity}\n`);
    return { nodeIds: {}, accounts: {}, consensusPubkeys: {}, sshPublicKey, ageRecipient: age.recipient };
  },
};

export function phaseASteps(): StepDef[] {
  return [
    validateSpecStep,
    prepareChainAssetsStep,
    generateKeysStep,
    buildGenesisStep,
    renderConfigsStep,
    packageNodeDataStep,
    renderSdlsStep,
    // estimate-costs is M2: it needs live Akash market data.
  ];
}

export type { LaunchSpec, NodeRef };
export { tunnelPort };
