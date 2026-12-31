import { describe, expect, test } from "bun:test";
import { PROBE_KEYS } from "./conventions.ts";
import { discover, mergeDeclared, slackMcpAppManifestUrl, type ChatFn, type WebBackend } from "./discover.ts";
import type { DetectionResult } from "./detect.ts";

const web: WebBackend = {
  canSearch: true,
  search: async () => [],
  scrape: async () => "",
  sitemap: async () => [],
};

function baseDetection(content: string): DetectionResult {
  return {
    domain: "example.com",
    found: [PROBE_KEYS.llmsTxt],
    probed: [PROBE_KEYS.llmsTxt],
    mcp: [],
    llmsTxt: {
      url: "https://example.com/llms.txt",
      content,
    },
    errors: [],
  };
}

async function initialUserPrompt(detect: DetectionResult): Promise<string> {
  let prompt = "";
  const chat: ChatFn = async (messages) => {
    prompt = String((messages[1] as { content?: unknown }).content ?? "");
    return {
      message: { role: "assistant", content: null },
      toolCalls: [
        {
          id: "finish-1",
          name: "finish",
          arguments: {
            summary: "No public developer integration surfaces were found.",
            description: "Example is a test service.",
          },
        },
      ],
    };
  };

  await discover("example.com", detect, chat, web);
  return prompt;
}

function mcpDetection(overrides: Partial<DetectionResult["mcp"][number]>): DetectionResult {
  return {
    domain: "slack.com",
    found: ["mcp", "auth"],
    probed: [],
    mcp: [
      {
        url: "https://mcp.slack.com/mcp",
        source: "probe",
        auth: "oauth2",
        authorizationServer: "https://slack.com",
        ...overrides,
      },
    ],
    errors: [],
  };
}

async function discoverMcp(detect: DetectionResult): Promise<NonNullable<Awaited<ReturnType<typeof discover>>>> {
  const chat: ChatFn = async () => ({
    message: { role: "assistant", content: null },
    toolCalls: [
      {
        id: "cred-1",
        name: "record_credential",
        arguments: {
          id: "oauth",
          type: "oauth2",
          label: "OAuth 2.0",
          setup: "## OAuth 2.0 — self-onboarding\nPoint your MCP client at the server URL; the client registers automatically.",
        },
      },
      {
        id: "surface-1",
        name: "record_surface",
        arguments: {
          name: "Slack MCP server",
          type: "mcp",
          url: detect.mcp[0]?.url ?? "https://mcp.slack.com/mcp",
          authStatus: "required",
          auth: [
            {
              use: [{ id: "oauth", mechanics: { source: "well-known" } }],
              basis: { via: "discovered", evidence: ["https://docs.example.com/mcp"] },
            },
          ],
          basis: { via: "discovered", evidence: ["https://docs.example.com/mcp"] },
        },
      },
      {
        id: "finish-1",
        name: "finish",
        arguments: {
          summary: "Provides an MCP server.",
          description: "Example service.",
        },
      },
    ],
  });
  const result = await discover(detect.domain, detect, chat, web);
  if (!result) throw new Error("discover returned null");
  return result;
}

function setupFrom(result: NonNullable<Awaited<ReturnType<typeof discover>>>): string {
  return result.credentials.oauth?.setup ?? "";
}

function decodeSlackManifestFrom(url: string): any {
  const encoded = new URL(url).searchParams.get("manifest_json");
  if (!encoded) throw new Error("missing manifest_json");
  return JSON.parse(encoded);
}

describe("discover llms.txt seed facts", () => {
  test("inlines llms.txt content as a documentation index", async () => {
    const prompt = await initialUserPrompt(baseDetection("# Example docs\n- https://example.com/docs/api"));

    expect(prompt).toContain("The domain publishes an llms.txt at https://example.com/llms.txt — a plain-text index of its documentation. Contents:");
    expect(prompt).toContain("<<<llms.txt\n# Example docs\n- https://example.com/docs/api\n>>>");
    expect(prompt).not.toContain("fallback");
  });

  test("truncates inlined llms.txt content at the cap on a line boundary", async () => {
    const firstLine = "a".repeat(39_990);
    const partialLine = "this-line-must-not-appear";
    const prompt = await initialUserPrompt(baseDetection(`${firstLine}\n${partialLine}\n`));

    expect(prompt).toContain(`${firstLine}\n[llms.txt truncated at 40000 chars — full file at https://example.com/llms.txt]`);
    expect(prompt).not.toContain(partialLine);
  });
});

