import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "js-yaml";
import { describe, expect, it } from "vitest";
import { checkSpec, testnetSpecInput } from "@sparkdream/launch-spec";
import { renderComponentSdl } from "../src/render-component-sdl.js";

const URL = "https://my-bucket.example/mirror/sparkdream-test-1/status.json";

function specInput(frontend: Record<string, unknown> = {}): unknown {
  return testnetSpecInput({
    topology: {
      validators: { count: 1 },
      sentries: { count: 1 },
      components: {
        explorer: { enabled: false },
        frontend: { enabled: true, domain: "app.sparkdream.io", ...frontend },
        hub: { enabled: false },
      },
      publicEndpoints: { api: "api.sparkdream.io", rpc: "rpc.sparkdream.io" },
      headscale: { domain: "headscale.sparkdream.io" },
    },
  });
}

function frontendEnv(input: unknown): string[] {
  const check = checkSpec(input);
  expect(check.errors).toEqual([]);
  const spec = check.spec!;
  const outPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "frontend-mirror-")), "frontend.yaml");
  renderComponentSdl({
    spec,
    component: { key: "frontend", image: spec.images.frontend, domain: "app.sparkdream.io" },
    outPath,
  } as any);
  const sdl = yaml.load(fs.readFileSync(outPath, "utf8")) as any;
  return sdl.services.frontend.env as string[];
}

describe("frontend archive mirror status", () => {
  it("renders the address the spec gives", () => {
    expect(frontendEnv(specInput({ archiveMirrorStatusUrl: URL }))).toContain(`ARCHIVE_MIRROR_STATUS_URL=${URL}`);
  });

  it("renders nothing without it, so the UI shows no mirror card", () => {
    expect(frontendEnv(specInput()).some((e) => e.startsWith("ARCHIVE_MIRROR_STATUS_URL="))).toBe(false);
  });

  it("refuses an address that is not an https .json file", () => {
    for (const bad of ["http://my-bucket.example/status.json", "https://my-bucket.example/mirror/", "status.json"]) {
      const res = checkSpec(specInput({ archiveMirrorStatusUrl: bad }));
      expect(res.errors.map((e) => e.path)).toContain("topology.components.frontend.archiveMirrorStatusUrl");
    }
  });
});
