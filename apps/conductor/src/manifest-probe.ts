import { isManifestVersionRejected } from "./akash/client.js";

/**
 * Whether a provider would take a new manifest for a deployment, asked before
 * an upgrade depends on it.
 *
 * A provider that tracks a deployment holds the deployment's on-chain version
 * and validates a manifest with that hash cleanly, changing nothing (see
 * isManifestVersionRejected). So re-sending the manifest a component already
 * runs costs no transaction and no restart, and a provider that answers it
 * with "manifest version validation failed" has stopped tracking the
 * deployment: it will refuse the next manifest too, and the container goes on
 * running the old image.
 *
 * On 2026-12-09 the devnet's validator sat on such a provider through the
 * v1.1.4 plan upgrade: the chain halted at the plan height, the sentry took
 * the new image, the validator's provider refused its manifest, and the chain
 * stayed down until the validator was moved by hand. The same provider had
 * failed lease-shell checks twice that morning.
 *
 * The probe says what a provider does now. It cannot promise the provider
 * will see the next update, so a clean probe lowers the risk of an upgrade
 * and does not remove it.
 */

export type ManifestProbeStatus =
  /** the provider validated the manifest: it tracks the deployment */
  | "accepted"
  /** "manifest version validation failed": the provider's view disagrees with the chain's */
  | "refused"
  /** the provider did not answer, or answered with another error */
  | "unreachable"
  /** not asked: nothing sure could be sent (see detail) */
  | "skipped";

export interface ManifestProbeResult {
  key: string;
  dseq: string;
  hostUri: string;
  status: ManifestProbeStatus;
  detail?: string;
}

/** The component fields a probe reads (a FleetComponentRow has them). */
export interface ProbeTarget {
  key: string;
  dseq: string;
  host_uri: string;
}

export interface ManifestProbeDeps {
  /** The deployment as the chain holds it; undefined when the LCD does not answer. */
  deploymentInfo(owner: string, dseq: string): Promise<{ state: string; hash?: string } | undefined>;
  /** PUT the manifest to the provider. */
  sendManifest(hostUri: string, dseq: string, manifestJson: string): Promise<void>;
  /** The manifest the launcher holds for the component and its version (base64 sha256), or undefined. */
  artifacts(key: string): { manifestJson: string; hash: string } | undefined;
  sleep?(ms: number): Promise<void>;
}

/** A second refusal this long after the first is not a provider a few blocks behind. */
const RECHECK_MS = 20_000;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 300);

/**
 * Probe one component. Only a manifest whose hash is the deployment's
 * on-chain version is ever sent: that is the one a tracking provider accepts
 * without changing anything. When the launcher's copy differs from the chain
 * (an update signed and not yet pushed, an SDL edited by hand) the probe is
 * skipped, since sending it would be an update, not a question.
 */
export async function probeManifest(
  deps: ManifestProbeDeps,
  owner: string,
  target: ProbeTarget,
): Promise<ManifestProbeResult> {
  const base = { key: target.key, dseq: target.dseq, hostUri: target.host_uri };
  let artifacts: { manifestJson: string; hash: string } | undefined;
  try {
    artifacts = deps.artifacts(target.key);
  } catch (e) {
    return { ...base, status: "skipped", detail: `its SDL could not be read (${errorText(e)})` };
  }
  if (!artifacts) return { ...base, status: "skipped", detail: "the launcher holds no SDL for it" };

  const onChain = await deps.deploymentInfo(owner, target.dseq).catch(() => undefined);
  if (!onChain) return { ...base, status: "skipped", detail: "the Akash API did not answer for its deployment" };
  if (onChain.state !== "active") {
    return { ...base, status: "skipped", detail: `its deployment is ${onChain.state}, not active` };
  }
  if (onChain.hash !== artifacts.hash) {
    return {
      ...base,
      status: "skipped",
      detail: "the deployment's on-chain version is not the manifest the launcher holds, so sending it would change the deployment",
    };
  }

  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 1; ; attempt++) {
    try {
      await deps.sendManifest(target.host_uri, target.dseq, artifacts.manifestJson);
      return { ...base, status: "accepted" };
    } catch (e) {
      if (!isManifestVersionRejected(e)) return { ...base, status: "unreachable", detail: errorText(e) };
      if (attempt >= 2) {
        return {
          ...base,
          status: "refused",
          detail:
            "the provider refuses the manifest this deployment already runs, at the version the chain carries: " +
            "it is not tracking the deployment and would refuse an upgrade's manifest the same way",
        };
      }
      await sleep(RECHECK_MS);
    }
  }
}

/** Probe several components, one after the other (a monitor pass is in no hurry). */
export async function probeManifests(
  deps: ManifestProbeDeps,
  owner: string,
  targets: ProbeTarget[],
): Promise<ManifestProbeResult[]> {
  const out: ManifestProbeResult[] = [];
  for (const target of targets) out.push(await probeManifest(deps, owner, target));
  return out;
}

const isValidator = (key: string): boolean => key.startsWith("val-");

/**
 * Why a halt upgrade must not start, from a probe of the chain's nodes: a
 * validator whose provider refuses manifests. The chain halts for the upgrade
 * and resumes on the validators alone, so that one node keeps it down. A
 * sentry in the same state only stays behind on the old image, and an
 * unreachable provider may be back by the time of the swap: both are
 * warnings (upgradeWarnings).
 */
export function upgradeBlockers(results: ManifestProbeResult[]): string[] {
  return results
    .filter((r) => r.status === "refused" && isValidator(r.key))
    .map(
      (r) =>
        `${r.key}: its provider (${r.hostUri}) is not tracking deployment ${r.dseq} and would refuse the new ` +
        "image's manifest, leaving the chain halted at the upgrade height. Relaunch it to another provider first",
    );
}

/** What a probe found that does not stop an upgrade but should be read before one. */
export function upgradeWarnings(results: ManifestProbeResult[]): string[] {
  const out: string[] = [];
  for (const r of results) {
    if (r.status === "refused" && !isValidator(r.key)) {
      out.push(
        `${r.key}: its provider (${r.hostUri}) is not tracking deployment ${r.dseq}; it would stay on the old ` +
          "image and off the chain after the upgrade. Relaunch it to another provider",
      );
    } else if (r.status === "unreachable") {
      out.push(
        `${r.key}: its provider (${r.hostUri}) did not take the question (${r.detail}); if it is still like ` +
          `this at the upgrade, ${isValidator(r.key) ? "the chain stays halted" : "it stays on the old image"}`,
      );
    } else if (r.status === "skipped") {
      out.push(`${r.key}: not checked, ${r.detail}`);
    }
  }
  return out;
}
