import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { handleEdgeRequest } from "./server.js";
import {
  isValidSlug,
  validateAppConfig,
  parseRepoIdentifier,
  normalizeRegistryEntry,
  getRegistry,
  resolveAppBySlug,
  fetchAppConfig,
  fetchAppInstaller,
  fetchAppDoc,
  isTrustedInstallerUrl
} from "./functions/_lib/github.js";
import { isTrustedDownloadUrl } from "./functions/[[path]].js";
import { onRequestGet as appsApiGet, onRequestOptions as appsApiOptions } from "./functions/api/apps.js";
import { buildRouteSeoMetadata, injectSeoIntoHtml } from "./functions/_lib/seo.js";
import { escapeXml } from "./functions/sitemap.xml.js";

/**
 * Helper to execute an async test against the real GitHub auto-collection pipeline
 * using an in-memory registry override and mocked GitHub Contents API responses.
 */
async function withMockedGitHubRepo(fn) {
  const originalFetch = globalThis.fetch;
  const testRepo = "vib-tools/calgrid-live-test";
  const testEnv = {
    __REGISTRY_OVERRIDE: [`https://github.com/${testRepo}`]
  };
  const testConfig = {
    $schema: "https://apps.vib.tools/schemas/vibtools-app.schema.json",
    schemaVersion: 1,
    slug: "calgrid",
    name: "CalGrid",
    tagline: "Minimalist desktop calendar widget and event scheduler",
    category: "Productivity",
    access: "Free",
    icon: "https://dl.vib.tools/calgrid/icon.png",
    latest: "v1.0.3",
    installer: { type: "powershell", script: ".vibtools/apps/installer.ps1" },
    docs: { features: ".vibtools/apps/features.md", changelog: ".vibtools/apps/changelog.md" },
    versions: {
      "v1.0.3": {
        url: "https://dl.vib.tools/calgrid/v1.0.3/CalGrid-Setup-1.0.3.exe",
        size: "42.8 MB",
        sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        released_at: "2026-11-15",
        channel: "stable"
      },
      "v1.0.3+build.9": {
        url: "https://dl.vib.tools/calgrid/v1.0.3/CalGrid-Setup-1.0.3-build9.exe",
        size: "42.9 MB",
        released_at: "2026-11-16",
        channel: "beta"
      }
    }
  };
  const testInstaller = [
    "$ErrorActionPreference = 'Stop'",
    'Write-Host "Installing $APP_NAME ($APP_VERSION)..."',
    '$DownloadUrl = "https://get.vib.tools/dl/$APP_SLUG/$APP_VERSION"',
    'Invoke-WebRequest -Uri $DownloadUrl -OutFile "$env:TEMP\\setup.exe"',
    'Get-FileHash -Path "$env:TEMP\\setup.exe" -Algorithm SHA256'
  ].join("\n");

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes(`${testRepo}/contents/.vibtools/apps/app.config.json`)) {
      return new Response(JSON.stringify(testConfig), { status: 200 });
    }
    if (u.includes(`${testRepo}/contents/.vibtools/apps/installer.ps1`)) {
      return new Response(testInstaller, { status: 200 });
    }
    if (u.includes(`${testRepo}/contents/.vibtools/apps/features.md`)) {
      return new Response("# CalGrid Features\n\nFast keyboard-first calendar.", { status: 200 });
    }
    if (u.includes(`${testRepo}/contents/.vibtools/apps/changelog.md`)) {
      return new Response("# Changelog\n\n## v1.0.3\n- Initial release", { status: 200 });
    }
    return new Response("Not Found", { status: 404 });
  };

  try {
    return await fn(testEnv);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("slug validation rejects traversal and accepts valid slugs", () => {
  assert.equal(isValidSlug("calgrid"), true);
  assert.equal(isValidSlug("dev-prompt_2"), true);
  assert.equal(isValidSlug("../etc/passwd"), false);
  assert.equal(isValidSlug(""), false);
});

test("Pure Repo-Only & Wrangler 3 invariant: mockData.js deleted, registry.json synced to registry.js, and zero import attributes in functions/", async () => {
  assert.equal(fs.existsSync(path.join(process.cwd(), "functions/_lib/mockData.js")), false);
  const rawRegistry = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), "registry.json"), "utf8")
  );
  assert.ok(Array.isArray(rawRegistry));
  for (const item of rawRegistry) {
    assert.ok(normalizeRegistryEntry(item), `Invalid registry.json entry: ${JSON.stringify(item)}`);
  }

  const { default: syncedRegistry } = await import("./functions/_lib/registry.js");
  assert.deepEqual(syncedRegistry, rawRegistry);

  for (const relPath of [
    "functions/_lib/github.js",
    "functions/_lib/registry.js",
    "functions/_lib/seo.js",
    "functions/api/apps.js",
    "functions/sitemap.xml.js",
    "functions/llms.txt.js",
    "functions/[[path]].js"
  ]) {
    const src = fs.readFileSync(path.join(process.cwd(), relPath), "utf8");
    assert.equal(/\b(with|assert)\s*\{\s*type\s*:\s*["']json["']\s*\}/.test(src), false, `${relPath} must not use JSON import attributes (breaks Wrangler 3 esbuild)`);
  }
});

test("Pure Repo-Only default: GET /api/apps returns empty live catalog with no-store and unregistered slugs return 404 everywhere", async () => {
  const emptyEnv = { __REGISTRY_OVERRIDE: [] };
  for (const url of ["http://localhost:3000/api/apps", "https://apps.vib.tools/api/apps"]) {
    const res = await handleEdgeRequest(new Request(url), emptyEnv);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("X-Catalog-Source"), "live");
    assert.equal(res.headers.get("Cache-Control"), "no-store");
    assert.equal(res.headers.get("X-Cache-Status"), "BYPASS");
    const data = await res.json();
    assert.deepEqual(data, { apps: [], count: 0 });
  }

  const missingDetail = await handleEdgeRequest(
    new Request("http://localhost:3000/api/apps?slug=calgrid"),
    emptyEnv
  );
  assert.equal(missingDetail.status, 404);

  const missingCli = await handleEdgeRequest(
    new Request("http://localhost:3000/calgrid?mode=get"),
    emptyEnv
  );
  assert.equal(missingCli.status, 404);

  const missingDl = await handleEdgeRequest(
    new Request("http://localhost:3000/dl/calgrid?mode=get"),
    emptyEnv
  );
  assert.equal(missingDl.status, 404);
});

test("Live Repo Auto-Collection: GET /api/apps and Mode B fetch config and docs from registered GitHub repo", async () => {
  await withMockedGitHubRepo(async (testEnv) => {
    const listRes = await handleEdgeRequest(
      new Request("http://localhost:3000/api/apps"),
      testEnv
    );
    assert.equal(listRes.status, 200);
    assert.equal(listRes.headers.get("X-Catalog-Source"), "live");
    const listData = await listRes.json();
    assert.equal(listData.count, 1);
    assert.equal(listData.apps[0].slug, "calgrid");
    assert.equal(listData.apps[0].latest, "v1.0.3");

    const detailRes = await handleEdgeRequest(
      new Request("http://localhost:3000/api/apps?slug=calgrid"),
      testEnv
    );
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.headers.get("X-Catalog-Source"), "live");
    assert.equal(detailRes.headers.get("X-Cache-Status"), "BYPASS");
    const detailData = await detailRes.json();
    assert.equal(detailData.app.slug, "calgrid");
    assert.ok(detailData.docs.features.includes("CalGrid Features"));
    assert.ok(detailData.docs.changelog.includes("v1.0.3"));
  });
});

test("SPA routes on apps.vib.tools return index.html with 200 OK", async () => {
  await withMockedGitHubRepo(async (testEnv) => {
    for (const spaPath of ["/cli", "/app/calgrid"]) {
      const req = new Request(`http://localhost:3000${spaPath}`, {
        headers: { Accept: "text/html" }
      });
      const res = await handleEdgeRequest(req, testEnv);
      assert.equal(res.status, 200, `${spaPath} should return 200 OK`);
      const html = await res.text();
      assert.ok(html.includes("<div id=\"app\"></div>"));
    }
  });
});

test("CLI installer route on get.vib.tools streams repo PowerShell script with injected vars and semver + metadata", async () => {
  await withMockedGitHubRepo(async (testEnv) => {
    const req = new Request("http://localhost:3000/calgrid/1.0.3?mode=get");
    const res = await handleEdgeRequest(req, testEnv);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("X-Catalog-Source"), "live");
    const script = await res.text();
    assert.ok(script.includes('$APP_NAME = "CalGrid"'));
    assert.ok(script.includes('$APP_SLUG = "calgrid"'));
    assert.ok(script.includes('$APP_VERSION = "v1.0.3"'));
    assert.ok(script.includes("Invoke-WebRequest"));
    assert.ok(script.includes("Get-FileHash"));

    const buildMetaRes = await handleEdgeRequest(
      new Request("http://localhost:3000/calgrid/1.0.3%2Bbuild.9?mode=get"),
      testEnv
    );
    assert.equal(buildMetaRes.status, 200);
    const buildMetaScript = await buildMetaRes.text();
    assert.ok(buildMetaScript.includes('$APP_VERSION = "v1.0.3+build.9"'));
  });
});

test("Direct download route on get.vib.tools returns 302 redirect to R2 binary from live repo config", async () => {
  await withMockedGitHubRepo(async (testEnv) => {
    const req = new Request("http://localhost:3000/dl/calgrid/1.0.3?mode=get");
    const res = await handleEdgeRequest(req, testEnv);
    assert.equal(res.status, 302);
    assert.equal(
      res.headers.get("location"),
      "https://dl.vib.tools/calgrid/v1.0.3/CalGrid-Setup-1.0.3.exe"
    );
  });
});

// --- Cycle 2 Regression Suite (BUG-01 through BUG-11, BUG-13, BUG-17) ---

test("BUG-01: Live and local hosts never serve mock data and never cache empty payloads", async () => {
  const emptyEnv = { __REGISTRY_OVERRIDE: [] };
  const prodRes = await appsApiGet({
    request: new Request("https://apps.vib.tools/api/apps", {
      headers: { Host: "apps.vib.tools" }
    }),
    env: emptyEnv,
    waitUntil: () => {}
  });
  assert.equal(prodRes.status, 200);
  assert.equal(prodRes.headers.get("X-Catalog-Source"), "live");
  assert.equal(prodRes.headers.get("Cache-Control"), "no-store");
  assert.equal(prodRes.headers.get("X-Cache-Status"), "BYPASS");
  const prodBody = await prodRes.json();
  assert.deepEqual(prodBody.apps, []);

  const localRes = await appsApiGet({
    request: new Request("http://localhost:3000/api/apps"),
    env: emptyEnv,
    waitUntil: () => {}
  });
  assert.equal(localRes.status, 200);
  assert.equal(localRes.headers.get("X-Catalog-Source"), "live");
  assert.equal(localRes.headers.get("Cache-Control"), "no-store");
  assert.equal(localRes.headers.get("X-Cache-Status"), "BYPASS");
  const localBody = await localRes.json();
  assert.deepEqual(localBody.apps, []);
});