describe("detected MCP without a model-authored surface", () => {
  const url = "https://example.com/mcp";
  const finish: ChatFn = async () => ({
    message: { role: "assistant", content: null },
    toolCalls: [{ id: "done", name: "finish", arguments: { summary: "MCP server" } }],
  });
  const run = (auth?: string, extra?: Partial<DetectionResult>) =>
    discover("example.com", { ...baseDetection(""), mcp: [{ url, source: "api-catalog", auth }], ...extra }, finish, web);
  const domainOAuth = { auth: { oauth: { tokenEndpoint: "https://example.com/token" } } };

  test("anonymous initialize establishes neither OAuth nor tool access", async () => {
    for (const result of [await run("none"), await run("none", domainOAuth), await run("api_key")]) {
      expect(result?.surfaces[0]?.auth).toEqual({ status: "unknown" });
      expect(result?.credentials).toEqual({});
    }
  });

  test("retains explicit OAuth and the domain fallback for missing endpoint evidence", async () => {
    for (const result of [await run("oauth2"), await run(undefined, domainOAuth)]) {
      expect(result?.surfaces[0]?.auth.status).toBe("required");
      expect(result?.credentials.oauth?.type).toBe("oauth2");
    }
  });

  test("an anonymous handshake leaves room for owner-declared access", async () => {
    const source = "https://example.com/.well-known/integrations.json";
    const basis = { via: "declared", source } as const;
    const result = await run("none", {
      integrationsJson: {
        url: source,
        result: { version: 3, surfaces: [
          { type: "mcp", slug: "mcp", name: "MCP", url, basis, auth: { status: "none", basis } },
        ] },
      },
    });
    expect(result?.surfaces).toHaveLength(1);
    expect(result?.surfaces[0]?.auth).toEqual({ status: "none", basis });
    expect(result?.credentials).toEqual({});
  });
});

