// End-to-end test against GitHub's real API — the whole sync, not the table.
//
// The plugin runs inside Textus, so this test mocks the `textus` API (an
// in-memory folder, a fetch that goes straight to the network) and drives the
// real plugin: activate → connect → first push → change → merge → conflict →
// resolve → deletion → restore. Everything lands in a private scratch
// repository on its own branch, deleted again at the end.
//
// Run: GITHUB_E2E_TOKEN=<token with repo scope> node --test test/e2e.test.js
// Without the token the file skips itself.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const TOKEN = process.env.GITHUB_E2E_TOKEN || "";
const OWNER = process.env.GITHUB_E2E_OWNER || "luckylew23";
const REPO = "textus-plugin-e2e";
const BRANCH = "e2e-" + Date.now();
const API = "https://api.github.com";

if (!TOKEN) {
  test("e2e: no token, skipping", () => {
    assert.ok(true, "set GITHUB_E2E_TOKEN to run the end-to-end test");
  });
} else {
  run();
}

function run() {
  // --- the mock Textus -----------------------------------------------------

  const ROOT = "/ws";
  const files = new Map(); // absolute path -> Uint8Array
  const trashed = [];

  function statOf(bytes) {
    return { size: bytes.length, modifiedMs: 1000 };
  }

  const textus = {
    l10n: { t: (key, ...args) => [key, ...args].join("|") },
    // net.fetch answers Textus's shape, not the browser's: headers is a
    // plain record, and the body comes from text()/json()/bytes().
    net: {
      fetch: async (...args) => {
        const response = await fetch(...args);
        const headers = {};
        response.headers.forEach((value, key) => {
          headers[key] = value;
        });
        return {
          status: response.status,
          ok: response.ok,
          headers,
          text: () => response.text(),
          json: async () => {
            const text = await response.text();
            return text ? JSON.parse(text) : null;
          },
          bytes: async () => new Uint8Array(await response.arrayBuffer()),
        };
      },
    },
    commands: { register: () => ({ dispose() {} }) },
    views: {
      registerWebview: () => ({ dispose() {} }),
      registerSettingsPage: () => ({ dispose() {} }),
    },
    layout: {
      showSidebarTab: async () => {},
      openSettings: async () => {},
    },
    ui: { statusItem: () => ({ show() {}, dispose() {} }) },
    files: {
      root: async () => ROOT,
      onDidSave: () => ({ dispose() {} }),
      onDidChangeRoot: () => ({ dispose() {} }),
      list: async (dir) => {
        const prefix = dir === ROOT ? "" : dir.replace(/\/$/, "") + "/";
        return [...files.entries()]
          .filter(([p]) => p.startsWith(prefix) && p !== dir)
          .map(([p, bytes]) => ({
            rel: p.slice(ROOT.length + 1),
            path: p,
            isDir: false,
            ...statOf(bytes),
          }));
      },
      read: async (p) => {
        if (!files.has(p)) throw new Error("ENOENT " + p);
        return files.get(p);
      },
      write: async (p, bytes) => {
        files.set(p, bytes);
      },
      stat: async (p) => {
        if (!files.has(p)) throw new Error("ENOENT " + p);
        return statOf(files.get(p));
      },
      trash: async (p) => {
        if (!files.has(p)) throw new Error("ENOENT " + p);
        trashed.push(p);
        files.delete(p);
      },
      createFolder: async () => {}, // the in-memory folder has no directories
    },
  };
  globalThis.textus = textus;

  const ctx = {
    subscriptions: [],
    plugin: {
      readText: async (name) =>
        require("node:fs").readFileSync(path.join(__dirname, "..", name), "utf8"),
    },
    secrets: {
      store: new Map(),
      get: async (k) => ctx.secrets.store.get(k) ?? null,
      set: async (k, v) => void ctx.secrets.store.set(k, v),
    },
    storage: {
      project: {
        store: new Map(),
        get: async (k) => ctx.storage.project.store.get(k) ?? null,
        set: async (k, v) => void ctx.storage.project.store.set(k, v),
        delete: async (k) => void ctx.storage.project.store.delete(k),
      },
    },
    log: { warn: () => {}, info: () => {}, error: () => {} },
  };

  const host = require("../host.js");
  const plugin = host.activate(ctx);
  // A webview to receive the broadcasts, so `post()` has somewhere to go.
  plugin.resolve(
    {
      postMessage: async () => {},
      onDidReceiveMessage: () => ({ dispose() {} }),
      onDidDispose: () => ({ dispose() {} }),
    },
    "sidebar",
  );

  // --- GitHub helpers -------------------------------------------------------

  const gh = async (method, urlPath, body) => {
    const response = await fetch(API + urlPath, {
      method,
      headers: {
        Authorization: "Bearer " + TOKEN,
        Accept: "application/vnd.github+json",
        "User-Agent": "e2e-test",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    const data = text ? JSON.parse(text) : null;
    return { status: response.status, data };
  };

  const blobSha = (bytes) =>
    require("node:crypto")
      .createHash("sha1")
      .update("blob " + bytes.length + "\0")
      .update(bytes)
      .digest("hex");

  const put = (rel, text) => void files.set(ROOT + "/" + rel, Buffer.from(text, "utf8"));
  const localSha = (rel) => blobSha(files.get(ROOT + "/" + rel));

  let created = false;

  async function ensureRepo() {
    let status = (await gh("GET", `/repos/${OWNER}/${REPO}`)).status;
    if (status !== 200) {
      const made = await gh("POST", "/user/repos", {
        name: REPO,
        private: true,
        auto_init: false,
        description: "Scratch repository for the github-sync plugin's e2e test",
      });
      assert.equal(made.status, 201, "scratch repository created");
      created = true;
    }
    // GitHub refuses to create a ref on an empty repository (409), so the
    // default branch has to carry at least one commit before the plugin's
    // own branch is made.
    if ((await gh("GET", `/repos/${OWNER}/${REPO}/branches/main`)).status === 404) {
      await remotePutOnMain();
    }
  }

  async function remotePutOnMain() {
    const bytes = Buffer.from("scratch repository for e2e tests\n", "utf8");
    const response = await gh("PUT", `/repos/${OWNER}/${REPO}/contents/README.md`, {
      message: "e2e: initial commit",
      content: bytes.toString("base64"),
      branch: "main",
    });
    assert.equal(response.status, 200, "main branch initialised");
  }

  async function remoteTree() {
    const head = await gh("GET", `/repos/${OWNER}/${REPO}/branches/${BRANCH}`);
    if (head.status === 404) return new Map();
    assert.equal(head.status, 200, "branch exists");
    const tree = await gh(
      "GET",
      `/repos/${OWNER}/${REPO}/git/trees/${head.data.commit.commit.tree.sha}?recursive=1`,
    );
    const out = new Map();
    for (const entry of tree.data.tree || []) {
      if (entry.type === "blob") out.set(entry.path, entry.sha);
    }
    return out;
  }

  // Writes a commit straight to GitHub, bypassing the plugin: the way "the
  // file changed elsewhere" arrives.
  async function remotePut(rel, text, message) {
    const bytes = Buffer.from(text, "utf8");
    const existing = (await remoteTree()).get(rel);
    const body = {
      message: message || "e2e: remote change",
      content: bytes.toString("base64"),
      branch: BRANCH,
    };
    if (existing) body.sha = existing;
    const response = await gh("PUT", `/repos/${OWNER}/${REPO}/contents/${rel}`, body);
    assert.equal(response.status, 200, "remote write " + rel);
  }

  async function remoteDelete(rel, message) {
    const existing = (await remoteTree()).get(rel);
    assert.ok(existing, "remote file to delete exists: " + rel);
    const response = await gh("DELETE", `/repos/${OWNER}/${REPO}/contents/${rel}`, {
      message: message || "e2e: remote deletion",
      sha: existing,
      branch: BRANCH,
    });
    assert.equal(response.status, 200, "remote delete " + rel);
  }

  const cleanups = [];

  // --- the test -------------------------------------------------------------

  test("github-sync e2e: full cycle against the real API", async (t) => {
    t.after(async () => {
      for (const fn of cleanups) await fn().catch(() => {});
    });

    await ensureRepo();
    cleanups.push(() =>
      gh("DELETE", `/repos/${OWNER}/${REPO}/git/refs/heads/${BRANCH}`),
    );

    // -- connect: the token answers, the account is known -------------------
    await plugin.connect(TOKEN);
    assert.equal(plugin.state.connected, true, "connected");
    assert.equal(plugin.state.login, OWNER, "login recognised");

    // -- configure: a fresh folder and the scratch repository ---------------
    plugin.config.owner = OWNER;
    plugin.config.repo = REPO;
    plugin.config.branch = BRANCH;
    plugin.state.configured = true;

    put("notes/a.md", "# alpha\n");
    put("notes/sub/b.md", "beta\n");
    put("pictures/pic.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]));
    put(".textus/plugins/luckylew23.github-sync/state.json", "{}");
    put(".git/HEAD", "ref: refs/heads/main\n");

    // -- first connection, push: everything lands on GitHub -----------------
    await plugin.run("push");
    assert.equal(plugin.state.error, null, "first push has no error: " + plugin.state.error);

    let tree = await remoteTree();
    assert.equal(tree.get("notes/a.md"), localSha("notes/a.md"), "a.md on GitHub");
    assert.equal(tree.get("notes/sub/b.md"), localSha("notes/sub/b.md"), "b.md on GitHub");
    assert.equal(tree.get("pictures/pic.png"), localSha("pictures/pic.png"), "binary on GitHub");
    assert.ok(!tree.has(".textus/plugins/luckylew23.github-sync/state.json"), ".textus never syncs");
    assert.ok(!tree.has(".git/HEAD"), ".git never syncs");
    assert.ok(plugin.base.commit, "base recorded");
    assert.equal(
      Object.keys(plugin.base.files).length,
      3,
      "the base holds every file both sides agree on: " + JSON.stringify(Object.keys(plugin.base.files)),
    );

    // -- local change and addition: one more commit -------------------------
    put("notes/a.md", "# alpha, revised\n");
    put("notes/new.md", "new file\n");
    await plugin.run("merge");
    tree = await remoteTree();
    assert.equal(tree.get("notes/a.md"), localSha("notes/a.md"), "change pushed");
    assert.equal(tree.get("notes/new.md"), localSha("notes/new.md"), "addition pushed");

    // -- changed here, deleted there: it comes back -------------------------
    await remoteDelete("notes/new.md");
    await plugin.run("merge");
    tree = await remoteTree();
    assert.equal(tree.get("notes/new.md"), localSha("notes/new.md"), "restored from local");

    // -- changed there, untouched here: it comes down ------------------------
    await remotePut("notes/a.md", "# changed on GitHub\n");
    await plugin.run("merge");
    const down = Buffer.from(files.get(ROOT + "/notes/a.md")).toString("utf8");
    assert.equal(down, "# changed on GitHub\n", "remote change downloaded");

    // -- deleted here, untouched there: GitHub copy keeps in .trash ----------
    const shaBeforeDelete = localSha("notes/sub/b.md");
    files.delete(ROOT + "/notes/sub/b.md");
    await plugin.run("merge");
    tree = await remoteTree();
    assert.ok(!tree.has("notes/sub/b.md"), "deleted on GitHub");
    const trashEntries = [...tree.keys()].filter((p) => p.startsWith(".trash/"));
    assert.equal(trashEntries.length, 1, "one trash copy: " + trashEntries.join(","));
    assert.ok(trashEntries[0].endsWith("notes/sub/b.md"), "trash keeps the path: " + trashEntries[0]);
    assert.equal(tree.get(trashEntries[0]), shaBeforeDelete, "trash blob is the old blob");
    assert.deepEqual(plugin.pendingDeletions, {}, "the mark is cleared once GitHub has the deletion");
    // The local file was deleted by the user themselves; nothing to keep here.

    // -- conflict both ways: winner stays, loser goes to .trash --------------
    put("notes/a.md", "# local edit\n");
    await remotePut("notes/a.md", "# remote edit\n");
    await plugin.run("merge");
    assert.equal(plugin.state.conflicts.length, 1, "conflict raised");
    assert.equal(plugin.state.conflicts[0].path, "notes/a.md", "the right file");

    const before = await remoteTree();
    const remoteSha = before.get("notes/a.md");
    await plugin.resolveConflict(plugin.findConflict("notes/a.md"), "both");
    tree = await remoteTree();
    assert.equal(tree.get("notes/a.md"), localSha("notes/a.md"), "local version wins the path");
    const kept = [...tree.keys()].find((p) => p.startsWith(".trash/") && p.endsWith("notes/a.md"));
    assert.ok(kept, "GitHub's version kept in .trash: " + kept);
    assert.equal(tree.get(kept), remoteSha, "trash reuses the blob sha — 0 bytes uploaded");

    const local = Buffer.from(files.get(ROOT + "/notes/a.md")).toString("utf8");
    assert.equal(local, "# local edit\n", "local copy untouched in place");

    // -- disconnected again cleanly ------------------------------------------
    assert.equal(plugin.state.conflicts.length, 0, "conflict cleared after resolve");
    assert.ok(plugin.base.commit, "base survives the whole cycle");
  });
}