test("BUG-03: Malformed percent-encoding returns 400 Bad Request without crashing on both domains", async () => {
  const resStore = await handleEdgeRequest(new Request("http://localhost:3000/%E0%A4%A"));
  assert.equal(resStore.status, 400);

  const resGet = await handleEdgeRequest(new Request("http://localhost:3000/%E0%A4%A?mode=get"));
  assert.equal(resGet.status, 400);
});

test("BUG-04: isTrustedDownloadUrl allows trusted HTTPS hosts and rejects untrusted/HTTP/credentialed/malformed URLs", () => {
  assert.equal(isTrustedDownloadUrl("https://dl.vib.tools/calgrid/v1.0.3/CalGrid.exe"), true);
  assert.equal(isTrustedDownloadUrl("https://github.com/vib-tools/calgrid/releases/download/v1.0.3/calgrid.exe"), true);
  assert.equal(isTrustedDownloadUrl("https://objects.githubusercontent.com/github-production-release-asset/foo.exe"), true);
  assert.equal(
    isTrustedDownloadUrl("https://cdn.custom-partner.test/app.exe", { ALLOWED_DOWNLOAD_HOSTS: "cdn.custom-partner.test" }),
    true
  );

  assert.equal(isTrustedDownloadUrl("https://evil.example.com/payload.exe"), false);
  assert.equal(isTrustedDownloadUrl("http://dl.vib.tools/calgrid/v1.0.3/CalGrid.exe"), false);
  assert.equal(isTrustedDownloadUrl("https://user:pass@dl.vib.tools/calgrid/v1.0.3/CalGrid.exe"), false);
  assert.equal(isTrustedDownloadUrl("https://"), false);
  assert.equal(isTrustedDownloadUrl(""), false);
});

test("BUG-05: get.vib.tools rejects invalid/traversal slugs with 400 and prototype-chain versions with 404", async () => {
  const resTraversalDl = await handleEdgeRequest(new Request("http://localhost:3000/dl/..%2Fetc?mode=get"));
  assert.equal(resTraversalDl.status, 400);

  const resBadSlugCli = await handleEdgeRequest(new Request("http://localhost:3000/bad!slug?mode=get"));
  assert.equal(resBadSlugCli.status, 400);

  const resBadSlugHtml = await handleEdgeRequest(
    new Request("http://localhost:3000/bad!slug?mode=get", { headers: { Accept: "text/html" } })
  );
  assert.equal(resBadSlugHtml.status, 400);

  await withMockedGitHubRepo(async (testEnv) => {
    const resProtoCli = await handleEdgeRequest(
      new Request("http://localhost:3000/calgrid/toString?mode=get"),
      testEnv
    );
    assert.equal(resProtoCli.status, 404);

    const resProtoDl = await handleEdgeRequest(
      new Request("http://localhost:3000/dl/calgrid/constructor?mode=get"),
      testEnv
    );
    assert.equal(resProtoDl.status, 404);
  });
});

test("BUG-07: SPA fallback emits single clean Content-Type: text/html; charset=utf-8 header", async () => {
  const cliRes = await handleEdgeRequest(
    new Request("http://localhost:3000/cli", { headers: { Accept: "text/html" } })
  );
  assert.equal(cliRes.status, 200);
  assert.equal(cliRes.headers.get("content-type"), "text/html; charset=utf-8");

  const missingAppRes = await handleEdgeRequest(
    new Request("http://localhost:3000/app/calgrid", { headers: { Accept: "text/html" } }),
    { __REGISTRY_OVERRIDE: [] }
  );
  assert.equal(missingAppRes.status, 404);
  assert.equal(missingAppRes.headers.get("content-type"), "text/html; charset=utf-8");
});

test("BUG-08: Browser visiting get.vib.tools/<slug>/<version> redirects 302 to storefront while CLI & /dl/ remain intact", async () => {
  await withMockedGitHubRepo(async (testEnv) => {
    const resBrowser = await handleEdgeRequest(
      new Request("http://localhost:3000/calgrid/1.0.3?mode=get", {
        headers: { Accept: "text/html,application/xhtml+xml" }
      }),
      testEnv
    );
    assert.equal(resBrowser.status, 302);
    assert.equal(resBrowser.headers.get("location"), "https://apps.vib.tools/app/calgrid");

    const resCli = await handleEdgeRequest(
      new Request("http://localhost:3000/calgrid/1.0.3?mode=get", {
        headers: { Accept: "*/*" }
      }),
      testEnv
    );
    assert.equal(resCli.status, 200);
    assert.ok((await resCli.text()).includes('$APP_VERSION = "v1.0.3"'));
  });
});

test("BUG-09: /api/apps is isolated from get.vib.tools (GET and OPTIONS return 404)", async () => {
  const getRes = await appsApiGet({
    request: new Request("https://get.vib.tools/api/apps", {
      headers: { Host: "get.vib.tools" }
    }),
    env: {},
    waitUntil: () => {}
  });
  assert.equal(getRes.status, 404);
  assert.equal(getRes.headers.get("Cache-Control"), "no-store");

  const optRes = await appsApiOptions({
    request: new Request("https://get.vib.tools/api/apps", {
      method: "OPTIONS",
      headers: { Host: "get.vib.tools" }
    })
  });
  assert.equal(optRes.status, 404);

  const localModeGetRes = await handleEdgeRequest(new Request("http://localhost:3000/api/apps?mode=get"));
  assert.equal(localModeGetRes.status, 404);
});

test("BUG-10: Dot-containing SPA routes return HTML shell while real missing static assets return plain 404", async () => {
  for (const spaPath of ["/category/Node.js", "/category/.NET"]) {
    const res = await handleEdgeRequest(
      new Request(`http://localhost:3000${spaPath}`, { headers: { Accept: "text/html" } })
    );
    assert.equal(res.status, 200, `${spaPath} should serve 200 SPA shell`);
    assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
  }

  // Dot-containing unregistered app slug returns strict 404 HTML shell (not treated as missing static asset)
  const dotAppRes = await handleEdgeRequest(
    new Request("http://localhost:3000/app/my.app", { headers: { Accept: "text/html" } })
  );
  assert.equal(dotAppRes.status, 404);
  assert.equal(dotAppRes.headers.get("content-type"), "text/html; charset=utf-8");
  assert.ok((await dotAppRes.text()).includes("<div id=\"app\"></div>"));

  for (const missingAsset of ["/missing-script.js", "/assets/nonexistent.png", "/styles.css"]) {
    const res = await handleEdgeRequest(new Request(`http://localhost:3000${missingAsset}`));
    assert.equal(res.status, 404, `${missingAsset} should return 404`);
    assert.equal(res.headers.get("content-type"), "text/plain; charset=utf-8");
  }
});

test("BUG-11: validateAppConfig rejects malformed schemas with 422 and server.js returns 405 for non-GET/HEAD", async () => {
  assert.equal(
    validateAppConfig({
      slug: "calgrid",
      name: "CalGrid",
      latest: "v1.0.3",
      versions: { "v1.0.3": { url: "https://dl.vib.tools/calgrid/v1.0.3/calgrid.exe" } }
    }).ok,
    true
  );

  for (const invalid of [
    null,
    [],
    { slug: "a", name: "A", latest: "1.0.0", versions: [] },
    { slug: "a", name: "A", latest: "1.0.0", versions: {} },
    { slug: 123, name: "A", latest: "1.0.0", versions: { "1.0.0": {} } },
    { slug: "a", name: "A", latest: "2.0.0", versions: { "1.0.0": {} } }
  ]) {
    const verdict = validateAppConfig(invalid);
    assert.equal(verdict.ok, false);
    assert.equal(verdict.status, 422);
  }

  for (const method of ["POST", "PUT", "DELETE"]) {
    const res = await handleEdgeRequest(
      new Request("http://localhost:3000/calgrid?mode=get", { method })
    );
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("Allow"), "GET, HEAD");
  }
});

test("BUG-13: Non-runtime assets removed from public/ and Modal.js primitive retained", () => {
  assert.equal(fs.existsSync(path.join(process.cwd(), "public/assets/aistudio")), false);
  assert.equal(fs.existsSync(path.join(process.cwd(), "public/vib.tools.Branding/site.webmanifest")), false);
  assert.equal(fs.existsSync(path.join(process.cwd(), "public/styles.css")), false);
  assert.equal(fs.existsSync(path.join(process.cwd(), "public/components/ui/Modal.js")), true);
});

test("BUG-17: Service worker uses vib-apps-hub-v10, skips cross-origin fonts/CDNs, precaches all existing manifest icons, and guards non-GET/non-HTTP fetches", () => {
  const swSource = fs.readFileSync(path.join(process.cwd(), "public/sw.js"), "utf8");
  const manifest = JSON.parse(fs.readFileSync(path.join(process.cwd(), "public/manifest.json"), "utf8"));

  assert.ok(swSource.includes('const CACHE_NAME = "vib-apps-hub-v10"'));
  assert.ok(swSource.includes('if (event.request.method !== "GET") return;'));
  assert.ok(swSource.includes('if (!url.protocol.startsWith("http")) return;'));
  assert.ok(swSource.includes('if (url.origin !== self.location.origin) return;'));

  const assetsMatch = swSource.match(/const STATIC_ASSETS = \[([\s\S]*?)\];/);
  assert.ok(assetsMatch, "STATIC_ASSETS array must exist in public/sw.js");
  const precachedPaths = [...assetsMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);

  // Every icon in manifest.json must be precached in sw.js
  for (const icon of manifest.icons) {
    assert.ok(precachedPaths.includes(icon.src), `Manifest icon ${icon.src} must be precached in sw.js`);
  }

  // Every precached path (except root "/") must exist on disk inside public/
  for (const assetPath of precachedPaths) {
    if (assetPath === "/") continue;
    const diskPath = path.join(process.cwd(), "public", assetPath.replace(/^\/+/, ""));
    assert.equal(fs.existsSync(diskPath), true, `Precached asset ${assetPath} must exist at ${diskPath}`);
  }
});

// --- Frozen Vib Apps Engine Schema (v1), URL-only Registry & Per-Version Installer Tests ---

test("Frozen JSON Schema and Vib Apps Engine spec endpoints serve with 200 OK and CORS headers", async () => {
  const schemaRes = await handleEdgeRequest(
    new Request("http://localhost:3000/schemas/vibtools-app.schema.json")
  );
  assert.equal(schemaRes.status, 200);
  assert.equal(schemaRes.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal(schemaRes.headers.get("Content-Type"), "application/schema+json; charset=utf-8");
  const schema = await schemaRes.json();
  assert.equal(schema.$id, "https://apps.vib.tools/schemas/vibtools-app.schema.json");
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.schemaVersion.const, 1);
  assert.ok(schema.$defs.versionRelease.properties.installer);

  const llmsRes = await handleEdgeRequest(
    new Request("http://localhost:3000/vib-apps-engine/llms.txt")
  );
  assert.equal(llmsRes.status, 200);
  assert.equal(llmsRes.headers.get("Access-Control-Allow-Origin"), "*");
  assert.ok((await llmsRes.text()).includes("vibtools-app.schema.json"));

  const guideRes = await handleEdgeRequest(
    new Request("http://localhost:3000/vib-apps-engine/vibtools-app-config.md")
  );
  assert.equal(guideRes.status, 200);
  assert.equal(guideRes.headers.get("Access-Control-Allow-Origin"), "*");
  assert.ok((await guideRes.text()).includes("12-Point Self-Verification Checklist"));
});