describe("discover MCP onboarding overrides", () => {
  test("binds detected MCP OAuth to the credential declared for that surface", async () => {
    const source = "https://samva.dev/.well-known/integrations.json";
    const detect: DetectionResult = {
      ...mcpDetection({
        url: "https://mcp.samva.dev/mcp",
        authorizationServer: "https://mcp.samva.dev",
        authorizationServerMetadataFetched: true,
        cimd: true,
      }),
      domain: "samva.dev",
      integrationsJson: {
        url: source,
        result: {
          version: 3,
          credentials: {
            samva_mcp_oauth: {
              type: "oauth2",
              label: "Samva MCP OAuth",
              setup: "Connect an OAuth-capable MCP client to the hosted MCP URL.",
            },
            samva_cli_oauth: {
              type: "oauth2",
              label: "Samva CLI login",
              setup: "Run `samva login` to complete the device flow.",
            },
          },
          surfaces: [
            {
              slug: "samva-mcp",
              name: "Samva hosted MCP",
              type: "mcp",
              url: "https://mcp.samva.dev/mcp",
              basis: { via: "declared", source },
              auth: {
                status: "required",
                entries: [
                  {
                    use: [{ id: "samva_mcp_oauth", mechanics: { source: "well-known" } }],
                    basis: { via: "declared", source },
                  },
                ],
              },
            },
            {
              slug: "samva-cli",
              name: "Samva CLI",
              type: "cli",
              command: "samva",
              basis: { via: "declared", source },
              auth: {
                status: "required",
                entries: [
                  {
                    use: [{ id: "samva_cli_oauth", mechanics: { source: "cli", command: "samva login" } }],
                    basis: { via: "declared", source },
                  },
                ],
              },
            },
          ],
        },
      },
    };
    const chat: ChatFn = async () => ({
      message: { role: "assistant", content: null },
      toolCalls: [
        {
          id: "cred-1",
          name: "record_credential",
          arguments: {
            id: "samva_cli_oauth",
            type: "oauth2",
            label: "Samva CLI login",
            setup: "Run `samva login` to complete the device flow.",
          },
        },
        {
          id: "finish-1",
          name: "finish",
          arguments: {
            summary: "Samva exposes MCP and CLI surfaces.",
            description: "Samva is an email API.",
          },
        },
      ],
    });

    const result = await discover(detect.domain, detect, chat, web);
    if (!result) throw new Error("discover returned null");
    const mcp = result.surfaces.find((surface) => surface.type === "mcp");

    expect(mcp?.auth.status).toBe("required");
    if (mcp?.auth.status !== "required") throw new Error("MCP auth was not required");
    expect(mcp.auth.entries[0]?.use[0]?.id).toBe("samva_mcp_oauth");
    expect(result.credentials.samva_mcp_oauth?.setup).toContain("Client ID Metadata Document");
    expect(result.credentials.samva_cli_oauth?.setup).toBe("Run `samva login` to complete the device flow.");
  });

  test("gives a detected MCP sign-in its own id when a declared CLI uses the declared one", async () => {
    const source = "https://samva.dev/.well-known/integrations.json";
    const setup = "Run `samva login` to complete the device flow.";
    const declared = (type: "mcp" | "cli") => ({ status: "required" as const, entries: [{ use: [{ id: "oauth", mechanics: type === "cli" ? { source: "cli" as const, command: "samva login" } : { source: "well-known" as const } }], basis: { via: "declared" as const, source } }] });
    const detect: DetectionResult = {
      ...mcpDetection({ url: "https://mcp.samva.dev/mcp", authorizationServer: "https://mcp.samva.dev", authorizationServerMetadataFetched: true, cimd: true }),
      domain: "samva.dev",
      integrationsJson: {
        url: source,
        result: {
          version: 3,
          credentials: { oauth: { type: "oauth2", label: "Samva login", setup } },
          surfaces: [
            { slug: "samva-mcp", name: "Samva hosted MCP", type: "mcp", url: "https://mcp.samva.dev/mcp", basis: { via: "declared", source }, auth: declared("mcp") },
            { slug: "samva-cli", name: "Samva CLI", type: "cli", command: "samva", basis: { via: "declared", source }, auth: declared("cli") },
          ],
        },
      },
    };
    const chat: ChatFn = async () => ({
      message: { role: "assistant", content: null },
      toolCalls: [{ id: "finish-1", name: "finish", arguments: { summary: "Samva exposes MCP and CLI surfaces.", description: "Samva is an email API." } }],
    });

    const result = await discover(detect.domain, detect, chat, web);
    if (!result) throw new Error("discover returned null");
    expect(result.credentials.oauth?.setup).toBe(setup);
  });

  test("rewrites Slack no-DCR MCP setup to manual registration with the manifest deep link", async () => {
    const result = await discoverMcp(mcpDetection({ authorizationServerMetadataFetched: true, dcr: false, cimd: false }));
    const setup = setupFrom(result);

    expect(setup).toContain("pre-registered app required");
    expect(setup).toContain("api.slack.com/apps?new_app=1");
    expect(setup).toContain("is_mcp_enabled");
  });

  test("generates a Slack manifest link with MCP enabled, scopes, and no callback-only fields", () => {
    const manifest = decodeSlackManifestFrom(slackMcpAppManifestUrl());

    expect(manifest.settings.is_mcp_enabled).toBe(true);
    expect(manifest.oauth_config.scopes.user).toHaveLength(26);
    expect(manifest.oauth_config.scopes.user).toContain("users:read.email");
    expect(manifest.oauth_config).not.toHaveProperty("redirect_urls");
    expect(manifest.settings).not.toHaveProperty("agent_view");
  });

  test("keeps DCR-capable MCP servers self-onboarding", async () => {
    const result = await discoverMcp(mcpDetection({ authorizationServerMetadataFetched: true, dcr: true, cimd: false }));
    const setup = setupFrom(result);

    expect(setup).toContain("self-onboarding");
    expect(setup).toContain("Dynamic Client Registration");
    expect(setup).not.toContain("pre-registered app required");
  });

  test("does not rewrite to manual when authorization server metadata was not fetched", async () => {
    const result = await discoverMcp(mcpDetection({ authorizationServerMetadataFetched: false, dcr: false, cimd: false }));
    const setup = setupFrom(result);

    expect(setup).toContain("client registers automatically");
    expect(setup).not.toContain("pre-registered app required");
  });

  test("uses generic manual setup for non-Slack no-DCR hosts", async () => {
    const result = await discoverMcp({
      ...mcpDetection({ url: "https://mcp.example.com/mcp", authorizationServer: "https://example.com", authorizationServerMetadataFetched: true, dcr: false, cimd: false }),
      domain: "example.com",
    });
    const setup = setupFrom(result);

    expect(setup).toContain("pre-registered app required");
    expect(setup).not.toContain("Slack MCP server access");
    expect(setup).not.toContain("api.slack.com/apps?new_app=1");
  });
});

