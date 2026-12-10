import { describe, expect, it } from "vitest";
import {
  probeManifest,
  probeManifests,
  upgradeBlockers,
  upgradeWarnings,
  type ManifestProbeDeps,
} from "../src/manifest-probe.js";

const REFUSED = new Error('HTTP 422 from https://provider.zenith.example:8443: manifest version validation failed');

const target = (key: string) => ({ key, dseq: `1${key.length}00`, host_uri: `https://provider.${key}.example:8443` });

function deps(over: Partial<ManifestProbeDeps> & { sent?: string[] } = {}): ManifestProbeDeps & { sent: string[]; slept: number[] } {
  const sent = over.sent ?? [];
  const slept: number[] = [];
  return {
    sent,
    slept,
    deploymentInfo: async () => ({ state: "active", hash: "aGFzaA==" }),
    artifacts: () => ({ manifestJson: '[{"name":"dcloud"}]', hash: "aGFzaA==" }),
    sendManifest: async (_host, dseq) => {
      sent.push(dseq);
    },
    sleep: async (ms) => {
      slept.push(ms);
    },
    ...over,
  };
}

describe("probing whether a provider takes manifests", () => {
  it("re-sends the manifest the deployment already runs, and a provider that validates it is tracking", async () => {
    const d = deps();
    const result = await probeManifest(d, "akash1owner", target("val-0"));
    expect(result).toMatchObject({ key: "val-0", status: "accepted" });
    expect(d.sent).toEqual([target("val-0").dseq]);
  });

  it("a provider that refuses the version the chain carries, twice, is not tracking the deployment", async () => {
    let calls = 0;
    const d = deps({
      sendManifest: async () => {
        calls++;
        throw REFUSED;
      },
    });
    const result = await probeManifest(d, "akash1owner", target("val-0"));
    expect(result.status).toBe("refused");
    expect(result.detail).toContain("not tracking the deployment");
    // asked again after a pause: one refusal can be a provider a few blocks behind
    expect(calls).toBe(2);
    expect(d.slept).toHaveLength(1);
  });

  it("a provider that refuses once and then validates is only catching up", async () => {
    let calls = 0;
    const d = deps({
      sendManifest: async () => {
        if (++calls === 1) throw REFUSED;
      },
    });
    expect((await probeManifest(d, "akash1owner", target("val-0"))).status).toBe("accepted");
  });

  it("any other failure is an unreachable provider, said in its own words", async () => {
    const d = deps({
      sendManifest: async () => {
        throw new Error("connect ETIMEDOUT 203.0.113.7:8443");
      },
    });
    expect(await probeManifest(d, "akash1owner", target("sentry-0"))).toMatchObject({
      status: "unreachable",
      detail: "connect ETIMEDOUT 203.0.113.7:8443",
    });
  });

  it("never sends a manifest that is not the deployment's on-chain version", async () => {
    const d = deps({ deploymentInfo: async () => ({ state: "active", hash: "b3RoZXI=" }) });
    const result = await probeManifest(d, "akash1owner", target("val-0"));
    expect(result.status).toBe("skipped");
    expect(result.detail).toContain("would change the deployment");
    expect(d.sent).toEqual([]);
  });

  it("skips what it cannot be sure of: no SDL, a silent Akash API, a closed deployment", async () => {
    const none = deps({ artifacts: () => undefined });
    expect((await probeManifest(none, "akash1owner", target("val-0"))).detail).toContain("holds no SDL");

    const broken = deps({
      artifacts: () => {
        throw new Error("ENOENT: no such file");
      },
    });
    expect((await probeManifest(broken, "akash1owner", target("val-0"))).detail).toContain("could not be read");

    const silent = deps({ deploymentInfo: async () => undefined });
    expect((await probeManifest(silent, "akash1owner", target("val-0"))).detail).toContain("did not answer");

    const failing = deps({
      deploymentInfo: async () => {
        throw new Error("fetch failed");
      },
    });
    expect((await probeManifest(failing, "akash1owner", target("val-0"))).status).toBe("skipped");

    const closed = deps({ deploymentInfo: async () => ({ state: "closed", hash: "aGFzaA==" }) });
    const result = await probeManifest(closed, "akash1owner", target("val-0"));
    expect(result.detail).toContain("is closed");
    for (const d of [none, broken, silent, failing, closed]) expect(d.sent).toEqual([]);
  });

  it("probes every component it is given, in order", async () => {
    const d = deps();
    const results = await probeManifests(d, "akash1owner", [target("val-0"), target("sentry-0"), target("sentry-1")]);
    expect(results.map((r) => `${r.key}:${r.status}`)).toEqual(["val-0:accepted", "sentry-0:accepted", "sentry-1:accepted"]);
  });
});

describe("what a probe means for a halt upgrade", () => {
  const result = (key: string, status: "accepted" | "refused" | "unreachable" | "skipped", detail?: string) => ({
    key,
    dseq: "4200",
    hostUri: `https://provider.${key}.example:8443`,
    status,
    ...(detail ? { detail } : {}),
  });

  it("a refusing validator stops the upgrade: the chain would stay halted on it", () => {
    const blockers = upgradeBlockers([result("val-0", "refused"), result("sentry-0", "accepted")]);
    expect(blockers).toHaveLength(1);
    expect(blockers[0]).toContain("val-0");
    expect(blockers[0]).toContain("leaving the chain halted at the upgrade height");
  });

  it("a refusing sentry, an unreachable provider and an unchecked node are warnings", () => {
    const results = [
      result("val-0", "unreachable", "connect ETIMEDOUT"),
      result("sentry-0", "refused"),
      result("sentry-1", "skipped", "the launcher holds no SDL for it"),
    ];
    expect(upgradeBlockers(results)).toEqual([]);
    const warnings = upgradeWarnings(results);
    expect(warnings).toHaveLength(3);
    expect(warnings[0]).toContain("the chain stays halted");
    expect(warnings[1]).toContain("would stay on the old image");
    expect(warnings[2]).toContain("not checked");
  });

  it("clean probes say nothing", () => {
    const results = [result("val-0", "accepted"), result("sentry-0", "accepted")];
    expect(upgradeBlockers(results)).toEqual([]);
    expect(upgradeWarnings(results)).toEqual([]);
  });
});