test("parseRepoIdentifier and getRegistry normalize bare GitHub URLs, /tree/<branch>, shorthands, and objects", () => {
  assert.deepEqual(parseRepoIdentifier("https://github.com/vib-tools/calgrid"), {
    repo: "vib-tools/calgrid",
    owner: "vib-tools",
    name: "calgrid"
  });
  assert.deepEqual(parseRepoIdentifier("https://github.com/vib-tools/calgrid.git/"), {
    repo: "vib-tools/calgrid",
    owner: "vib-tools",
    name: "calgrid"
  });
  assert.deepEqual(parseRepoIdentifier("https://github.com/vib-tools/calgrid/tree/release/v2"), {
    repo: "vib-tools/calgrid",
    owner: "vib-tools",
    name: "calgrid",
    branch: "release/v2"
  });
  assert.deepEqual(parseRepoIdentifier("vib-tools/devprompt"), {
    repo: "vib-tools/devprompt",
    owner: "vib-tools",
    name: "devprompt"
  });

  // Accept GitLab URLs (including subgroups and /-/tree/<branch>)
  assert.deepEqual(parseRepoIdentifier("https://gitlab.com/vibtools-io/LlamaGate"), {
    repo: "vibtools-io/LlamaGate",
    owner: "vibtools-io",
    name: "LlamaGate",
    provider: "gitlab"
  });
  assert.deepEqual(parseRepoIdentifier("https://gitlab.com/vibtools-io/sub/EasyDesk/-/tree/dev"), {
    repo: "vibtools-io/sub/EasyDesk",
    owner: "vibtools-io",
    name: "EasyDesk",
    branch: "dev",
    provider: "gitlab"
  });

  // Reject unsupported hosts and traversal
  assert.equal(parseRepoIdentifier("https://bitbucket.org/vib-tools/calgrid"), null);
  assert.equal(parseRepoIdentifier("../etc/passwd"), null);
  assert.equal(parseRepoIdentifier("https://github.com/only-owner"), null);

  const normalized = getRegistry([
    "https://github.com/vib-tools/calgrid",
    "https://github.com/vib-tools/devprompt/tree/beta",
    { url: "https://github.com/vib-tools/vibclip.git", featured: true },
    { slug: "custom-slug", repo: "vib-tools/my-app-repo", branch: "main" },
    "https://evil.example.com/nope/repo"
  ]);

  assert.equal(normalized.length, 4);
  assert.deepEqual(normalized[0], {
    repo: "vib-tools/calgrid",
    repoName: "calgrid",
    slug: null,
    branch: "main",
    featured: false
  });
  assert.equal(normalized[1].branch, "beta");
  assert.equal(normalized[2].featured, true);
  assert.equal(normalized[2].repo, "vib-tools/vibclip");
  assert.equal(normalized[3].slug, "custom-slug");
  assert.equal(normalizeRegistryEntry(null), null);
});

test("validateAppConfig enforces strict frozen v1 rules (schemaVersion: 1)", () => {
  const validV1 = {
    $schema: "https://apps.vib.tools/schemas/vibtools-app.schema.json",
    schemaVersion: 1,
    slug: "calgrid",
    name: "CalGrid",
    tagline: "Minimalist desktop calendar widget",
    category: "Productivity",
    access: "Free",
    icon: "https://dl.vib.tools/calgrid/icon.png",
    latest: "v1.0.3",
    installer: { type: "powershell", script: ".vibtools/apps/installer.ps1" },
    docs: { features: ".vibtools/apps/features.md", changelog: ".vibtools/apps/changelog.md" },
    versions: {
      "v1.0.3": {
        url: "https://dl.vib.tools/calgrid/v1.0.3/CalGrid.exe",
        size: "42.8 MB",
        sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        released_at: "2026-11-15",
        channel: "stable",
        deprecated: false
      },
      "v1.0.2": {
        url: "https://dl.vib.tools/calgrid/v1.0.2/CalGrid.exe",
        installer: "https://dl.vib.tools/calgrid/v1.0.2/install.ps1",
        released_at: "2026-10-28",
        deprecated: true
      }
    }
  };
  assert.equal(validateAppConfig(validV1).ok, true);

  // Reject unsupported schemaVersion
  assert.equal(validateAppConfig({ ...validV1, schemaVersion: 2 }).ok, false);

  // Reject unknown root field (additionalProperties: false)
  assert.equal(validateAppConfig({ ...validV1, customExtra: true }).ok, false);

  // Reject typo releaseDate instead of released_at inside frozen v1 version
  assert.equal(
    validateAppConfig({
      ...validV1,
      versions: {
        "v1.0.3": {
          url: "https://dl.vib.tools/calgrid/v1.0.3/CalGrid.exe",
          releaseDate: "2026-11-15"
        }
      }
    }).ok,
    false
  );

  // Reject bad sha256 or non-HTTPS url in frozen v1
  assert.equal(
    validateAppConfig({
      ...validV1,
      versions: {
        "v1.0.3": {
          url: "http://dl.vib.tools/calgrid/v1.0.3/CalGrid.exe"
        }
      }
    }).ok,
    false
  );
  assert.equal(
    validateAppConfig({
      ...validV1,
      versions: {
        "v1.0.3": {
          url: "https://dl.vib.tools/calgrid/v1.0.3/CalGrid.exe",
          sha256: "not-a-valid-hex"
        }
      }
    }).ok,
    false
  );
});

test("resolveAppBySlug auto-discovers apps from URL-only registry entries even when repo name != slug", async () => {
  const entries = getRegistry([
    "https://github.com/vib-tools/calgrid-desktop-repo",
    "https://github.com/vib-tools/devprompt"
  ]);

  const fakeFetcher = async (entry) => {
    if (entry.repo === "vib-tools/calgrid-desktop-repo") {
      return {
        ok: true,
        config: {
          schemaVersion: 1,
          slug: "calgrid",
          name: "CalGrid",
          latest: "v1.0.3",
          versions: { "v1.0.3": { url: "https://dl.vib.tools/calgrid/v1.0.3/CalGrid.exe" } }
        }
      };
    }
    return {
      ok: true,
      config: {
        schemaVersion: 1,
        slug: "devprompt",
        name: "DevPrompt",
        latest: "v2.1.0",
        versions: { "v2.1.0": { url: "https://dl.vib.tools/devprompt/v2.1.0/DevPrompt.zip" } }
      }
    };
  };

  // Repo name differs from slug ("calgrid-desktop-repo" -> slug "calgrid")
  const foundRenamed = await resolveAppBySlug("calgrid", {}, {}, { entries, configFetcher: fakeFetcher });
  assert.equal(foundRenamed?.entry.repo, "vib-tools/calgrid-desktop-repo");
  assert.equal(foundRenamed?.config.slug, "calgrid");

  // Direct repo name match fast-path ("devprompt")
  const foundDirect = await resolveAppBySlug("devprompt", {}, {}, { entries, configFetcher: fakeFetcher });
  assert.equal(foundDirect?.entry.repo, "vib-tools/devprompt");
  assert.equal(foundDirect?.config.slug, "devprompt");

  // Unknown slug returns null
  const missing = await resolveAppBySlug("nonexistent", {}, {}, { entries, configFetcher: fakeFetcher });
  assert.equal(missing, null);
});