describe("mergeDeclared", () => {
  const declaredSource = "https://acme.example/.well-known/integrations.json";
  const declaredBasis = { via: "declared", source: declaredSource } as const;

  function resultWith(surfaces: object[]): Parameters<typeof mergeDeclared>[0] {
    return {
      version: 3,
      domain: "acme.example",
      summary: "",
      credentials: {},
      surfaces,
    } as Parameters<typeof mergeDeclared>[0];
  }

  function detectionWith(surfaces: object[]): DetectionResult {
    return {
      ...baseDetection(""),
      integrationsJson: {
        url: declaredSource,
        result: { version: 3, credentials: {}, surfaces },
      },
    } as DetectionResult;
  }

  test("merges a declared surface into its discovered twin when only one carries a spec", () => {
    const r = resultWith([
      {
        type: "http",
        slug: "backend-api",
        name: "Backend API",
        url: "https://api.acme.example/v1",
        basis: { via: "discovered", evidence: [] },
        auth: { status: "unknown" },
      },
    ]);
    mergeDeclared(
      r,
      detectionWith([
        {
          type: "http",
          slug: "backend-api",
          name: "Backend API",
          url: "https://api.acme.example/v1",
          spec: "https://acme.example/specs/backend.yml",
          basis: declaredBasis,
          auth: { status: "unknown" },
        },
      ]),
    );

    expect(r.surfaces).toHaveLength(1);
    expect(r.surfaces[0].slug).toBe("backend-api");
    expect(r.surfaces[0].spec).toBe("https://acme.example/specs/backend.yml");
    expect(r.surfaces[0].basis.via).toBe("declared");
  });

  test("falls back to type+name when locator urls are templated differently", () => {
    const r = resultWith([
      {
        type: "http",
        slug: "frontend-api",
        name: "Frontend API",
        url: "https://{domain}.accounts.example",
        basis: { via: "discovered", evidence: [] },
        auth: { status: "unknown" },
      },
    ]);
    mergeDeclared(
      r,
      detectionWith([
        {
          type: "http",
          slug: "frontend-api",
          name: "Frontend API",
          url: "https://{frontend_api}",
          spec: "https://acme.example/specs/frontend.yml",
          basis: declaredBasis,
          auth: { status: "unknown" },
        },
      ]),
    );

    expect(r.surfaces).toHaveLength(1);
    expect(r.surfaces[0].spec).toBe("https://acme.example/specs/frontend.yml");
  });

  test("a trailing slash does not make a second surface", () => {
    const mcp = { type: "mcp", slug: "mcp", auth: { status: "unknown" } };
    const r = resultWith([{ ...mcp, name: "MCP server", url: "https://acme.example/mcp", basis: { via: "discovered", evidence: [] } }]);
    mergeDeclared(r, detectionWith([{ ...mcp, name: "Owner MCP", url: "https://acme.example/mcp/", basis: declaredBasis }]));
    expect(r.surfaces).toHaveLength(1);
  });

  test("still appends genuinely new declared surfaces", () => {
    const r = resultWith([
      {
        type: "http",
        slug: "backend-api",
        name: "Backend API",
        url: "https://api.acme.example/v1",
        basis: { via: "discovered", evidence: [] },
        auth: { status: "unknown" },
      },
    ]);
    mergeDeclared(
      r,
      detectionWith([
        {
          type: "http",
          slug: "platform-api",
          name: "Platform API",
          url: "https://api.acme.example/v1#platform",
          basis: declaredBasis,
          auth: { status: "unknown" },
        },
      ]),
    );

    expect(r.surfaces).toHaveLength(2);
    expect(r.surfaces.map((s) => s.slug)).toEqual(["backend-api", "platform-api"]);
  });

  test("does not merge distinct spec-bearing APIs that share a base url", () => {
    const r = resultWith([
      {
        type: "http",
        slug: "backend-api",
        name: "Backend API",
        url: "https://api.acme.example/v1",
        basis: { via: "discovered", evidence: [] },
        auth: { status: "unknown" },
      },
    ]);
    mergeDeclared(
      r,
      detectionWith([
        {
          type: "http",
          slug: "backend-api",
          name: "Backend API",
          url: "https://api.acme.example/v1",
          spec: "https://acme.example/specs/backend.yml",
          basis: declaredBasis,
          auth: { status: "unknown" },
        },
        {
          type: "http",
          slug: "platform-api",
          name: "Platform API",
          url: "https://api.acme.example/v1",
          spec: "https://acme.example/specs/platform.yml",
          basis: declaredBasis,
          auth: { status: "unknown" },
        },
      ]),
    );

    expect(r.surfaces.map((s) => s.slug)).toEqual(["backend-api", "platform-api"]);
    expect(r.surfaces[0].spec).toBe("https://acme.example/specs/backend.yml");
    expect(r.surfaces[1].spec).toBe("https://acme.example/specs/platform.yml");
  });
});

