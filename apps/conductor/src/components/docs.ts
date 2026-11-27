import type { ComponentDescriptor, RenderInput, SdlResources } from "./types.js";

// nginx serving a prebuilt static bundle: pages and the search index are
// plain files, and searching runs in the visitor's browser
const resources: SdlResources = {
  cpu: { units: 0.25 },
  memory: { size: "256Mi" },
  storage: [{ size: "512Mi" }],
};

/**
 * The documentation site: the sparkdream-docs repo's Starlight build behind
 * nginx on port 80. Its settings (the site's address, the chain release whose
 * docs it carries) are baked in at image build time, so the deployment
 * carries no env and nothing chain-specific.
 */
function render(input: RenderInput) {
  const { component } = input;
  return {
    docs: {
      service: {
        image: component.image,
        expose: [{ port: 80, as: 80, accept: [component.domain!], to: [{ global: true }] }],
      },
      resources,
    },
  };
}

export const docs: ComponentDescriptor = {
  key: "docs",
  render,
  resources: () => [resources],
  imageServices: ["docs"],
  shellService: "docs",
  tunnels: () => [],
  envRefresh: "rerender",
  retargetEnv: () => ({}),
};