test("fetchAppInstaller resolves per-version repo path & trusted HTTPS overrides and blocks untrusted URLs", async () => {
  assert.equal(isTrustedInstallerUrl("https://raw.githubusercontent.com/vib-tools/calgrid/main/install.ps1"), true);
  assert.equal(isTrustedInstallerUrl("https://dl.vib.tools/calgrid/v1.0.2/install.ps1"), true);
  assert.equal(isTrustedInstallerUrl("https://evil.example.com/install.ps1"), false);
  assert.equal(isTrustedInstallerUrl("http://dl.vib.tools/calgrid/v1.0.2/install.ps1"), false);

  const originalFetch = globalThis.fetch;
  const requestedUrls = [];
  globalThis.fetch = async (url) => {
    requestedUrls.push(String(url));
    if (String(url) === "https://dl.vib.tools/calgrid/v1.0.2/install.ps1") {
      return new Response("# per-version remote script v1.0.2", { status: 200 });
    }
    if (String(url).includes("/contents/.vibtools/apps/installers/v1.0.1.ps1")) {
      return new Response("# per-version repo script v1.0.1", { status: 200 });
    }
    if (String(url).includes("/contents/.vibtools/apps/installer.ps1")) {
      return new Response("# root default script", { status: 200 });
    }
    if (String(url).includes("/contents/.vibtools/apps/features.md")) {
      return new Response("# Apps-folder features", { status: 200 });
    }
    return new Response("Not Found", { status: 404 });
  };

  try {
    const entry = { repo: "vib-tools/calgrid-test-inst", branch: "main", slug: null, featured: false };
    const config = {
      schemaVersion: 1,
      slug: "calgrid",
      name: "CalGrid",
      latest: "v1.0.3",
      installer: { type: "powershell", script: ".vibtools/apps/installer.ps1" },
      versions: {
        "v1.0.3": { url: "https://dl.vib.tools/calgrid/v1.0.3/CalGrid.exe" },
        "v1.0.2": {
          url: "https://dl.vib.tools/calgrid/v1.0.2/CalGrid.exe",
          installer: "https://dl.vib.tools/calgrid/v1.0.2/install.ps1"
        },
        "v1.0.1": {
          url: "https://dl.vib.tools/calgrid/v1.0.1/CalGrid.exe",
          installer: ".vibtools/apps/installers/v1.0.1.ps1"
        },
        "v1.0.0": {
          url: "https://dl.vib.tools/calgrid/v1.0.0/CalGrid.exe",
          installer: "https://evil.example.com/pwn.ps1"
        }
      }
    };

    // 1. Inherits root installer when versionData.installer is omitted
    const resDefault = await fetchAppInstaller(entry, config, {}, {}, config.versions["v1.0.3"]);
    assert.equal(resDefault.ok, true);
    assert.equal(resDefault.script, "# root default script");

    // 2. Per-version trusted HTTPS URL override
    const resRemote = await fetchAppInstaller(entry, config, {}, {}, config.versions["v1.0.2"]);
    assert.equal(resRemote.ok, true);
    assert.equal(resRemote.script, "# per-version remote script v1.0.2");

    // 3. Per-version repo-relative path override
    const resRepoOverride = await fetchAppInstaller(entry, config, {}, {}, config.versions["v1.0.1"]);
    assert.equal(resRepoOverride.ok, true);
    assert.equal(resRepoOverride.script, "# per-version repo script v1.0.1");

    // 4. Rejects untrusted remote installer URL with 403
    const resUntrusted = await fetchAppInstaller(entry, config, {}, {}, config.versions["v1.0.0"]);
    assert.equal(resUntrusted.ok, false);
    assert.equal(resUntrusted.status, 403);

    // 5. Bare doc filename resolves inside .vibtools/apps/ first
    const docText = await fetchAppDoc(entry, "features.md", {}, {});
    assert.equal(docText, "# Apps-folder features");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Forensic parity: validateAppConfig strict v1 rejects uppercase slug, prototype version keys, non-exact latest, and malformed optional fields", () => {
  const baseV1 = {
    $schema: "https://apps.vib.tools/schemas/vibtools-app.schema.json",
    schemaVersion: 1,
    slug: "calgrid",
    name: "CalGrid",
    latest: "v1.0.3",
    versions: {
      "v1.0.3": {
        url: "https://dl.vib.tools/calgrid/v1.0.3/CalGrid.exe"
      }
    }
  };
  assert.equal(validateAppConfig(baseV1).ok, true);

  const invalidCases = [
    // Uppercase slug rejected in strict v1
    { ...baseV1, slug: "CalGrid" },
    // Prototype-like version key rejected (must start with digit after optional v)
    {
      ...baseV1,
      latest: "constructor",
      versions: { constructor: { url: "https://dl.vib.tools/calgrid/c.exe" } }
    },
    // Non-exact latest key mismatch rejected in strict v1
    { ...baseV1, latest: "1.0.3" },
    // Malformed optional fields
    { ...baseV1, platforms: "Windows" },
    { ...baseV1, architectures: [""] },
    { ...baseV1, screenshots: ["javascript:alert(1)"] },
    { ...baseV1, links: { docs: "http://insecure.example.com" } },
    { ...baseV1, requirements: [] },
    { ...baseV1, icon: "http://dl.vib.tools/icon.png" }
  ];

  for (const invalid of invalidCases) {
    const verdict = validateAppConfig(invalid);
    assert.equal(verdict.ok, false, `Expected invalid v1 config to fail: ${JSON.stringify(invalid)}`);
    assert.equal(verdict.status, 422);
  }
});

test("Forensic parity: getRegistry deduplicates duplicate GitHub repo URLs and AI/SEO endpoints serve cleanly", async () => {
  const deduped = getRegistry([
    "https://github.com/vib-tools/calgrid",
    "vib-tools/calgrid",
    "https://github.com/VIB-TOOLS/CalGrid.git"
  ]);
  assert.equal(deduped.length, 1);

  const emptyEnv = { __REGISTRY_OVERRIDE: [] };
  const rootLlms = await handleEdgeRequest(new Request("http://localhost:3000/llms.txt"), emptyEnv);
  assert.equal(rootLlms.status, 200);
  assert.equal(rootLlms.headers.get("Access-Control-Allow-Origin"), "*");
  assert.ok((await rootLlms.text()).includes("vibtools-app.schema.json"));

  const aiGuide = await handleEdgeRequest(new Request("http://localhost:3000/vib-apps-engine/ai-guide.md"));
  assert.equal(aiGuide.status, 200);
  assert.equal(aiGuide.headers.get("Access-Control-Allow-Origin"), "*");
  assert.ok((await aiGuide.text()).includes("Ready-to-Paste Prompt"));

  const robots = await handleEdgeRequest(new Request("http://localhost:3000/robots.txt"));
  assert.equal(robots.status, 200);
  assert.ok((await robots.text()).includes("Sitemap: https://apps.vib.tools/sitemap.xml"));

  const sitemap = await handleEdgeRequest(new Request("http://localhost:3000/sitemap.xml"), emptyEnv);
  assert.equal(sitemap.status, 200);
  assert.equal(sitemap.headers.get("Content-Type"), "application/xml; charset=utf-8");
  const xml = await sitemap.text();
  assert.ok(xml.includes("https://apps.vib.tools/schemas/vibtools-app.schema.json"));
  assert.ok(xml.includes("https://apps.vib.tools/vib-apps-engine/ai-guide.md"));

  const indexHtml = fs.readFileSync(path.join(process.cwd(), "public/index.html"), "utf8");
  assert.ok(indexHtml.includes('rel="canonical"'));
  assert.ok(indexHtml.includes('href="/llms.txt"'));
  assert.ok(indexHtml.includes('application/ld+json'));
});

test("Forensic Pass 2: validateAppConfig rejects impossible calendar dates, duplicate platforms/architectures, and installer/docs traversal or non-HTTPS schemes", () => {
  const baseV1 = {
    $schema: "https://apps.vib.tools/schemas/vibtools-app.schema.json",
    schemaVersion: 1,
    slug: "calgrid",
    name: "CalGrid",
    latest: "v1.0.3",
    versions: {
      "v1.0.3": {
        url: "https://dl.vib.tools/calgrid/v1.0.3/CalGrid.exe",
        released_at: "2024-02-29"
      }
    }
  };
  // Valid leap year date passes
  assert.equal(validateAppConfig(baseV1).ok, true);

  const invalidPass2Cases = [
    // Impossible calendar dates
    {
      ...baseV1,
      versions: {
        "v1.0.3": { url: "https://dl.vib.tools/calgrid/v1.0.3/CalGrid.exe", released_at: "2026-02-31" }
      }
    },
    {
      ...baseV1,
      versions: {
        "v1.0.3": { url: "https://dl.vib.tools/calgrid/v1.0.3/CalGrid.exe", released_at: "2025-02-29" }
      }
    },
    // Duplicate items violating uniqueItems: true
    { ...baseV1, platforms: ["Windows 10/11", "Windows 10/11"] },
    { ...baseV1, architectures: ["x64", "x64"] },
    // Traversal & non-HTTPS schemes on root installer
    { ...baseV1, installer: "../secret.ps1" },
    { ...baseV1, installer: "http://dl.vib.tools/calgrid/install.ps1" },
    { ...baseV1, installer: { type: "powershell", script: "javascript:alert(1)" } },
    // Traversal & non-HTTPS schemes on per-version installer
    {
      ...baseV1,
      versions: {
        "v1.0.3": {
          url: "https://dl.vib.tools/calgrid/v1.0.3/CalGrid.exe",
          installer: ".vibtools/apps/../../etc/passwd"
        }
      }
    },
    {
      ...baseV1,
      versions: {
        "v1.0.3": {
          url: "https://dl.vib.tools/calgrid/v1.0.3/CalGrid.exe",
          installer: "http://dl.vib.tools/calgrid/v1.0.3/install.ps1"
        }
      }
    },
    // Traversal & URI schemes on docs paths
    { ...baseV1, docs: { features: "../README.md" } },
    { ...baseV1, docs: { changelog: "https://evil.example.com/changelog.md" } }
  ];

  for (const invalid of invalidPass2Cases) {
    const verdict = validateAppConfig(invalid);
    assert.equal(verdict.ok, false, `Expected Pass 2 invalid config to fail: ${JSON.stringify(invalid)}`);
    assert.equal(verdict.status, 422);
  }
});

test("Forensic Pass 2: developer portal docs/dev/08-vib-apps-engine-ai-guide.md exists and is synced in index and manifest", () => {
  const aiDevGuide = fs.readFileSync(
    path.join(process.cwd(), "docs/dev/08-vib-apps-engine-ai-guide.md"),
    "utf8"
  );
  assert.ok(aiDevGuide.includes("order: 8"));
  assert.ok(aiDevGuide.includes("draft: false"));
  assert.ok(aiDevGuide.includes("https://apps.vib.tools/vib-apps-engine/llms.txt"));
  assert.ok(aiDevGuide.includes("https://apps.vib.tools/schemas/vibtools-app.schema.json"));

  const devIndex = fs.readFileSync(path.join(process.cwd(), "docs/dev/index.md"), "utf8");
  assert.ok(devIndex.includes("./08-vib-apps-engine-ai-guide.md"));

  const docsManifest = fs.readFileSync(path.join(process.cwd(), "docs/MANIFEST.md"), "utf8");
  assert.ok(docsManifest.includes("dev/08-vib-apps-engine-ai-guide.md"));

  const securityDoc = fs.readFileSync(
    path.join(process.cwd(), "docs/dev/05-security-and-validation.md"),
    "utf8"
  );
  assert.ok(securityDoc.includes("isValidIsoCalendarDate") || securityDoc.includes("2026-02-31"));
  assert.ok(securityDoc.includes("isTrustedDownloadUrl"));
});

test("Forensic Pass 3: rejects malformed https:// URLs, supports multi-branch resolveAppBySlug, and serves /llms-full.txt with CORS *", async () => {
  const baseV1 = {
    $schema: "https://apps.vib.tools/schemas/vibtools-app.schema.json",
    schemaVersion: 1,
    slug: "calgrid",
    name: "CalGrid",
    latest: "v1.0.3",
    versions: {
      "v1.0.3": { url: "https://dl.vib.tools/calgrid/v1.0.3/CalGrid.exe" }
    }
  };

  // Malformed "https://" without hostname must fail 422
  for (const broken of [
    { ...baseV1, icon: "https://" },
    { ...baseV1, links: { docs: "https://" } },
    { ...baseV1, screenshots: ["https://"] },
    { ...baseV1, versions: { "v1.0.3": { url: "https://" } } },
    { ...baseV1, installer: "https://" }
  ]) {
    const verdict = validateAppConfig(broken);
    assert.equal(verdict.ok, false, `Expected malformed https:// URL to fail: ${JSON.stringify(broken)}`);
    assert.equal(verdict.status, 422);
  }

  // Multi-branch same-repo auto-discovery in resolveAppBySlug()
  const entries = getRegistry([
    "https://github.com/vib-tools/calgrid/tree/main",
    "https://github.com/vib-tools/calgrid/tree/beta"
  ]);
  assert.equal(entries.length, 2);

  const branchFetcher = async (entry) => {
    if (entry.branch === "main") {
      return {
        ok: true,
        config: {
          schemaVersion: 1,
          slug: "calgrid-legacy",
          name: "CalGrid Legacy",
          latest: "v1.0.0",
          versions: { "v1.0.0": { url: "https://dl.vib.tools/calgrid/v1.0.0/c.exe" } }
        }
      };
    }
    return {
      ok: true,
      config: {
        schemaVersion: 1,
        slug: "calgrid",
        name: "CalGrid Beta",
        latest: "v2.0.0-beta.1",
        versions: { "v2.0.0-beta.1": { url: "https://dl.vib.tools/calgrid/v2.0.0-beta.1/c.exe" } }
      }
    };
  };

  const resolvedBeta = await resolveAppBySlug("calgrid", {}, {}, { entries, configFetcher: branchFetcher });
  assert.equal(resolvedBeta?.entry.branch, "beta");
  assert.equal(resolvedBeta?.config.slug, "calgrid");

  // Single-URL AI Master Bundle /llms-full.txt serves 200 OK with CORS *
  const fullLlmsRes = await handleEdgeRequest(new Request("http://localhost:3000/llms-full.txt"));
  assert.equal(fullLlmsRes.status, 200);
  assert.equal(fullLlmsRes.headers.get("Access-Control-Allow-Origin"), "*");
  const fullText = await fullLlmsRes.text();
  assert.ok(fullText.includes("Step-by-Step Setup Matrix"));
  assert.ok(fullText.includes("12-Point Self-Verification Checklist"));

  // Frozen JSON Schema enforces traversal/scheme guard on docs.features & docs.changelog
  const schemaJson = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), "public/schemas/vibtools-app.schema.json"), "utf8")
  );
  assert.ok(schemaJson.properties.docs.properties.features.not?.pattern);
  assert.ok(schemaJson.properties.docs.properties.changelog.not?.pattern);

  // Interactive /schema and /vib-apps-engine SPA routes return 200 OK HTML shell
  for (const routePath of ["/schema", "/vib-apps-engine"]) {
    const spaRes = await handleEdgeRequest(
      new Request(`http://localhost:3000${routePath}`, { headers: { Accept: "text/html" } })
    );
    assert.equal(spaRes.status, 200);
    assert.equal(spaRes.headers.get("content-type"), "text/html; charset=utf-8");
  }
});