describe("MCP OAuth binding with multiple OAuth credentials", () => {
  const mcpUrl = "https://mcp.acme.example/mcp";
  const cliSession = {
    id: "cli_session",
    type: "oauth2",
    label: "Acme CLI session",
    setup: "Run `acme auth login` to authenticate the CLI through your browser.",
  };
  const mcpSession = {
    id: "mcp_session",
    type: "oauth2",
    label: "Acme MCP OAuth",
    setup: "Approve access in the browser.",
  };
  const discovered = { via: "discovered", evidence: ["https://docs.acme.example/cli"] };

  function serviceDetection(declaredSurfaces?: object[]): DetectionResult {
    return {
      domain: "acme.example",
      found: ["mcp"],
      probed: [],
      mcp: [{ url: mcpUrl, source: "probe", auth: "oauth2", authorizationServer: "https://auth.acme.example", dcr: true, cimd: true }],
      ...(declaredSurfaces && {
        integrationsJson: {
          url: "https://acme.example/.well-known/integrations.json",
          result: { version: 3, credentials: {}, surfaces: declaredSurfaces },
        },
      }),
      errors: [],
    } as DetectionResult;
  }

  async function discoverService(detect: DetectionResult, bindCliInModel: boolean) {
    const chat: ChatFn = async () => ({
      message: { role: "assistant", content: null },
      toolCalls: [
        { id: "cred-cli", name: "record_credential", arguments: cliSession },
        { id: "cred-mcp", name: "record_credential", arguments: mcpSession },
        {
          id: "surface-cli",
          name: "record_surface",
          arguments: {
            name: "Acme CLI",
            type: "cli",
            command: "acme",
            authStatus: bindCliInModel ? "required" : "unknown",
            ...(bindCliInModel && {
              auth: [{ use: [{ id: "cli_session", mechanics: { source: "cli", command: "acme auth login" } }], basis: discovered }],
            }),
            basis: discovered,
          },
        },
        {
          id: "surface-mcp",
          name: "record_surface",
          arguments: { name: "Acme MCP server", type: "mcp", url: mcpUrl, authStatus: "unknown", basis: discovered },
        },
        { id: "finish-1", name: "finish", arguments: { summary: "Acme.", description: "Auth." } },
      ],
    });
    const result = await discover(detect.domain, detect, chat, web);
    if (!result) throw new Error("discover returned null");
    return result;
  }

  function mcpAuthIds(result: NonNullable<Awaited<ReturnType<typeof discover>>>): string[] {
    const mcp = result.surfaces.find((s) => s.type === "mcp" && s.url === mcpUrl);
    return mcp?.auth.status === "required" ? mcp.auth.entries.flatMap((e) => e.use.map((u) => u.id)) : [];
  }

  test("binds the MCP surface to mcp_session and leaves the CLI's credential untouched", async () => {
    const result = await discoverService(serviceDetection(), true);

    expect(result.credentials.cli_session.label).toBe(cliSession.label);
    expect(result.credentials.cli_session.setup).toBe(cliSession.setup);
    expect(mcpAuthIds(result)).toEqual(["mcp_session"]);
    expect(result.credentials.mcp_session.setup).toContain("self-onboarding");
  });

  test("treats credentials bound only by the owner declaration as in use", async () => {
    const result = await discoverService(
      serviceDetection([
        {
          type: "cli",
          slug: "acme-cli",
          name: "Acme CLI",
          command: "acme",
          basis: { via: "declared", source: "https://acme.example/.well-known/integrations.json" },
          auth: {
            status: "required",
            entries: [
              {
                use: [{ id: "cli_session", mechanics: { source: "cli", command: "acme auth login" } }],
                basis: { via: "declared", source: "https://acme.example/.well-known/integrations.json" },
              },
            ],
          },
        },
      ]),
      false,
    );

    expect(result.credentials.cli_session.label).toBe(cliSession.label);
    expect(result.credentials.cli_session.setup).toBe(cliSession.setup);
    expect(mcpAuthIds(result)).toEqual(["mcp_session"]);
  });
});