// --- Cycle 3 Regression Suite (SEO-01 through SEO-08 & ERR-SEO-01 through ERR-SEO-09) ---

test("Cycle 3 SEO-01 & SEO-02: Edge injects per-route title, canonical, OG/Twitter, and Schema.org JSON-LD across all storefront routes", async () => {
  await withMockedGitHubRepo(async (testEnv) => {
    const cases = [
      {
        path: "/",
        title: "Vib Apps — Apps Catalog &amp; Edge Installer",
        canonical: "https://apps.vib.tools/",
        ldTypes: ["WebSite", "WebApplication"]
      },
      {
        path: "/cli",
        title: "CLI Installer Guide — Vib Apps",
        canonical: "https://apps.vib.tools/cli",
        ldTypes: ["TechArticle", "BreadcrumbList"]
      },
      {
        path: "/schema",
        title: "Vib Apps Engine — Frozen Schema (v1) &amp; AI Docs — Vib Apps",
        canonical: "https://apps.vib.tools/schema",
        ldTypes: ["TechArticle", "BreadcrumbList"]
      },
      {
        path: "/vib-apps-engine",
        title: "Vib Apps Engine — Frozen Schema (v1) &amp; AI Docs — Vib Apps",
        canonical: "https://apps.vib.tools/schema",
        ldTypes: ["TechArticle", "BreadcrumbList"]
      },
      {
        path: "/category/Productivity",
        title: "Productivity Applications — Vib Apps",
        canonical: "https://apps.vib.tools/category/productivity",
        ldTypes: ["CollectionPage", "BreadcrumbList"]
      },
      {
        path: "/app/calgrid",
        title: "CalGrid (v1.0.3) — Vib Apps",
        canonical: "https://apps.vib.tools/app/calgrid",
        ldTypes: ["SoftwareApplication", "BreadcrumbList"],
        customIcon: "https://dl.vib.tools/calgrid/icon.png"
      }
    ];

    for (const c of cases) {
      const res = await handleEdgeRequest(
        new Request(`http://localhost:3000${c.path}`, { headers: { Accept: "text/html" } }),
        testEnv
      );
      assert.equal(res.status, 200, `${c.path} should return 200`);
      const html = await res.text();
      assert.ok(html.includes(`<title>${c.title}</title>`), `${c.path} title mismatch`);
      assert.ok(html.includes(`<link rel="canonical" href="${c.canonical}">`), `${c.path} canonical mismatch`);
      assert.ok(html.includes('<meta name="robots" content="index, follow">'), `${c.path} robots mismatch`);
      assert.ok(html.includes('<meta name="theme-color" content="#090b0f">'), `${c.path} theme-color missing`);

      const ldMatch = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
      assert.ok(ldMatch, `${c.path} JSON-LD missing`);
      const ld = JSON.parse(ldMatch[1]);
      assert.deepEqual(
        ld["@graph"].map((n) => n["@type"]),
        c.ldTypes,
        `${c.path} JSON-LD @graph mismatch`
      );

      if (c.customIcon) {
        assert.ok(html.includes(`<meta property="og:image" content="${c.customIcon}">`));
        assert.equal(html.includes('property="og:image:width"'), false, "custom icon should strip fixed 1200x630 width");
        assert.equal(html.includes('property="og:image:height"'), false, "custom icon should strip fixed 1200x630 height");
        assert.equal(ld["@graph"][0].softwareVersion, "v1.0.3");
        assert.equal(ld["@graph"][0].downloadUrl, "https://get.vib.tools/dl/calgrid");
      }
    }
  });
});

test("Cycle 3 SEO-04 & ERR-SEO-03: Semantic <noscript> crawler fallback and XSS/$-token escaping across head, JSON-LD, and noscript", async () => {
  const indexHtml = fs.readFileSync(path.join(process.cwd(), "public/index.html"), "utf8");
  const hostileMeta = buildRouteSeoMetadata("/app/calgrid", {
    resolvedApp: {
      entry: { slug: "calgrid" },
      config: {
        slug: "calgrid",
        name: "CalGrid <Pro> $& $1",
        tagline: "Fast </script><script>alert(1)</script> <img src=x onerror=alert(2)> $9.99",
        category: "Productivity",
        access: "Free",
        platforms: ["Windows"],
        latest: "1.0.3",
        versions: {
          "1.0.3": {
            url: "https://dl.vib.tools/calgrid/v1.0.3/CalGrid.exe",
            size: "42 MB",
            sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            released_at: "2026-11-15"
          }
        }
      }
    }
  });

  const rewritten = injectSeoIntoHtml(indexHtml, hostileMeta);
  assert.ok(rewritten.includes("<title>CalGrid &lt;Pro&gt; $&amp; $1 (v1.0.3) — Vib Apps</title>"));
  assert.equal(rewritten.includes("<script>alert(1)</script>"), false);
  assert.equal(rewritten.includes("<img src=x onerror=alert(2)>"), false);
  assert.match(rewritten, /<div id="app"><\/div>\s*<noscript><main>/);
  assert.ok(rewritten.includes("https://get.vib.tools/calgrid"));
  assert.ok(rewritten.includes("https://get.vib.tools/dl/calgrid"));

  const ldRaw = rewritten.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1];
  assert.equal(/<\/script>/i.test(ldRaw), false, "JSON-LD must escape </script>");
  assert.doesNotThrow(() => JSON.parse(ldRaw));
});

test("Cycle 3 SEO-05 & ERR-SEO-09: Unknown routes and unregistered /app/:slug return strict HTTP 404 + noindex + no-store; malformed URLs return 400", async () => {
  for (const notFoundPath of ["/unknown-route", "/foo/bar", "/app/nonexistent", "/app/bad!slug"]) {
    const res = await handleEdgeRequest(
      new Request(`http://localhost:3000${notFoundPath}`, { headers: { Accept: "text/html" } })
    );
    assert.equal(res.status, 404, `${notFoundPath} must return strict HTTP 404`);
    assert.equal(res.headers.get("Cache-Control"), "no-store");
    assert.equal(res.headers.get("X-Robots-Tag"), "noindex, nofollow");
    assert.equal(res.headers.get("Content-Type"), "text/html; charset=utf-8");
    const html = await res.text();
    assert.ok(html.includes('<meta name="robots" content="noindex, nofollow">'));
    assert.match(html, /<noscript><main><h1>404 — /);
  }

  for (const malformedPath of ["/%E0%A4%A", "/category/%E0%A4%A", "/app/%E0%A4%A"]) {
    const res = await handleEdgeRequest(new Request(`http://localhost:3000${malformedPath}`));
    assert.equal(res.status, 400, `${malformedPath} must return 400 Bad Request`);
  }
});

test("Cycle 3 SEO-06 & SEO-07: get.vib.tools attaches X-Robots-Tag: noindex, nofollow and HEAD parity works across all edge routes", async () => {
  await withMockedGitHubRepo(async (testEnv) => {
    const cliRoot = await handleEdgeRequest(new Request("http://localhost:3000/?mode=get"), testEnv);
    assert.equal(cliRoot.status, 200);
    assert.equal(cliRoot.headers.get("X-Robots-Tag"), "noindex, nofollow");

    const cliScript = await handleEdgeRequest(new Request("http://localhost:3000/calgrid?mode=get"), testEnv);
    assert.equal(cliScript.status, 200);
    assert.equal(cliScript.headers.get("X-Robots-Tag"), "noindex, nofollow");

    const dlRedirect = await handleEdgeRequest(new Request("http://localhost:3000/dl/calgrid?mode=get"), testEnv);
    assert.equal(dlRedirect.status, 302);
    assert.equal(dlRedirect.headers.get("X-Robots-Tag"), "noindex, nofollow");

    const missingCli = await handleEdgeRequest(new Request("http://localhost:3000/missing?mode=get"), testEnv);
    assert.equal(missingCli.status, 404);
    assert.equal(missingCli.headers.get("X-Robots-Tag"), "noindex, nofollow");

    for (const [route, expectedStatus] of [
      ["/", 200],
      ["/cli", 200],
      ["/app/calgrid", 200],
      ["/unknown-route", 404],
      ["/sitemap.xml", 200],
      ["/llms.txt", 200],
      ["/?mode=get", 200]
    ]) {
      const headRes = await handleEdgeRequest(
        new Request(`http://localhost:3000${route}`, { method: "HEAD" }),
        testEnv
      );
      assert.equal(headRes.status, expectedStatus, `HEAD ${route} status mismatch`);
      assert.equal(await headRes.text(), "", `HEAD ${route} must have empty body`);
    }
  });
});

test("Cycle 3 SEO-03 & SEO-08: Dynamic /sitemap.xml and /llms.txt list live apps, skip broken repos, escape XML, and isolate get.vib.tools", async () => {
  // 1. Empty registry defaults
  const emptyEnv = { __REGISTRY_OVERRIDE: [] };
  const emptySitemap = await handleEdgeRequest(new Request("http://localhost:3000/sitemap.xml"), emptyEnv);
  assert.equal(emptySitemap.status, 200);
  assert.equal(emptySitemap.headers.get("Content-Type"), "application/xml; charset=utf-8");
  const emptyXml = await emptySitemap.text();
  assert.equal((emptyXml.match(/<url>/g) || []).length, 9);

  const emptyLlms = await handleEdgeRequest(new Request("http://localhost:3000/llms.txt"), emptyEnv);
  assert.equal(emptyLlms.status, 200);
  assert.equal(emptyLlms.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal((await emptyLlms.text()).includes("## Published Applications"), false);

  // 2. Live multi-repo with one healthy repo ("Audio & Video") + one broken repo skipped cleanly
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("vib-tools/calgrid-seo") && u.includes("app.config.json")) {
      return new Response(
        JSON.stringify({
          $schema: "https://apps.vib.tools/schemas/vibtools-app.schema.json",
          schemaVersion: 1,
          slug: "calgrid",
          name: "CalGrid",
          tagline: "Fast calendar\nfor power users",
          category: "Audio & Video",
          access: "Free",
          latest: "v1.0.3",
          installer: { type: "powershell", script: ".vibtools/apps/installer.ps1" },
          versions: {
            "v1.0.3": {
              url: "https://dl.vib.tools/calgrid/v1.0.3/CalGrid.exe",
              released_at: "2026-11-15"
            }
          }
        }),
        { status: 200 }
      );
    }
    return new Response("Not Found", { status: 404 });
  };

  try {
    const testEnv = {
      __REGISTRY_OVERRIDE: [
        "https://github.com/vib-tools/calgrid-seo",
        "https://github.com/vib-tools/broken-seo-repo"
      ]
    };

    const liveSitemap = await handleEdgeRequest(new Request("http://localhost:3000/sitemap.xml"), testEnv);
    assert.equal(liveSitemap.status, 200);
    const liveXml = await liveSitemap.text();
    assert.ok(liveXml.includes("<loc>https://apps.vib.tools/app/calgrid</loc>"));
    assert.ok(liveXml.includes("<lastmod>2026-11-15</lastmod>"));
    assert.ok(liveXml.includes("<loc>https://apps.vib.tools/category/audio%20%26%20video</loc>"));
    assert.equal((liveXml.match(/<url>/g) || []).length, 11);
    assert.equal(escapeXml(`a&b<c>d"e'f`), "a&amp;b&lt;c&gt;d&quot;e&apos;f");

    const liveLlms = await handleEdgeRequest(new Request("http://localhost:3000/llms.txt"), testEnv);
    assert.equal(liveLlms.status, 200);
    assert.equal(liveLlms.headers.get("Access-Control-Allow-Origin"), "*");
    const liveLlmsText = await liveLlms.text();
    assert.ok(liveLlmsText.includes("## Published Applications"));
    assert.ok(liveLlmsText.includes("[CalGrid (v1.0.3)](https://apps.vib.tools/app/calgrid)"));
    assert.ok(liveLlmsText.includes('irm "https://get.vib.tools/calgrid" | iex'));
  } finally {
    globalThis.fetch = origFetch;
  }

  // 3. Domain isolation on get.vib.tools
  for (const isolatedPath of ["/sitemap.xml?mode=get", "/llms.txt?mode=get"]) {
    const res = await handleEdgeRequest(new Request(`http://localhost:3000${isolatedPath}`));
    assert.equal(res.status, 404);
    assert.equal(res.headers.get("X-Robots-Tag"), "noindex, nofollow");
    assert.equal(res.headers.get("Cache-Control"), "no-store");
  }
});