describe("MCP OAuth binding with a credential shared across surfaces", () => {
  test("mints a separate MCP credential instead of rewriting a shared one", async () => {
    const mcpUrl = "https://mcp.acme.example/mcp";
    const shared = { id: "shared", type: "oauth2", label: "Acme account sign-in", setup: "Sign in with your Acme account." };
    const discovered = { via: "discovered", evidence: ["https://docs.acme.example"] };
    const sharedAuth = [{ use: [{ id: "shared", mechanics: { source: "well-known" } }], basis: discovered }];
    const chat: ChatFn = async () => ({
      message: { role: "assistant", content: null },
      toolCalls: [
        { id: "cred-shared", name: "record_credential", arguments: shared },
        {
          id: "surface-cli",
          name: "record_surface",
          arguments: { name: "Acme CLI", type: "cli", command: "acme", authStatus: "required", auth: sharedAuth, basis: discovered },
        },
        {
          id: "surface-mcp",
          name: "record_surface",
          arguments: { name: "Acme MCP server", type: "mcp", url: mcpUrl, authStatus: "required", auth: sharedAuth, basis: discovered },
        },
        { id: "finish-1", name: "finish", arguments: { summary: "Acme.", description: "Auth." } },
      ],
    });
    const detect = {
      domain: "acme.example",
      found: ["mcp"],
      probed: [],
      mcp: [{ url: mcpUrl, source: "probe", auth: "oauth2", authorizationServer: "https://auth.acme.example", dcr: true, cimd: true }],
      errors: [],
    } as DetectionResult;

    const result = await discover(detect.domain, detect, chat, web);
    if (!result) throw new Error("discover returned null");

    expect(result.credentials.shared.label).toBe(shared.label);
    expect(result.credentials.shared.setup).toBe(shared.setup);
    const mcp = result.surfaces.find((s) => s.type === "mcp" && s.url === mcpUrl);
    const mcpIds = mcp?.auth.status === "required" ? mcp.auth.entries.flatMap((e) => e.use.map((u) => u.id)) : [];
    expect(mcpIds).toHaveLength(1);
    expect(mcpIds[0]).not.toBe("shared");
    expect(result.credentials[mcpIds[0]].setup).toContain("self-onboarding");
  });
});