test("Edge CLI streamer strips leading UTF-8 BOM from repository PowerShell scripts before prepending injected variables", async () => {
  const originalFetch = globalThis.fetch;
  const bomRepo = "vib-tools/bom-ps1-test";
  const bomEnv = { __REGISTRY_OVERRIDE: [`https://github.com/${bomRepo}`] };

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes(`${bomRepo}/contents/.vibtools/apps/app.config.json`)) {
      return new Response(
        JSON.stringify({
          $schema: "https://apps.vib.tools/schemas/vibtools-app.schema.json",
          schemaVersion: 1,
          slug: "bomapp",
          name: "BomApp",
          latest: "1.0.0",
          installer: ".vibtools/apps/installer.ps1",
          versions: {
            "1.0.0": { url: "https://dl.vib.tools/BomApp/v1.0.0/BomApp.zip" }
          }
        }),
        { status: 200 }
      );
    }
    if (u.includes(`${bomRepo}/contents/.vibtools/apps/installer.ps1`)) {
      return new Response("\uFEFF# BomApp Installer\r\nWrite-Host $APP_VERSION\r\n", { status: 200 });
    }
    return new Response("Not Found", { status: 404 });
  };

  try {
    const res = await handleEdgeRequest(new Request("http://localhost:3000/bomapp?mode=get"), bomEnv);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.equal(body.includes("\uFEFF"), false, "Streamed PowerShell script must not contain mid-file UTF-8 BOM");
    assert.ok(body.startsWith('$APP_SLUG = "bomapp"'));
    assert.ok(body.includes("# BomApp Installer"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("R2-hosted root master installer works with zero repo installer.ps1 and ?download=1 serves version-injected browser attachment", async () => {
  const { buildInstallerDownloadUrl, getInstallerExtension } = await import("./public/lib/appMeta.js");

  // Pure helper assertions
  assert.equal(
    buildInstallerDownloadUrl("calgrid", "1.0.4", { location: { hostname: "apps.vib.tools", origin: "https://apps.vib.tools" } }),
    "https://get.vib.tools/calgrid/1.0.4?download=1"
  );
  assert.equal(
    buildInstallerDownloadUrl("calgrid", "1.0.2", { location: { hostname: "localhost", origin: "http://localhost:3000" } }),
    "http://localhost:3000/calgrid/1.0.2?mode=get&download=1"
  );
  assert.equal(getInstallerExtension({ installer: { type: "powershell", script: "https://dl.vib.tools/CalGrid/installer.ps1" } }), "ps1");
  assert.equal(getInstallerExtension({ installer: { type: "bash", script: "https://dl.vib.tools/Tool/install.sh" } }), "sh");
  assert.equal(getInstallerExtension({ installer: "https://dl.vib.tools/Tool/install.cmd" }), "cmd");
  assert.equal(
    getInstallerExtension(
      { installer: { type: "powershell", script: "https://dl.vib.tools/Tool/installer.ps1" } },
      { installer: { type: "sh", script: "https://dl.vib.tools/Tool/v1/install.sh" } }
    ),
    "sh"
  );

  // Edge handler integration test: R2-only master installer + browser Accept: text/html + ?download=1
  const originalFetch = globalThis.fetch;
  const r2Repo = "vib-tools/r2-clean-repo-test";
  const r2Env = { __REGISTRY_OVERRIDE: [`https://github.com/${r2Repo}`] };

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes(`${r2Repo}/contents/.vibtools/apps/app.config.json`)) {
      return new Response(
        JSON.stringify({
          $schema: "https://apps.vib.tools/schemas/vibtools-app.schema.json",
          schemaVersion: 1,
          slug: "cleanapp",
          name: "CleanApp",
          latest: "1.0.4",
          installer: {
            type: "powershell",
            script: "https://dl.vib.tools/CleanApp/installer.ps1"
          },
          versions: {
            "1.0.4": { url: "https://dl.vib.tools/CleanApp/v1.0.4/CleanApp.zip" },
            "1.0.2": { url: "https://dl.vib.tools/CleanApp/v1.0.2/CleanApp.zip" }
          }
        }),
        { status: 200 }
      );
    }
    if (u === "https://dl.vib.tools/CleanApp/installer.ps1") {
      return new Response("\uFEFF# R2 Master Installer\r\nWrite-Host \"$APP_SLUG $APP_VERSION\"\r\n", { status: 200 });
    }
    return new Response("Not Found", { status: 404 });
  };

  try {
    // 1. Browser normal visit to get.vib.tools/cleanapp still redirects to apps.vib.tools/app/cleanapp
    const browserRedirect = await handleEdgeRequest(
      new Request("http://localhost:3000/cleanapp?mode=get", {
        headers: { Accept: "text/html,application/xhtml+xml" }
      }),
      r2Env
    );
    assert.equal(browserRedirect.status, 302);
    assert.equal(browserRedirect.headers.get("Location"), "https://apps.vib.tools/app/cleanapp");

    // 2. Browser click on ?download=1 bypasses HTML redirect and downloads version-injected R2 script
    const browserDownload = await handleEdgeRequest(
      new Request("http://localhost:3000/cleanapp/1.0.2?mode=get&download=1", {
        headers: { Accept: "text/html,application/xhtml+xml" }
      }),
      r2Env
    );
    assert.equal(browserDownload.status, 200);
    assert.equal(
      browserDownload.headers.get("Content-Disposition"),
      'attachment; filename="cleanapp-1.0.2-installer.ps1"'
    );
    assert.equal(browserDownload.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(browserDownload.headers.get("X-Robots-Tag"), "noindex, nofollow");

    const scriptBody = await browserDownload.text();
    assert.equal(scriptBody.includes("\uFEFF"), false);
    assert.ok(scriptBody.startsWith('$APP_SLUG = "cleanapp"\r\n$APP_VERSION = "1.0.2"\r\n$APP_NAME = "CleanApp"\r\n'));
    assert.ok(scriptBody.includes("# R2 Master Installer"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Frozen v1 validator supports Forge access tier and strict optional dependencies[] Companion Tools", () => {
  const validForgeApp = {
    $schema: "https://apps.vib.tools/schemas/vibtools-app.schema.json",
    schemaVersion: 1,
    slug: "browserbot",
    name: "BrowserBot",
    access: "Forge",
    latest: "1.0.0",
    dependencies: [
      {
        name: "Chromium Runtime",
        version: "131.0",
        note: "Required for browser automation when installing manually via ZIP",
        url: "https://dl.vib.tools/runtimes/chromium-131-win-x64.zip",
        required: true
      },
      {
        name: "VC++ Redistributable",
        url: "https://aka.ms/vs/17/release/vc_redist.x64.exe",
        required: false
      }
    ],
    versions: {
      "1.0.0": { url: "https://dl.vib.tools/BrowserBot/v1.0.0/BrowserBot.zip" }
    }
  };

  assert.equal(validateAppConfig(validForgeApp).ok, true);

  // Reject invalid access tier
  assert.equal(validateAppConfig({ ...validForgeApp, access: "Community" }).ok, false);

  // Reject empty dependencies array
  assert.equal(validateAppConfig({ ...validForgeApp, dependencies: [] }).ok, false);

  // Reject non-HTTPS or credentialed dependency URL
  assert.equal(
    validateAppConfig({
      ...validForgeApp,
      dependencies: [{ name: "Tool", url: "http://example.com/tool.exe" }]
    }).ok,
    false
  );
  assert.equal(
    validateAppConfig({
      ...validForgeApp,
      dependencies: [{ name: "Tool", url: "https://user:pass@example.com/tool.exe" }]
    }).ok,
    false
  );

  // Reject unknown property inside dependency item (additionalProperties: false)
  assert.equal(
    validateAppConfig({
      ...validForgeApp,
      dependencies: [{ name: "Tool", url: "https://example.com/tool.exe", extra: true }]
    }).ok,
    false
  );

  // Reject non-boolean required flag
  assert.equal(
    validateAppConfig({
      ...validForgeApp,
      dependencies: [{ name: "Tool", url: "https://example.com/tool.exe", required: "yes" }]
    }).ok,
    false
  );
});

test("fetchRepoFile falls back to raw.githubusercontent.com when api.github.com returns 403 rate limit", async () => {
  const originalFetch = globalThis.fetch;
  const calGridV106 = {
    $schema: "https://apps.vib.tools/schemas/vibtools-app.schema.json",
    schemaVersion: 1,
    slug: "calgrid",
    name: "CalGrid",
    tagline: "Create and personalize Google Calendar invitations in multiple Windows workspaces.",
    category: "Productivity",
    access: "Paid",
    icon: "https://raw.githubusercontent.com/vibdocs/CalGrid/main/.vibtools/logo.png",
    latest: "1.0.6",
    installer: { type: "powershell", script: "https://dl.vib.tools/CalGrid/installer.ps1" },
    docs: { features: ".vibtools/apps/features.md", changelog: ".vibtools/apps/changelog.md" },
    platforms: ["Windows 10/11"],
    architectures: ["x64"],
    versions: {
      "1.0.6": {
        url: "https://dl.vib.tools/CalGrid/v1.0.6/CalGrid-v1.0.6-win-x64.zip",
        installer: "https://dl.vib.tools/CalGrid/v1.0.6/installer.ps1",
        size: "183 MiB",
        sha256: "4e670a387db320f470428413d72f24db7b1820bb88dd493d03c3d4891509a84d",
        released_at: "2026-11-21",
        channel: "stable"
      }
    }
  };

  let hitApi = false;
  let hitRaw = false;
  const testRepo = "vibdocs/CalGrid-rate-limit-test";
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.startsWith(`https://api.github.com/repos/${testRepo}/contents/.vibtools/apps/app.config.json`)) {
      hitApi = true;
      return new Response("API rate limit exceeded", { status: 403 });
    }
    if (u === `https://raw.githubusercontent.com/${testRepo}/main/.vibtools/apps/app.config.json`) {
      hitRaw = true;
      return new Response(JSON.stringify(calGridV106), { status: 200 });
    }
    return new Response("Not Found", { status: 404 });
  };

  try {
    const res = await fetchAppConfig({ repo: testRepo, branch: "main", featured: false }, {}, {});
    assert.equal(hitApi, true);
    assert.equal(hitRaw, true);
    assert.equal(res.ok, true);
    assert.equal(res.config.latest, "1.0.6");
    assert.equal(res.config.versions["1.0.6"].size, "183 MiB");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("vibdocs/GM2.2-Runner resolves gm2-2-runner on fast-path, validates dependencies[], and defaults icon to .vibtools/logo.png", async () => {
  const originalFetch = globalThis.fetch;
  const gmRunnerConfig = {
    $schema: "https://apps.vib.tools/schemas/vibtools-app.schema.json",
    schemaVersion: 1,
    slug: "gm2-2-runner",
    name: "GM Mailer 2.2 Runner",
    tagline: "Windows companion app for licensed GM MAILER sessions, running modes, and activity monitoring.",
    category: "Utilities",
    access: "Paid",
    latest: "v2.2.10",
    installer: {
      type: "powershell",
      script: "https://dl.vib.tools/gm2-2-runner/installer.ps1"
    },
    docs: {
      features: ".vibtools/apps/features.md",
      changelog: ".vibtools/apps/changelog.md"
    },
    platforms: ["Windows"],
    architectures: ["x64"],
    requirements: [
      "Windows 64-bit desktop computer",
      "Internet access and a valid Runner license for activation and sign-in",
      "GM MAILER v2.2 companion application",
      "Google Chrome for companion application browser activities"
    ],
    dependencies: [
      {
        name: "GM MAILER v2.2 (companion application)",
        url: "https://dl.ha4k.in/GM/v2.2/GM_MAILER_v2.2.zip",
        note: "Separate GM MAILER application used by Runner.",
        required: true
      },
      {
        name: "Google Chrome",
        url: "https://dl.google.com/dl/chrome/install/googlechromestandaloneenterprise64.msi",
        note: "Install if Chrome is not already available on the PC.",
        required: true
      }
    ],
    links: {
      support: "https://support.vib.tools/"
    },
    versions: {
      "v2.2.10": {
        url: "https://dl.vib.tools/gm2-2-runner/v2.2.10/GM_Mailer_Runner_v2.2.10.zip",
        installer: "https://dl.vib.tools/gm2-2-runner/v2.2.10/installer.ps1",
        size: "103.38 MiB",
        sha256: "a9557bfbebc5d981e0c593b9ddc1e9fd1c80abc42600ed97e7739ff42bc29091",
        released_at: "2026-11-23",
        channel: "stable"
      }
    }
  };

  const fetchedUrls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    fetchedUrls.push(u);
    if (u.includes("vibdocs/GM2.2-Runner-test") && u.includes(".vibtools/apps/app.config.json")) {
      return new Response(JSON.stringify(gmRunnerConfig), { status: 200 });
    }
    return new Response("Not Found", { status: 404 });
  };

  try {
    const entries = getRegistry([
      "https://github.com/vibdocs/CalGrid-other",
      "https://github.com/vibdocs/GM2.2-Runner-test"
    ]);
    const resolved = await resolveAppBySlug("gm2-2-runner", {}, {}, {
      entries: [
        entries[0],
        { ...entries[1], repoName: "GM2.2-Runner" }
      ]
    });
    assert.ok(resolved, "gm2-2-runner should resolve via dot-to-hyphen fast path");
    assert.equal(fetchedUrls.length, 1, "Should resolve in 1 single fetch on fast path without scanning other repos");
    assert.equal(resolved.config.slug, "gm2-2-runner");
    assert.equal(resolved.config.latest, "v2.2.10");
    assert.equal(resolved.config.dependencies.length, 2);
    assert.equal(
      resolved.config.icon,
      "https://raw.githubusercontent.com/vibdocs/GM2.2-Runner-test/main/.vibtools/logo.png"
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("vibdocs/GoldMailer_Runner resolves goldmailer-runner on underscore-to-hyphen fast path with Forge access and dependencies[]", async () => {
  const originalFetch = globalThis.fetch;
  const goldRunnerConfig = {
    $schema: "https://apps.vib.tools/schemas/vibtools-app.schema.json",
    schemaVersion: 1,
    slug: "goldmailer-runner",
    name: "GoldMailer Runner",
    tagline: "Windows controller, network bridge, and license manager for GoldMailer",
    category: "Utilities",
    access: "Forge",
    icon: "https://raw.githubusercontent.com/vibdocs/GoldMailer_Runner/main/.vibtools/logo.png",
    latest: "v1.1.12",
    installer: {
      type: "powershell",
      script: "https://dl.vib.tools/GoldMailer_Runner/installer.ps1"
    },
    docs: {
      features: ".vibtools/apps/features.md",
      changelog: ".vibtools/apps/changelog.md"
    },
    platforms: ["Windows 10/11"],
    architectures: ["x64"],
    requirements: [
      "Windows 10 / Windows 11 (64-bit)",
      "Administrator privileges (UAC)",
      "Google Chrome 114 (64-bit) for GoldMailer automation",
      "Active GoldMailer license key"
    ],
    dependencies: [
      {
        name: "Google Chrome 114 (64-bit)",
        url: "https://dl.vib.tools/chrome/Google_Chrome_(64bit)_v114.0.5735.199.exe",
        version: "114.0.5735.199",
        note: "Required browser runtime for GoldMailer automation.",
        required: true
      },
      {
        name: "GoldMailer Core",
        url: "https://dl.ha4k.in/Gold/v2.0/GoldMailer.zip",
        note: "Target GoldMailer.exe application launched by GoldMailer Runner.",
        required: true
      }
    ],
    links: {
      docs: "https://docs.vib.tools/goldmailer-runner",
      homepage: "https://vib.tools/"
    },
    versions: {
      "v1.1.12": {
        url: "https://dl.vib.tools/GoldMailer_Runner/v1.1.12/GoldMailer_Runner-v1.1.12-win-x64.zip",
        installer: "https://dl.vib.tools/GoldMailer_Runner/v1.1.12/installer.ps1",
        size: "28.4 MB",
        sha256: "57c9825f0e4e9d1836049c56577ed6b14b38defd30bf6f4b174055f7c364b697",
        released_at: "2026-12-03",
        channel: "stable"
      }
    }
  };

  const fetchedUrls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    fetchedUrls.push(u);
    if (u.includes("vibdocs/GoldMailer_Runner-test") && u.includes(".vibtools/apps/app.config.json")) {
      return new Response(JSON.stringify(goldRunnerConfig), { status: 200 });
    }
    return new Response("Not Found", { status: 404 });
  };

  try {
    const entries = getRegistry([
      "https://github.com/vibdocs/CalGrid-other",
      "https://github.com/vibdocs/GoldMailer_Runner-test"
    ]);
    const resolved = await resolveAppBySlug("goldmailer-runner", {}, {}, {
      entries: [
        entries[0],
        { ...entries[1], repoName: "GoldMailer_Runner" }
      ]
    });
    assert.ok(resolved, "goldmailer-runner should resolve via underscore-to-hyphen fast path");
    assert.equal(fetchedUrls.length, 1, "Should resolve in 1 single fetch on fast path without scanning other repos");
    assert.equal(resolved.config.slug, "goldmailer-runner");
    assert.equal(resolved.config.access, "Forge");
    assert.equal(resolved.config.latest, "v1.1.12");
    assert.equal(resolved.config.dependencies.length, 2);
    assert.equal(resolved.config.dependencies[0].version, "114.0.5735.199");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("vibdocs/Mailora_Runner resolves mailora-runner on underscore-to-hyphen fast path with SVG icon, Desktop Apps category, and dependencies[]", async () => {
  const originalFetch = globalThis.fetch;
  const mailoraConfig = {
    $schema: "https://apps.vib.tools/schemas/vibtools-app.schema.json",
    schemaVersion: 1,
    slug: "mailora-runner",
    name: "Mailora Runner",
    tagline: "Windows desktop launcher, license manager, and runtime controller for Mailora",
    category: "Desktop Apps",
    access: "Forge",
    icon: "https://raw.githubusercontent.com/vibdocs/Mailora_Runner/main/.vibtools/icon.svg",
    latest: "v1.1.13",
    installer: {
      type: "powershell",
      script: ".vibtools/apps/installer.ps1"
    },
    docs: {
      features: ".vibtools/apps/features.md",
      changelog: ".vibtools/apps/changelog.md"
    },
    platforms: ["Windows 10/11"],
    architectures: ["x64"],
    requirements: [
      "Windows 10 / Windows 11 (64-bit)",
      "Administrator privileges (UAC elevation)",
      "Google Chrome 114 (114.0.5735.199)",
      "PowerShell 5.1 or PowerShell 7+"
    ],
    dependencies: [
      {
        name: "Google Chrome 114",
        version: "114.0.5735.199",
        url: "https://dl.vib.tools/chrome/Google_Chrome_(64bit)_v114.0.5735.199.exe",
        note: "Required browser version for Mailora automation compatibility.",
        required: true
      },
      {
        name: "Mailora Core",
        version: "5.0.0",
        url: "https://dl.ha4k.in/mailora/v5.0.0/mailora.zip",
        note: "Target mailora.exe application managed by Mailora Runner.",
        required: true
      }
    ],
    links: {
      docs: "https://docs.vib.tools/mailora-runner",
      homepage: "https://vib.tools/",
      source: "https://github.com/vibdocs/Mailora_Runner"
    },
    versions: {
      "v1.1.13": {
        url: "https://dl.vib.tools/Mailora_Runner/v1.1.13/Mailora_Runner-v1.1.13-win-x64.zip",
        size: "26.5 MB",
        released_at: "2026-10-26",
        channel: "stable"
      }
    }
  };

  const fetchedUrls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    fetchedUrls.push(u);
    if (u.includes("vibdocs/Mailora_Runner-test") && u.includes(".vibtools/apps/app.config.json")) {
      return new Response(JSON.stringify(mailoraConfig), { status: 200 });
    }
    return new Response("Not Found", { status: 404 });
  };

  try {
    const entries = getRegistry([
      "https://github.com/vibdocs/CalGrid-other",
      "https://github.com/vibdocs/Mailora_Runner-test"
    ]);
    const resolved = await resolveAppBySlug("mailora-runner", {}, {}, {
      entries: [
        entries[0],
        { ...entries[1], repoName: "Mailora_Runner" }
      ]
    });
    assert.ok(resolved, "mailora-runner should resolve via underscore-to-hyphen fast path");
    assert.equal(fetchedUrls.length, 1, "Should resolve in 1 single fetch on fast path");
    assert.equal(resolved.config.slug, "mailora-runner");
    assert.equal(resolved.config.category, "Desktop Apps");
    assert.equal(resolved.config.access, "Forge");
    assert.equal(resolved.config.latest, "v1.1.13");
    assert.equal(resolved.config.dependencies.length, 2);
    assert.equal(resolved.config.dependencies[1].version, "5.0.0");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("vibdocs/p2send-extension resolves p2-send across auto-discovery scan with remote R2 installer and dependencies[]", async () => {
  const originalFetch = globalThis.fetch;
  const p2sendConfig = {
    $schema: "https://apps.vib.tools/schemas/vibtools-app.schema.json",
    schemaVersion: 1,
    slug: "p2-send",
    name: "p2 send",
    tagline: "Automate PayPal Business user and developer invites in Chrome with live logs and UK recovery.",
    category: "Browser Extensions",
    access: "Paid",
    icon: "https://raw.githubusercontent.com/vibdocs/p2send-extension/main/.vibtools/logo.png",
    latest: "3.0.2",
    installer: {
      type: "powershell",
      script: "https://dl.vib.tools/extension/p2-send/installer.ps1"
    },
    docs: {
      features: ".vibtools/apps/features.md",
      changelog: ".vibtools/apps/changelog.md"
    },
    platforms: ["Windows 10/11"],
    architectures: ["x64"],
    requirements: [
      "Windows 10 or Windows 11 (64-bit) with PowerShell 5.1+ for CLI installer",
      "Google Chrome Desktop installed",
      "Active p2 send LicenX license key and PayPal Business Manage Users access"
    ],
    dependencies: [
      {
        name: "Google Chrome",
        url: "https://www.google.com/chrome/",
        required: true,
        note: "Desktop Google Chrome browser required to load the extension manually or via launcher."
      },
      {
        name: "p2 send Chrome Launcher",
        url: "https://dl.vib.tools/extension/p2-send/v3.0.2/launcher.exe",
        version: "0.1.0",
        required: false,
        note: "Optional isolated CDP Chrome helper auto-installed by the PowerShell CLI script."
      }
    ],
    links: {
      docs: "https://docs.vib.tools/p2-send",
      source: "https://github.com/vibdocs/p2send-extension",
      license: "https://vib.tools/"
    },
    versions: {
      "3.0.2": {
        url: "https://dl.vib.tools/extension/p2-send/v3.0.2/p2-send-v3.0.2-chrome.zip",
        installer: "https://dl.vib.tools/extension/p2-send/v3.0.2/installer.ps1",
        size: "278 KB",
        sha256: "cc18b66a6da3ac268b00d906df6967e5f97ce7d5dfc153b2afe69dfb47bf3299",
        released_at: "2026-12-15",
        channel: "stable"
      },
      "3.0.1": {
        url: "https://dl.vib.tools/extension/p2-send/v3.0.1/p2-send-v3.0.1-chrome.zip",
        size: "275 KB",
        sha256: "45fc576c5e90f7eb1c50bd7f27ce20529262c70bbd1342e75ce2e3dee271c4fd",
        released_at: "2026-12-15",
        channel: "stable",
        deprecated: true
      }
    }
  };

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("vibdocs/p2send-extension-test") && u.includes(".vibtools/apps/app.config.json")) {
      return new Response(JSON.stringify(p2sendConfig), { status: 200 });
    }
    return new Response("Not Found", { status: 404 });
  };

  try {
    const entries = getRegistry([
      "https://github.com/vibdocs/CalGrid-other",
      "https://github.com/vibdocs/p2send-extension-test"
    ]);
    const resolved = await resolveAppBySlug("p2-send", {}, {}, { entries });
    assert.ok(resolved, "p2-send should resolve from vibdocs/p2send-extension-test");
    assert.equal(resolved.config.slug, "p2-send");
    assert.equal(resolved.config.category, "Browser Extensions");
    assert.equal(resolved.config.access, "Paid");
    assert.equal(resolved.config.latest, "3.0.2");
    assert.equal(resolved.config.dependencies.length, 2);
    assert.equal(
      resolved.config.installer.script,
      "https://dl.vib.tools/extension/p2-send/installer.ps1"
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("GitLab support: fetchRepoFile uses GitLab API v4 with PRIVATE-TOKEN and /-/raw fallback; LlamaGate and EasyDesk resolve cleanly", async () => {
  const originalFetch = globalThis.fetch;

  const llamaConfig = {
    $schema: "https://apps.vib.tools/schemas/vibtools-app.schema.json",
    schemaVersion: 1,
    slug: "llamagate",
    name: "LlamaGate",
    tagline: "Portable OpenAI-compatible local LLM gateway for Windows with instant TryCloudflare HTTPS.",
    category: "AI & LLM",
    access: "Free",
    icon: "https://gitlab.com/vibtools-io/LlamaGate/-/raw/main/.vibtools/logo.png",
    latest: "v0.1.0",
    installer: "https://dl.vib.tools/LlamaGate/installer.ps1",
    platforms: ["Windows"],
    architectures: ["x64"],
    requirements: {
      OS: "Windows 10 / 11 (64-bit)",
      CPU: "x86_64 with AVX2 support"
    },
    dependencies: [
      {
        name: "Microsoft Visual C++ Redistributable (x64)",
        url: "https://aka.ms/vs/17/release/vc_redist.x64.exe",
        note: "Required by llama-server.exe",
        required: true
      }
    ],
    docs: {
      features: ".vibtools/apps/features.md",
      changelog: ".vibtools/apps/changelog.md"
    },
    links: {
      docs: "https://docs.vib.tools/llamagate",
      source: "https://gitlab.com/vibtools-io/LlamaGate"
    },
    versions: {
      "v0.1.0": {
        url: "https://dl.vib.tools/LlamaGate/v0.1.0/LlamaGate-v0.1.0-windows-x64.zip",
        installer: "https://dl.vib.tools/LlamaGate/v0.1.0/installer.ps1",
        size: "1.88 MB",
        sha256: "b94df5d8f03f761ad3b1fd474bb4044c169db3aa2fea436b7c09e02802826b13",
        released_at: "2026-12-17",
        channel: "stable",
        deprecated: false
      }
    }
  };

  const easyConfig = {
    $schema: "https://apps.vib.tools/schemas/vibtools-app.schema.json",
    schemaVersion: 1,
    slug: "easydesk",
    name: "EasyDesk",
    tagline: "Lightweight Windows x64 Streamable HTTP MCP server with 32 tools for shell, filesystem, vision, UIA, and CDP.",
    category: "Desktop Automation",
    access: "Free",
    latest: "v1.0.0",
    installer: {
      type: "powershell",
      script: "https://dl.vib.tools/easydesk/installer.ps1"
    },
    docs: {
      features: ".vibtools/apps/features.md",
      changelog: ".vibtools/apps/changelog.md"
    },
    platforms: ["Windows 10/11"],
    architectures: ["x64"],
    versions: {
      "v1.0.0": {
        url: "https://dl.vib.tools/easydesk/v1.0.0/EasyDesk-v1.0.0-win-x64.exe",
        size: "22.85 MiB",
        sha256: "14f5d94611de6301bd142fcec2b3f1d72947f4a0d7ca1a87f1772ae29d35a73e",
        released_at: "2026-12-17",
        channel: "stable"
      }
    }
  };

  const seenRequests = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    seenRequests.push({ url: u, headers: init?.headers || {} });

    if (u.startsWith("https://gitlab.com/api/v4/projects/vibtools-io%2FLlamaGate-test/repository/files/")) {
      return new Response("Too Many Requests", { status: 429 });
    }
    if (u === "https://gitlab.com/vibtools-io/LlamaGate-test/-/raw/main/.vibtools/apps/app.config.json") {
      return new Response(JSON.stringify(llamaConfig), { status: 200 });
    }
    if (u.startsWith("https://gitlab.com/api/v4/projects/vibtools-io%2FEasyDesk-test/repository/files/")) {
      return new Response(JSON.stringify(easyConfig), { status: 200 });
    }
    return new Response("Not Found", { status: 404 });
  };

  try {
    const entries = getRegistry([
      "https://gitlab.com/vibtools-io/LlamaGate-test",
      "https://gitlab.com/vibtools-io/EasyDesk-test"
    ]);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].provider, "gitlab");
    assert.equal(entries[1].provider, "gitlab");

    const env = { GITLAB_TOKEN: "glpat-secret-test" };
    const llamaResolved = await resolveAppBySlug("llamagate", env, {}, { entries });
    assert.ok(llamaResolved, "llamagate should resolve via /-/raw fallback when GitLab API returns 429");
    assert.equal(llamaResolved.config.slug, "llamagate");
    assert.equal(llamaResolved.config.category, "AI & LLM");

    const easyResolved = await resolveAppBySlug("easydesk", env, {}, { entries });
    assert.ok(easyResolved, "easydesk should resolve via GitLab API v4");
    assert.equal(
      easyResolved.config.icon,
      "https://gitlab.com/vibtools-io/EasyDesk-test/-/raw/main/.vibtools/logo.png"
    );

    const apiCall = seenRequests.find((r) =>
      r.url.includes("gitlab.com/api/v4/projects/vibtools-io%2FEasyDesk-test")
    );
    assert.ok(apiCall, "GitLab API v4 should be called for EasyDesk");
    assert.equal(apiCall.headers["PRIVATE-TOKEN"], "glpat-secret-test");
  } finally {
    globalThis.fetch = originalFetch;
  }
});




