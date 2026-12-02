// GitHub Sync — keeps a Textus folder as a plain git repository on GitHub.
//
// Design notes (why the sync looks like this):
//
// - One sync is one commit: blobs, then a tree, then a commit, then the ref
//   moves. A sync that dies half way leaves the branch exactly as it was, so
//   the repository can never hold half of a change.
// - The plugin remembers, per path, the blob hash both sides agreed on
//   ("base"). Every decision compares three states - local, remote, base.
//   Without base "deleted here" and "added there" look identical, and
//   guessing which one it is is how sync plugins lose files.
// - Deleting is the one irreversible act, so it never happens on its own: a
//   file deleted on GitHub is put back here unless this folder's own
//   deletion is what removed it. The cloud-sync plugin learned that the hard
//   way; this plugin keeps the rule.
// - The remote side is an ordinary git repository - real paths, no encrypted
//   chunks, no lock or manifest files. Any git client can read it, and a
//   sync costs a handful of requests instead of three per file, which keeps
//   it inside GitHub's 5000 requests an hour.
// - Nothing is filtered by file type. The settings say what to leave out
//   (gitignore syntax) and how large a file may be; what is skipped is
//   reported, not silently dropped.

const PLUGIN_ID = "luckylew23.github-sync";
const VIEW_ID = PLUGIN_ID + ".tab";
const STATUS_ID = PLUGIN_ID + ".status";
const API = "https://api.github.com";
// GitHub's REST API refuses every request without a User-Agent header
// ("Request blocked"), so it goes on explicitly with every one.
const VERSION = "0.4.21";
const PUSH_RETRIES = 3;
const MAX_BLOB = 32 * 1024 * 1024;
const DEFAULT_MAX_FILE = 32 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30 * 1000;

// What syncs is decided by the rules — the folder's .gitignore, which
// carries the settings page's custom rules as a marked block at its end.
// Three places never sync, whatever the rules say: .git is a repository of
// its own (writing into it would corrupt it), .textus holds this plugin's
// own state, and .trash is where a discarded version is kept (a trash that
// synced would shuffle its own copies back and forth every time).
const TRASH_DIR = ".trash/";
function hardExcluded(rel) {
  return (
    rel.startsWith(TRASH_DIR) ||
    /(^|\/)\.git\//.test(rel) ||
    /(^|\/)\.textus\//.test(rel)
  );
}

// The trash is this plugin's own folder: the copies of the versions a sync
// discards. It never travels, and it is in the exclusion list from the
// start so any other git tool in the folder leaves it alone too.
const DEFAULT_CUSTOM_RULES = ".trash/\n";

/** The rules with the trash in them, whatever the user wrote. */
function withTrashRule(text) {
  const lines = String(text || "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.some((line) => line === ".trash/" || line === ".trash"))
    lines.unshift(".trash/");
  return lines.join("\n") + "\n";
}


// No rules come built in: what syncs is whatever the folder's .gitignore
// says — the settings page's custom rules are saved into it (see the
// managed block above). The field below only mirrors what the block holds,
// so the textarea can show it before the next save.
const DEFAULTS = {
  username: "", // the name typed in step 1; the token's account has the final say
  login: "", // the GitHub account the token belongs to, shown in Settings
  owner: "",
  repo: "",
  branch: "main",
  mode: "merge", // merge | push | pull
  onRemoteDelete: "restore", // restore | delete
  conflictPolicy: "ask", // ask | local | remote | both
  maxFileSize: DEFAULT_MAX_FILE,
  maxSizeEnabled: true, // when off, only the hard blob limit applies
  // The rules typed on the settings page, kept with the project's plugin
  // data (it travels with the folder); the .gitignore is read, never
  // written, because Textus keeps dot-named files closed to plugins.
  customRules: DEFAULT_CUSTOM_RULES,
  gitignore: true, // follow the folder's own .gitignore
  commitMessage: "",
  // The last sync's file list under the buttons — opt-in: a narrow sidebar
  // is not the place for a list nobody asked to see.
  showLastFiles: false,
  // Days the repository's .trash copies are kept; 0 keeps them forever.
  keepDays: 90,
  autoPush: true,
  autoPull: true,
  pullMinutes: 5,
  settleSeconds: 5,
  syncOnOpen: false,
  last: null,
};

// --- bytes and hashes ----------------------------------------------------

function bytesToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

// GitHub's contents API carries file bytes as base64 — this is only that
// wire format being unpacked and packed, never code or strings to run.
function base64ToBytes(text) {
  const binary = atob(String(text || "").replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// Git names a file by the SHA-1 of "blob <length>\0<content>", so a local
// hash can be compared with a tree entry without fetching the file. This is
// what makes "did it change?" free.
async function blobSha(bytes) {
  const header = new TextEncoder().encode("blob " + bytes.length + "\u0000");
  const all = new Uint8Array(header.length + bytes.length);
  all.set(header, 0);
  all.set(bytes, header.length);
  const digest = await crypto.subtle.digest("SHA-1", all);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

// --- exclusion rules -----------------------------------------------------
//
// The gitignore subset people already know, so a copied .gitignore behaves
// the way it does in git.

function globToRegexSource(glob) {
  let out = "";
  for (let i = 0; i < glob.length; ) {
    const piece = glob.slice(i).match(/^(\*\*\/|\*\*|\*|\?|\[[^\]]*\]|\\.)/u);
    if (!piece) {
      out += glob[i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      i += 1;
      continue;
    }
    const token = piece[1];
    i += token.length;
    if (token === "**/") out += "(?:[^/]+/)*";
    else if (token === "**") out += ".*";
    else if (token === "*") out += "[^/]*";
    else if (token === "?") out += "[^/]";
    else if (token.startsWith("\\")) out += token[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    else {
      const body = token.slice(1, -1);
      // [!abc] means "none of these" in a gitignore.
      out += body.startsWith("!") ? "[^" + body.slice(1) + "]" : "[" + body + "]";
    }
  }
  return out;
}

function parseRules(text) {
  const rules = [];
  for (const raw of String(text || "").split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    let negate = false;
    if (line.startsWith("!")) {
      negate = true;
      line = line.slice(1).trim();
    }
    let dirOnly = false;
    if (line.endsWith("/")) {
      dirOnly = true;
      line = line.slice(0, -1);
    }
    // A leading slash means "this path from the folder's top", as in git;
    // without it the name matches at any depth.
    const anchored = line.startsWith("/") || line.includes("/");
    line = line.replace(/^\.\//, "").replace(/^\/+/, "");
    if (!line) continue;
    const body = globToRegexSource(line);
    let regex;
    try {
      regex = anchored ? new RegExp("^" + body + "$", "u") : new RegExp("(^|/)" + body + "$", "u");
    } catch {
      continue; // an unusable rule must not break the whole sync
    }
    rules.push({ negate, dirOnly, regex });
  }
  return rules;
}


// A .gitignore in the folder is the durable rule list — the one a copied
// vault already carries. Missing is fine (no rules); present but unreadable
// is an error, because silently ignoring a half-read file would hide a
// permission problem behind a wrong sync.
async function readGitignore(root) {
  if (!root) return "";
  const path = root.replace(/[/\\]$/, "") + "/.gitignore";
  let bytes;
  try {
    bytes = await textus.files.read(path);
  } catch (error) {
    // A missing .gitignore means "no rules from there", not an error.
    try {
      await textus.files.stat(path);
    } catch {
      return "";
    }
    throw error;
  }
  return new TextDecoder().decode(bytes);
}

// The rules that apply on this machine. With the checkbox on (the
// default), the folder's .gitignore is followed and the custom rules are
// added on top of it. With it off, only the custom rules apply. The
// .gitignore is read fresh each sync so a change made between syncs is
// picked up without a restart — and it is only ever read: Textus keeps
// dot-named files closed to plugins, so nothing here writes it.
function effectiveRulesNow(config, gitignoreText) {
  const fromFile = config.gitignore ? parseRules(gitignoreText) : [];
  return fromFile.concat(parseRules(config.customRules || ""));
}

async function effectiveRules(config, root) {
  return effectiveRulesNow(config, config.gitignore ? await readGitignore(root) : "");
}

// The byte ceiling for a single file: when the size toggle is on the
// setting wins (clamped to the hard blob limit); when it is off only the
// hard limit applies, so a user who knows GitHub's 100 MB line can push
// up to it.
function maxFileBytes(config) {
  return config.maxSizeEnabled ? Math.min(MAX_BLOB, config.maxFileSize) : MAX_BLOB;
}

// A rule that matched a folder excludes everything under it, as in git:
// "build/" has to exclude build/app.js without naming it.
function isExcluded(rel, isDir, rules) {
  const parts = rel.split("/");
  const parents = parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join("/"));
  let excluded = false;
  for (const rule of rules) {
    const hit = (!rule.dirOnly || isDir) && rule.regex.test(rel) ? true : parents.some((parent) => rule.regex.test(parent));
    if (hit) excluded = !rule.negate;
  }
  return excluded;
}

// --- GitHub --------------------------------------------------------------
//
// Only the Git Database endpoints, plus two account calls to pick a
// repository: the file endpoints cost one request per file, and a first sync
// of a few hundred files would use up the hour's budget.

class ApiError extends Error {
  constructor(status, kind, message) {
    super(message);
    this.status = status;
    this.kind = kind;
  }
}

function apiKind(status, body) {
  const message = String((body && body.message) || "");
  if (status === 401) return "auth";
  if (status === 403 && /rate limit/i.test(message)) return "rateLimit";
  // GitHub writes "Not Found"; a case-sensitive test would call a missing
  // repository an auth failure and send the user token-hunting.
  if (status === 403 || status === 404) return /not found/i.test(message) ? "notFound" : "auth";
  if (status === 409) return "conflict";
  if (status === 422) return "nonFastForward";
  if (status >= 500) return "server";
  return "error";
}

function parseJson(text) {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

// A response header by name, whatever its case: net.fetch hands the headers
// over as a plain record (`Record<string, string>`), not the browser's
// Headers object, so there is no `.get()`.
function header(response, name) {
  const wanted = name.toLowerCase();
  for (const key of Object.keys(response.headers || {})) {
    if (key.toLowerCase() === wanted) return response.headers[key];
  }
  return null;
}

class GitHub {
  constructor(token, config) {
    this.token = token;
    this.config = config;
    this.quota = null;
  }

  get repoPath() {
    return "/repos/" + encodeURIComponent(this.config.owner) + "/" + encodeURIComponent(this.config.repo);
  }

  headers(extra) {
    return {
      Authorization: "Bearer " + this.token,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": PLUGIN_ID + "/" + VERSION,
      ...extra,
    };
  }

  // One HTTPS round trip, with a ceiling on how long it may take: a
  // request that never answers would leave the sync busy forever, and
  // every later tap on "sync" would be swallowed without a word.
  async send(url, init) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("timeout")), REQUEST_TIMEOUT_MS);
    const outer = init.signal;
    const relay = () => controller.abort(outer.reason);
    if (outer) {
      if (outer.aborted) controller.abort(outer.reason);
      else outer.addEventListener("abort", relay, { once: true });
    }
    try {
      return await textus.net.fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
      if (outer) outer.removeEventListener("abort", relay);
    }
  }

  note(response) {
    // GitHub reports the hour's budget on every answer; showing it saves
    // the user from wondering why a sync suddenly says "rate limit".
    const left = header(response, "x-ratelimit-remaining");
    const reset = header(response, "x-ratelimit-reset");
    if (left !== null) this.quota = { left: Number(left), reset: reset === null ? null : Number(reset) * 1000 };
  }

  async request(method, path, body, signal, left = 2) {
    const response = await this.send(
      API + path,
      {
        method,
        headers: this.headers(body ? { "Content-Type": "application/json" } : {}),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      },
    );
    this.note(response);
    const text = await response.text();
    if (response.ok) return parseJson(text);
    const data = parseJson(text);
    const kind = apiKind(response.status, data);
    const wait = Number(header(response, "retry-after"));
    // A server hiccup or GitHub's secondary limit is worth waiting out once;
    // a used-up hourly budget is not.
    if (left > 0 && (kind === "server" || response.status === 429 || (response.status === 403 && wait > 0))) {
      await new Promise((resolve) => setTimeout(resolve, wait > 0 ? wait * 1000 : 2000));
      return this.request(method, path, body, signal, left - 1);
    }
    throw new ApiError(response.status, kind, (data && data.message) || response.status + " " + method + " " + path);
  }

  whoAmI() {
    return this.request("GET", "/user");
  }

  listRepos() {
    return this.request("GET", "/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member");
  }

  createRepo(name, isPrivate) {
    return this.request("POST", "/user/repos", { name, private: isPrivate, auto_init: false });
  }

  async branchHead(branch, signal) {
    const response = await this.send(API + this.repoPath + "/branches/" + encodeURIComponent(branch), {
      headers: this.headers(),
      signal,
    });
    this.note(response);
    if (response.status === 404) return null;
    const text = await response.text();
    if (!response.ok) {
      const data = parseJson(text);
      throw new ApiError(response.status, apiKind(response.status, data), text);
    }
    const data = parseJson(text);
    return { commit: data.commit.sha, tree: data.commit.commit.tree.sha };
  }

  async treeBlobs(tree, signal) {
    const data = await this.request("GET", this.repoPath + "/git/trees/" + tree + "?recursive=1", undefined, signal);
    if (data.truncated) {
      // GitHub truncates above ~100k entries; syncing half of a folder
      // silently would be worse than refusing.
      throw new ApiError(0, "truncated", "tree truncated");
    }
    const blobs = new Map();
    for (const entry of data.tree || []) {
      if (entry.type === "blob") blobs.set(entry.path, { sha: entry.sha, size: entry.size || 0 });
    }
    return blobs;
  }

  async getBlob(sha, signal) {
    const data = await this.request("GET", this.repoPath + "/git/blobs/" + sha, undefined, signal);
    return base64ToBytes(data.content);
  }

  async createBlob(bytes, signal) {
    const data = await this.request(
      "POST",
      this.repoPath + "/git/blobs",
      { content: bytesToBase64(bytes), encoding: "base64" },
      signal,
    );
    return data.sha;
  }

  // entries: [{path, sha}] where sha === null deletes the path.
  async commit(message, entries, head, signal) {
    const tree = await this.request(
      "POST",
      this.repoPath + "/git/trees",
      {
        base_tree: head ? head.tree : undefined,
        tree: entries.map((entry) => ({ path: entry.path, mode: "100644", type: "blob", sha: entry.sha })),
      },
      signal,
    );
    const commit = await this.request(
      "POST",
      this.repoPath + "/git/commits",
      { message, tree: tree.sha, parents: head ? [head.commit] : [] },
      signal,
    );
    const ref = { ref: "refs/heads/" + this.config.branch, sha: commit.sha };
    if (head) await this.request("PATCH", this.repoPath + "/git/refs/heads/" + encodeURIComponent(this.config.branch), { sha: commit.sha, force: false }, signal);
    else await this.request("POST", this.repoPath + "/git/refs", ref, signal);
    return commit.sha;
  }
}

// --- the folder ----------------------------------------------------------
//
// The planner needs one thing per path: a hash. Local hashes are cached
// against size and modification time, so a folder of a few thousand files
// re-hashes only what changed since the last sync.

// scanLocal walks the folder and returns one hash per file. Textus never
// lists a dot-directory's contents to a plugin, so .obsidian/ (and every
// other dot-directory) simply is not there to scan.
async function scanLocal(root, rules, maxBytes, signal, cache) {
  const files = new Map();
  const tooLarge = [];
  const excludedPaths = [];
  let excluded = 0;
  const skip = (rel) => {
    excluded += 1;
    if (excludedPaths.length < 200) excludedPaths.push(rel);
  };

  const walk = async (dir) => {
    if (signal.aborted) throw new ApiError(0, "cancelled", "aborted");
    for (const entry of await textus.files.list(dir)) {
      const rel = entry.rel;
      if (hardExcluded(rel)) continue;
      if (entry.isDir) {
        if (isExcluded(rel, true, rules)) {
          skip(rel);
          continue;
        }
        await walk(entry.path);
        continue;
      }
      if (isExcluded(rel, false, rules)) {
        skip(rel);
        continue;
      }
      if (entry.size > maxBytes) {
        tooLarge.push({ rel, size: entry.size });
        continue;
      }
      const known = cache ? cache[rel] : null;
      const usable = known && entry.modifiedMs !== null && known.size === entry.size && known.at === entry.modifiedMs;
      if (usable) {
        files.set(rel, { sha: known.sha, size: entry.size });
        continue;
      }
      const sha = await blobSha(await textus.files.read(entry.path));
      files.set(rel, { sha, size: entry.size });
      if (cache && entry.modifiedMs !== null) cache[rel] = { sha, size: entry.size, at: entry.modifiedMs };
    }
  };

  await walk(root);
  return { files, tooLarge, excluded, excludedPaths };
}

// --- the plan ------------------------------------------------------------
//
// A pure function of (local, remote, base): no I/O, no state. Every case in
// the table in README.md can be read off here and tested without a network.
// An entry names a local and a remote path separately, because the copy kept
// of a discarded version goes to .trash under another name.

// A version that a sync throws away is never lost: it is copied into the
// folder's own .trash, the way the app and every other editor on this machine
// does it. One folder per sync, the original path inside it, so putting a file
// back is a drag from .trash/<when>/ to the top of the folder.
function trashStamp(now) {
  return new Date(now).toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
}

function trashPath(rel, now) {
  return TRASH_DIR + trashStamp(now) + "/" + rel;
}

// A trash copy's path is .trash/YYYYMMDD-HHMMSS/<original path>; the stamp
// is what its age and its grouping are read from.
function parseTrashStamp(path) {
  const match = /^\.trash\/(\d{8})-(\d{6})\/(.+)$/.exec(path);
  if (!match) return null;
  const [, day, time, original] = match;
  const at = new Date(
    Number(day.slice(0, 4)),
    Number(day.slice(4, 6)) - 1,
    Number(day.slice(6, 8)),
    Number(time.slice(0, 2)),
    Number(time.slice(2, 4)),
    Number(time.slice(4, 6)),
  ).getTime();
  return Number.isFinite(at) ? { at, original } : null;
}

// Which trash copies to drop: for each discarded file keep one an hour
// through the first day, then one a day, at most 200, and nothing older
// than keepDays (0 keeps everything forever). The newest of a bucket is
// the one kept; the rest of the bucket goes first.
function planTrashCleanup(paths, keepDays, now) {
  const HOUR = 3600000;
  const DAY = 86400000;
  const cutoff = keepDays > 0 ? now - keepDays * DAY : null;
  const byFile = new Map();
  for (const path of paths) {
    const parsed = parseTrashStamp(path);
    if (!parsed) continue;
    if (!byFile.has(parsed.original)) byFile.set(parsed.original, []);
    byFile.get(parsed.original).push({ path, at: parsed.at });
  }
  const drop = [];
  for (const copies of byFile.values()) {
    copies.sort((a, b) => b.at - a.at);
    let lastHour = null;
    let lastDay = null;
    let kept = 0;
    for (const copy of copies) {
      if (cutoff !== null && copy.at < cutoff) {
        drop.push(copy.path);
        continue;
      }
      const hour = Math.floor(copy.at / HOUR);
      const day = Math.floor(copy.at / DAY);
      // Inside the first day an hour is a bucket; after it, a day is.
      const firstDay = copy.at >= now - DAY;
      if (kept >= 200 || (firstDay ? hour === lastHour : day === lastDay)) {
        drop.push(copy.path);
        continue;
      }
      if (firstDay) lastHour = hour;
      else lastDay = day;
      kept += 1;
    }
  }
  return drop.sort();
}

// Deletions that have not reached GitHub yet, carried between syncs: a
// file that is in the base and gone from the folder, or one marked before,
// stays marked until the repository no longer has it. That mark is what
// keeps "deleted here" alive when the base is rebuilt, or a commit fails
// halfway. Returns the marks for this sync and a base with the marked
// paths filled in from the remote, so the planner reads them as deletions.
function carryDeletions(baseFiles, pending, local, remote, now) {
  const next = { ...pending };
  for (const rel of Object.keys(next)) {
    // Back in the folder: the deletion is off. Gone from the remote too:
    // done, nothing left to delete.
    if (local.has(rel) || !remote.has(rel)) delete next[rel];
  }
  for (const rel of Object.keys(baseFiles)) {
    if (!local.has(rel) && remote.has(rel) && !(rel in next)) next[rel] = now;
  }
  const base = { ...baseFiles };
  for (const rel of Object.keys(next)) {
    if (!(rel in base) && remote.has(rel)) base[rel] = remote.get(rel).sha;
  }
  return { base, pending: next };
}

function plan(input) {
  const { local, remote, base, first, mode, onRemoteDelete, now } = input;
  const result = {
    pulls: [], // {remote, local, sha}
    pushes: [], // {local, remote} - local === null deletes the remote path
    localDeletes: [], // {local}
    conflicts: [], // {path, kind, remoteSha}
    // Paths both sides already hold with the same hash: the base must
    // record them, or a later sync reads them as new on the remote side and
    // downloads what the person deleted here.
    agreed: [], // {path, sha}
    trash: [], // {path, sha} - the GitHub copy of a version this sync discards
    trashLocal: [], // {from, to} - the local copy of a version this sync discards
    dropBase: [],
    unchanged: 0,
  };
  const at = now || Date.now();
  const push = (rel) => result.pushes.push({ local: rel, remote: rel });
  const pull = (rel) => result.pulls.push({ remote: rel, local: rel, sha: remote.get(rel).sha });
  const conflict = (rel, kind) => result.conflicts.push({ path: rel, kind, remoteSha: remote.has(rel) ? remote.get(rel).sha : null });
  // The GitHub copy of rel goes to the repository's own .trash in the same
  // commit: the blob is already there, so keeping it costs a tree entry.
  const keepRemote = (rel) => result.trash.push({ path: trashPath(rel, at), sha: remote.get(rel).sha });
  // This machine's copy is read and written into .trash before the sync
  // replaces or removes it.
  const keepLocal = (rel) => result.trashLocal.push({ from: rel, to: trashPath(rel, at) });

  for (const rel of [...new Set([...local.keys(), ...remote.keys(), ...Object.keys(base)])].sort()) {
    const mine = local.get(rel);
    const theirs = remote.get(rel);
    const agreed = base[rel];

    if (first) {
      // First connection: the mode decides for a path both sides have.
      if (mine && theirs) {
        if (mine.sha === theirs.sha) {
          result.unchanged += 1;
          result.agreed.push({ path: rel, sha: mine.sha });
        }
        else if (mode === "push") {
          keepRemote(rel);
          push(rel);
        } else if (mode === "pull") {
          keepLocal(rel);
          pull(rel);
        } else conflict(rel, "bothAdded");
      } else if (mine) {
        if (mode === "pull") {
          keepLocal(rel);
          result.localDeletes.push({ local: rel });
        } else push(rel);
      } else if (mode === "push") {
        keepRemote(rel);
        result.pushes.push({ local: null, remote: rel });
      } else {
        pull(rel);
      }
      continue;
    }

    if (mine && theirs) {
      if (mine.sha === theirs.sha) {
        result.unchanged += 1;
        result.agreed.push({ path: rel, sha: mine.sha });
        continue;
      }
      const localChanged = mine.sha !== agreed;
      const remoteChanged = theirs.sha !== agreed;
      if (!agreed || (localChanged && remoteChanged)) conflict(rel, agreed ? "bothChanged" : "bothAdded");
      else if (localChanged) push(rel);
      else if (remoteChanged) pull(rel);
      continue;
    }

    if (mine) {
      if (!agreed) {
        push(rel); // never synced; GitHub simply lacks it
      } else if (mine.sha === agreed) {
        // Deleted on GitHub, untouched here: put it back, unless the user
        // asked for the deletion to win.
        if (onRemoteDelete === "delete") {
          keepLocal(rel);
          result.localDeletes.push({ local: rel });
        } else push(rel);
      } else {
        conflict(rel, "changedHereDeletedThere");
      }
      continue;
    }

    if (theirs) {
      if (!agreed) {
        pull(rel); // never synced; missing here
      } else if (theirs.sha === agreed) {
        // Deleted here, untouched there: the copy kept is the one GitHub had.
        keepRemote(rel);
        result.pushes.push({ local: null, remote: rel });
      } else {
        conflict(rel, "deletedHereChangedThere");
      }
      continue;
    }

    result.dropBase.push(rel);
  }

  return result;
}

// Settle every conflict without asking, by the policy in the settings.
// Whichever version loses is copied to .trash - the GitHub one into the
// repository's .trash, this machine's into the folder's - so neither side
// loses a byte. When only one side still has the file there is nothing to
// keep twice, and the surviving side wins.
function applyPolicy(result, policy, now) {
  const at = now || Date.now();
  for (const conflict of result.conflicts) {
    const rel = conflict.path;
    const keepRemote = () => {
      if (conflict.remoteSha) result.trash.push({ path: trashPath(rel, at), sha: conflict.remoteSha });
    };
    if (policy === "local" || conflict.kind === "changedHereDeletedThere") {
      keepRemote();
      result.pushes.push({ local: conflict.kind === "deletedHereChangedThere" ? null : rel, remote: rel });
    } else if (policy === "remote") {
      if (conflict.kind === "deletedHereChangedThere") {
        // Nothing here to keep: the GitHub version simply comes back.
        result.pulls.push({ remote: rel, local: rel, sha: conflict.remoteSha });
      } else {
        result.trashLocal.push({ from: rel, to: trashPath(rel, at) });
        if (conflict.kind === "changedHereDeletedThere") result.localDeletes.push({ local: rel });
        else result.pulls.push({ remote: rel, local: rel, sha: conflict.remoteSha });
      }
    } else if (conflict.remoteSha) {
      // "both": the GitHub version loses the path, so it keeps in the
      // repository's own .trash — the blob is already there, one tree entry,
      // no download — and this machine's version keeps the path. For
      // deletedHereChangedThere the deletion still reaches GitHub.
      result.trash.push({ path: trashPath(rel, at), sha: conflict.remoteSha });
      result.pushes.push({ local: conflict.kind === "deletedHereChangedThere" ? null : rel, remote: rel });
    } else {
      // GitHub deleted the file and this machine changed it: nothing is left
      // on the remote side to keep, so the changed file wins and goes back up.
      result.pushes.push({ local: rel, remote: rel });
    }
    result.dropBase.push(rel);
  }
  result.conflicts = [];
  return result;
}

// --- the plugin ----------------------------------------------------------

function formatError(error, t) {
  if (error instanceof ApiError) return t("error." + error.kind);
  const message = String((error && error.message) || error);
  if (/timeout/i.test(message)) return t("error.timeout");
  if (/abort/i.test(message)) return t("error.cancelled");
  return t("error.network");
}

class GitHubSync {
  constructor(ctx) {
    this.ctx = ctx;
    this.t = (key, ...args) => textus.l10n.t(key, ...args);
    // The sidebar tab and the plugin's page in Settings are two webviews of
    // the same document, so state arrives at both of them.
    this.webviews = new Set();
    this.busy = false;
    this.abort = null;
    this.timer = null;
    this.settle = null;
    this.config = { ...DEFAULTS };
    this.base = { commit: null, files: {} };
    // Local deletions not yet carried out on GitHub, by path and the time
    // they were first seen gone: the mark that makes "deleted here" survive.
    this.pendingDeletions = {};
    this.cache = {};
    this.status = null;
    this.state = {
      configured: false,
      connected: false,
      // Whether a token is stored: the panel only asks for the repository
      // list once there is one — asking before would only raise an error.
      hasToken: false,
      // Deletions seen here and not yet carried out on GitHub.
      pendingDeletions: 0,
      busy: false,
      error: null,
      message: null,
      last: null,
      ahead: 0,
      behind: 0,
      conflicts: [],
      tooLarge: [],
      excluded: 0,
      firstChoice: null,
      progress: null,
      login: null,
      quota: null,
    };
  }

  // --- lifecycle ---------------------------------------------------------

  activate() {
    const ctx = this.ctx;
    ctx.subscriptions.push(
      textus.commands.register(PLUGIN_ID + ".open", () => textus.layout.showSidebarTab(VIEW_ID)),
      textus.commands.register(PLUGIN_ID + ".sync", () => this.run(DEFAULTS.mode)),
      textus.commands.register(PLUGIN_ID + ".push", () => this.run("push")),
      textus.commands.register(PLUGIN_ID + ".pull", () => this.run("pull")),
      textus.views.registerWebview(VIEW_ID, { resolve: (webview) => this.resolve(webview, "sidebar") }),
      // The token, the repository and every strategy live on the plugin's
      // own page in Settings: a tab, not the sidebar, so they can be found
      // and changed before the first sync (and without a sync).
      textus.views.registerSettingsPage({ resolve: (webview) => this.resolve(webview, "settings") }),
      textus.files.onDidSave(() => this.saved()),
      textus.files.onDidChangeRoot(() => this.refresh()),
    );
    this.status = textus.ui.statusItem(STATUS_ID, {
      text: this.t("status.text"),
      tooltip: this.t("status.tooltip"),
      command: PLUGIN_ID + ".open",
    });
    this.restore().then(() => {
      this.restartTimer();
      this.refresh();
    });
  }

  async restore() {
    const saved = await this.ctx.storage.project.get("config");
    if (saved) {
      this.config = { ...DEFAULTS, ...saved };
      // 0.3 stored the rule list under "rules"; 0.3.1 renamed it "exclude";
      // 0.4 keeps the rules in the folder's .gitignore instead and mirrors
      // them in "customRules". An upgrade carries the user's list over so
      // the next save writes it into the .gitignore's managed block.
      if (saved.rules !== undefined && saved.customRules === undefined) {
        this.config.customRules = saved.rules;
      } else if (saved.exclude !== undefined && saved.customRules === undefined) {
        this.config.customRules = saved.exclude;
      }
      delete this.config.rules;
      delete this.config.exclude;
      // The trash belongs in the list from the start, so an older install
      // that had no rules at all gets it too.
      this.config.customRules = withTrashRule(this.config.customRules);
    }
    const base = await this.ctx.storage.project.get("base");
    if (base) this.base = { commit: base.commit || null, files: base.files || {} };
    const cache = await this.ctx.storage.project.get("cache");
    if (cache) this.cache = cache;
    const pending = await this.ctx.storage.project.get("pending");
    if (pending && pending.deletions) this.pendingDeletions = pending.deletions;
    this.state.configured = Boolean(this.config.owner && this.config.repo);
    this.state.last = this.config.last || null;
    // Remembered so the Settings page can name the account without asking
    // GitHub again; the token itself stays in the secrets store.
    this.state.login = this.config.login || null;
    this.state.hasToken = Boolean(await this.ctx.secrets.get("token"));
  }

  async persistPending() {
    await this.ctx.storage.project.set("pending", { deletions: this.pendingDeletions });
    this.state.pendingDeletions = Object.keys(this.pendingDeletions).length;
  }

  async persist() {
    await this.ctx.storage.project.set("config", { ...this.config, last: this.state.last });
  }

  resolve(webview, place) {
    const where = place || "sidebar";
    this.webviews.add(webview);
    this.ctx.plugin.readText("panel.html").then((html) => {
      // One document, two pages: panel.js reads `data-place` and renders the
      // sidebar or the Settings form. cloud-sync does the same.
      webview.html = where === "settings" ? html.replace("<body>", '<body data-place="settings">') : html;
    });
    webview.onDidReceiveMessage((message) => this.receive(message));
    webview.onDidDispose(() => this.webviews.delete(webview));
    this.broadcast();
    // Opening the Settings page is not a reason to sync; opening the sidebar
    // is (when the setting says so).
    if (where !== "settings" && this.state.configured && this.config.syncOnOpen) this.run(this.config.mode);
  }

  post(message) {
    for (const webview of this.webviews) {
      // A page can be gone by the time a long sync posts its last message.
      try {
        webview.postMessage(message);
      } catch {
        this.webviews.delete(webview);
      }
    }
  }

  broadcast() {
    this.post({
      type: "state",
      state: {
        ...this.state,
        version: VERSION,
        config: this.config,
        base: { files: Object.keys(this.base.files).length, commit: this.base.commit },
      },
    });
    this.showStatus();
  }

  showStatus() {
    if (!this.status) return;
    if (this.state.busy) this.status.text = this.t("status.syncing");
    else if (this.state.error) this.status.text = this.t("status.error");
    else if (this.state.conflicts.length) this.status.text = this.t("status.conflict", this.state.conflicts.length);
    else if (this.state.ahead || this.state.behind) this.status.text = this.t("status.pending", this.state.ahead, this.state.behind);
    else this.status.text = this.t("status.text");
    this.status.tooltip = this.state.last
      ? this.t("status.last", new Date(this.state.last.at).toLocaleString())
      : this.t("status.never");
  }

  // --- panel messages ----------------------------------------------------

  async receive(message) {
    try {
      await this.handle(message);
    } catch (error) {
      this.failed(error);
    }
  }

  async handle(message) {
    switch (message.type) {
      case "ready":
        this.broadcast();
        return;
      case "openSettings":
        // Textus 1.3.13+: the plugin's own page in Settings, where the
        // form below lives. The sidebar is only a status panel.
        await textus.layout.openSettings();
        return;
      case "openTab":
        await textus.layout.showSidebarTab(VIEW_ID);
        return;
      case "connect":
        await this.connect(String(message.token || "").trim(), String(message.username || "").trim());
        return;
      case "repos": {
        // A token from an older version carried no login with it; ask
        // GitHub whose it is, once, so the page can name the account.
        if (!this.state.login) {
          const api = await this.client();
          const user = await api.whoAmI();
          this.state.login = user.login;
          this.config.login = user.login;
          await this.persist();
          this.post({ type: "connected", login: user.login });
        }
        this.post({ type: "repos", repos: await this.listRepos() });
        return;
      }
      case "createRepo": {
        const api = await this.client();
        const created = await api.createRepo(String(message.name || "").trim(), Boolean(message.private));
        this.post({ type: "created", fullName: created.full_name });
        return;
      }
      case "setup":
        this.config.owner = String(message.owner || "").trim();
        this.config.repo = String(message.repo || "").trim();
        this.config.branch = String(message.branch || "main").trim() || "main";
        this.state.configured = true;
        await this.persist();
        this.broadcast();
        await this.firstConnection();
        return;
      case "first":
        await this.run(message.choice === "push" ? "push" : "pull");
        return;
      case "sync":
        await this.run(message.mode || this.config.mode);
        return;
      case "resolve": {
        const conflict = this.findConflict(message.path);
        if (conflict) await this.resolveConflict(conflict, message.choice);
        return;
      }
      case "settings":
        this.config = {
          ...this.config,
          autoPush: Boolean(message.autoPush),
          autoPull: Boolean(message.autoPull),
          pullMinutes: Math.max(1, Number(message.pullMinutes) || 5),
          settleSeconds: Math.max(1, Number(message.settleSeconds) || 5),
          syncOnOpen: Boolean(message.syncOnOpen),
          mode: ["merge", "push", "pull"].includes(message.mode) ? message.mode : "merge",
          onRemoteDelete: message.onRemoteDelete === "delete" ? "delete" : "restore",
          conflictPolicy: ["ask", "local", "remote", "both"].includes(message.conflictPolicy) ? message.conflictPolicy : "ask",
          maxFileSize: Math.min(MAX_BLOB, Math.round((Number(message.maxFileSizeMb) || 32) * 1024 * 1024)),
          maxSizeEnabled: message.maxSizeEnabled !== false,
          // The custom rules are saved into the folder's .gitignore (the
          // managed block); the saved copy here mirrors them for the form.
          customRules: withTrashRule(message.customRules),
          gitignore: message.gitignore !== false,
          commitMessage: String(message.commitMessage || "").trim(),
          showLastFiles: message.showLastFiles === true,
          keepDays: Math.min(3650, Math.max(0, Math.round(Number(message.keepDays) || 0))),
        };
        delete this.config.rules;
        delete this.config.exclude;
        await this.persist();
        this.restartTimer();
        await this.refresh();
        return;
      case "disconnect":
        this.config.owner = "";
        this.config.repo = "";
        this.base = { commit: null, files: {} };
        this.cache = {};
        this.state.configured = false;
        this.state.conflicts = [];
        this.state.ahead = 0;
        this.state.behind = 0;
        await this.ctx.storage.project.delete("base");
        await this.ctx.storage.project.delete("cache");
        await this.persist();
        this.broadcast();
        return;
      default:
        return;
    }
  }

  findConflict(path) {
    return this.state.conflicts.find((item) => item.path === path) || null;
  }

  // --- credentials and repository ---------------------------------------

  async client() {
    const token = await this.ctx.secrets.get("token");
    if (!token) throw new ApiError(401, "auth", "no token");
    return new GitHub(token, this.config);
  }

  async connect(token, username) {
    if (!token) throw new ApiError(401, "auth", "no token");
    // Step 1's name is a prefill, not an authority: whoAmI below decides
    // whose account the token really is, and the panel is told.
    this.config.username = username;
    await this.ctx.secrets.set("token", token);
    this.state.hasToken = true;
    const api = await this.client();
    const user = await api.whoAmI();
    this.state.connected = true;
    this.state.login = user.login;
    this.config.login = user.login;
    await this.persist();
    this.post({ type: "connected", login: user.login });
    // A token that may push but not list (an unusual but legal
    // fine-grained permission set) still connects: the owner and the name
    // can be typed by hand, so a listing failure is logged, not fatal.
    let repos = [];
    try {
      repos = await this.listRepos();
    } catch (error) {
      this.ctx.log.warn("GitHub Sync: could not list repositories: " + String(error && error.message));
    }
    this.post({ type: "repos", repos });
    if (this.state.configured) await this.firstConnection();
    else this.broadcast();
  }

  async listRepos() {
    const api = await this.client();
    const repos = await api.listRepos();
    // By name, whatever order GitHub answered in: a list people scan.
    return (repos || [])
      .map((repo) => ({ fullName: repo.full_name, private: repo.private }))
      .sort((a, b) => a.fullName.localeCompare(b.fullName, undefined, { sensitivity: "base" }));
  }

  async firstConnection() {
    const api = await this.client();
    const head = await api.branchHead(this.config.branch);
    const remote = head ? await api.treeBlobs(head.tree) : new Map();
    const root = await textus.files.root();
    const rules = await effectiveRules(this.config, root);
    // Count the remote the way a sync sees it: the trash, .git, .textus and
    // whatever the rules exclude never travel, so they are not files —
    // counting them made a repository look three times bigger than it is.
    for (const rel of [...remote.keys()]) {
      if (hardExcluded(rel) || isExcluded(rel, false, rules) || rel.startsWith(".obsidian/"))
        remote.delete(rel);
    }
    const { files } = await scanLocal(root, rules, maxFileBytes(this.config), new AbortController().signal, null);
    const shared = [...files.keys()].filter((rel) => remote.has(rel));
    const differs = shared.filter((rel) => remote.get(rel).sha !== files.get(rel).sha);
    if (Object.keys(this.base.files).length === 0 && (differs.length > 0 || (shared.length > 0 && files.size !== remote.size))) {
      // Both sides hold files the plugin has never reconciled: asking costs
      // one question, guessing wrongly costs the user's work. The question is
      // asked in the sidebar, so it is opened when the repository was just
      // bound from the Settings page.
      await textus.layout.showSidebarTab(VIEW_ID);
      // Kept in the state, not posted: the sidebar it just opened has not
      // loaded its page yet and would miss a message.
      this.state.firstChoice = { local: files.size, remote: remote.size, shared: shared.length, differs: differs.length };
      this.broadcast();
      return;
    }
    await this.run(this.config.mode);
  }

  // --- the sync ----------------------------------------------------------

  async run(mode) {
    if (this.busy) return;
    if (!this.state.configured) {
      this.state.error = this.t("error.notConfigured");
      this.broadcast();
      return;
    }
    this.busy = true;
    this.abort = new AbortController();
    this.state = { ...this.state, busy: true, error: null, message: null, progress: null, firstChoice: null };
    this.broadcast();
    try {
      await this.sync(mode || this.config.mode);
    } catch (error) {
      this.failed(error);
    } finally {
      this.busy = false;
      this.abort = null;
      this.state.busy = false;
      this.state.progress = null;
      this.broadcast();
      await this.ctx.storage.project.set("cache", this.cache);
    }
  }

  progress(stage, done, total) {
    this.state.progress = { stage, done, total };
    this.post({ type: "progress", progress: this.state.progress });
  }

  async sync(mode) {
    const signal = this.abort.signal;
    const api = await this.client();
    const root = await textus.files.root();
    if (!root) throw new ApiError(0, "noFolder", "no folder");
    const rules = await effectiveRules(this.config, root);
    const maxBytes = maxFileBytes(this.config);

    this.progress("read", 0, 1);
    const head = await api.branchHead(this.config.branch, signal);
    const remote = head ? await api.treeBlobs(head.tree, signal) : new Map();
    // The repository's trash is read before the exclusions take it out of
    // the map: what is past its keeping goes in the same commit.
    const trashPrune = planTrashCleanup(
      [...remote.keys()].filter((rel) => rel.startsWith(TRASH_DIR)),
      this.config.keepDays,
      Date.now(),
    );

    // A rule that leaves a path out on this side has to leave it out on the
    // other side too, or one side would delete what the other keeps.
    const remoteTooLarge = [];
    for (const [rel, entry] of [...remote]) {
      if (hardExcluded(rel) || isExcluded(rel, false, rules)) {
        remote.delete(rel);
        continue;
      }
      // .obsidian/ is per-machine state, and Textus keeps dot-directories
      // closed to plugins anyway: never download it, never delete it.
      if (rel.startsWith(".obsidian/")) {
        remote.delete(rel);
        continue;
      }
      if (entry.size > maxBytes) {
        remoteTooLarge.push({ rel, size: entry.size });
        remote.delete(rel);
      }
    }

    const { files: local, tooLarge, excluded, excludedPaths } = await scanLocal(root, rules, maxBytes, signal, this.cache);

    // The deletion marks ride in first: a path marked before but missing
    // from the base still reads as "deleted here".
    const carried = carryDeletions(
      this.base.files,
      this.pendingDeletions,
      local,
      remote,
      Date.now(),
    );
    this.pendingDeletions = carried.pending;
    await this.persistPending();

    let result = plan({
      local,
      remote,
      base: carried.base,
      first: this.base.commit === null,
      mode,
      onRemoteDelete: this.config.onRemoteDelete,
      now: Date.now(),
    });
    if (result.conflicts.length && this.config.conflictPolicy !== "ask") {
      result = applyPolicy(result, this.config.conflictPolicy);
    }
    result.trashPrune = trashPrune;

    const { pulled, pushed } = await this.apply(api, root, local, result, signal);
    // Deletions that just reached GitHub are no longer pending.
    for (const push of result.pushes) {
      if (!push.local && push.remote in this.pendingDeletions) delete this.pendingDeletions[push.remote];
    }
    await this.persistPending();

    this.state.tooLarge = [...tooLarge, ...remoteTooLarge].sort((a, b) => b.size - a.size).slice(0, 50);
    this.state.excluded = excluded;
    this.state.conflicts = result.conflicts.map((conflict) => ({ path: conflict.path, kind: conflict.kind }));
    // What this sync moved, file by file — the panel lists it under the
    // buttons, so "25 pushed" can be read as names. Capped: a first sync of
    // a large folder would otherwise put thousands of paths in the state.
    const cap = (paths) => [...new Set(paths)].sort().slice(0, 200);
    const sent = result.pushes.filter((push) => push.local);
    this.state.last = {
      at: Date.now(),
      pulled,
      pushed,
      conflicts: this.state.conflicts.length,
      skipped: this.state.tooLarge.length,
      files: {
        // New here means the last sync never saw the path; anything else
        // that travels was there and changed.
        uploaded: cap(sent.filter((push) => this.base.files[push.remote] === undefined).map((push) => push.remote)),
        updated: cap(sent.filter((push) => this.base.files[push.remote] !== undefined).map((push) => push.remote)),
        downloaded: cap(result.pulls.filter((pull) => !pull.local.startsWith(TRASH_DIR)).map((pull) => pull.local)),
        deleted: cap(result.pushes.filter((push) => !push.local).map((push) => push.remote)),
        skipped: cap([
          ...excludedPaths,
          ...tooLarge.map((file) => file.rel),
          ...remoteTooLarge.map((file) => file.rel),
        ]),
      },
    };
    this.state.message = this.state.conflicts.length
      ? this.t("sync.conflicts", this.state.conflicts.length)
      : this.t("sync.done", pushed, pulled, this.state.tooLarge.length);
    await this.persist();
    await this.recount();
  }

  // A copy kept in .trash: the folders on the way are made first, because a
  // version saved for safety must not fail the sync it belongs to.
  async keepCopy(root, target, bytes) {
    const path = root + "/" + target;
    const dir = path.slice(0, path.lastIndexOf("/"));
    await textus.files.createFolder(dir).catch(() => {});
    await textus.files.write(path, bytes).catch((error) => {
      this.ctx.log.warn("GitHub Sync: could not keep a copy in .trash: " + error);
    });
  }

  // Downloads first: a pull can replace a file the push would otherwise
  // upload, and deletions go before commits so one commit carries them all.
  async apply(api, root, local, result, signal) {
    const next = {};
    const touched = new Set();
    for (const pull of result.pulls) touched.add(pull.local).add(pull.remote);
    for (const push of result.pushes) if (push.local) touched.add(push.local);
    for (const deletion of result.localDeletes) touched.add(deletion.local);
    for (const drop of result.dropBase) touched.add(drop);
    for (const [rel, sha] of Object.entries(this.base.files)) if (!touched.has(rel)) next[rel] = sha;
    // What both sides already held the same way is part of the base too —
    // without it a first sync left most of the folder out of the record.
    for (const agreed of result.agreed || []) if (!touched.has(agreed.path)) next[agreed.path] = agreed.sha;

    let pulled = 0;
    // Keep what this sync is about to replace or remove, before it touches
    // anything: a copy in .trash is a safety net, so a failure there is
    // logged and does not stop the sync.
    for (const keep of result.trashLocal) {
      const bytes = await textus.files.read(root + "/" + keep.from).catch(() => null);
      if (bytes) await this.keepCopy(root, keep.to, bytes);
    }

    for (const pull of result.pulls) {
      this.progress("download", pulled, result.pulls.length);
      const bytes = await api.getBlob(pull.sha, signal);
      if (pull.local.startsWith(TRASH_DIR)) {
        // A conflict copy lands in .trash, which never syncs: no base entry.
        await this.keepCopy(root, pull.local, bytes);
      } else {
        await textus.files.write(root + "/" + pull.local, bytes);
        next[pull.local] = pull.sha;
      }
      pulled += 1;
    }

    for (const deletion of result.localDeletes) {
      await textus.files.trash(root + "/" + deletion.local).catch(() => {});
      delete next[deletion.local];
    }

    if (result.pushes.length === 0 && !(result.trashPrune || []).length) {
      this.base = { commit: this.base.commit, files: next };
      await this.ctx.storage.project.set("base", this.base);
      return { pulled, pushed: 0 };
    }

    const entries = [];
    const shas = new Map();
    for (const push of result.pushes) {
      this.progress("upload", entries.length, result.pushes.length);
      if (push.local === null) {
        entries.push({ path: push.remote, sha: null });
        continue;
      }
      const bytes = await textus.files.read(root + "/" + push.local);
      const sha = await api.createBlob(bytes, signal);
      entries.push({ path: push.remote, sha });
      shas.set(push.remote, sha);
    }

    // The versions this sync discards on the GitHub side go into the
    // repository's own .trash in the same commit. Their blobs are already in
    // the repository, so each costs one tree entry and no upload.
    for (const keep of result.trash) entries.push({ path: keep.path, sha: keep.sha });
    // Expired trash copies go in this commit too — a tree entry with no
    // sha is a deletion.
    for (const path of result.trashPrune || []) entries.push({ path, sha: null });

    const message = this.config.commitMessage || this.t("commit.default", shas.size);
    let head = await api.branchHead(this.config.branch, signal);
    let commit = null;
    for (let attempt = 0; commit === null; attempt++) {
      try {
        commit = await api.commit(message, entries, head, signal);
      } catch (error) {
        // Someone else pushed meanwhile: rebuild on the new tip, and give up
        // loudly rather than force a ref over their commit.
        if (error instanceof ApiError && error.kind === "nonFastForward" && attempt < PUSH_RETRIES - 1) {
          head = await api.branchHead(this.config.branch, signal);
          continue;
        }
        throw error;
      }
    }

    for (const [path, sha] of shas) next[path] = sha;
    for (const entry of entries) if (entry.sha === null) delete next[entry.path];

    this.base = { commit, files: next };
    await this.ctx.storage.project.set("base", this.base);
    return { pulled, pushed: shas.size };
  }

  // A cheap "how far apart are we" for the status line: hashes only, no file
  // bodies, and never a write.
  async recount() {
    if (this.busy || !this.state.configured) return;
    try {
      const api = await this.client();
      const head = await api.branchHead(this.config.branch);
      const remote = head ? await api.treeBlobs(head.tree) : new Map();
      const root = await textus.files.root();
      if (!root) return;
      const rules = await effectiveRules(this.config, root);
      const { files: local } = await scanLocal(root, rules, maxFileBytes(this.config), new AbortController().signal, this.cache);
      const result = plan({
        local,
        remote,
        base: this.base.files,
        first: this.base.commit === null,
        mode: "merge",
        onRemoteDelete: this.config.onRemoteDelete,
        now: Date.now(),
      });
      this.state.ahead = result.pushes.length;
      this.state.behind = result.pulls.length;
      this.state.quota = api.quota;
      if (!this.state.conflicts.length) {
        this.state.conflicts = result.conflicts.map((conflict) => ({ path: conflict.path, kind: conflict.kind }));
      }
      this.broadcast();
    } catch (error) {
      this.ctx.log.warn("GitHub Sync: status check failed: " + String(error && error.message));
    }
  }

  async refresh() {
    const root = await textus.files.root();
    this.state.configured = Boolean(root) && Boolean(this.config.owner && this.config.repo);
    if (!this.state.configured) {
      this.broadcast();
      return;
    }
    await this.recount();
  }

  async resolveConflict(conflict, choice) {
    const api = await this.client();
    const root = await textus.files.root();
    const head = await api.branchHead(this.config.branch);
    const remote = head ? await api.treeBlobs(head.tree) : new Map();
    const entry = remote.get(conflict.path);
    const at = Date.now();
    const resolved = {
      pulls: [],
      pushes: [],
      localDeletes: [],
      conflicts: [],
      unchanged: 0,
      trash: [], // {path, sha} - the GitHub copy of the version this drops
      trashLocal: [], // {from, to} - this machine's copy of it
      dropBase: [conflict.path],
    };
    // Whichever side loses keeps a copy in its own .trash, as in a sync: the
    // choice decides who wins, never who survives.
    if (choice === "remote") {
      if (entry) {
        resolved.trashLocal.push({ from: conflict.path, to: trashPath(conflict.path, at) });
        resolved.pulls.push({ remote: conflict.path, local: conflict.path, sha: entry.sha });
      } else {
        resolved.localDeletes.push({ local: conflict.path });
      }
    } else if (choice === "both" && entry) {
      // Both stay: the GitHub version loses the path and keeps in the
      // repository's own .trash (its blob is already there — one tree entry,
      // no download), while this machine's version keeps the path. A file
      // this machine no longer has simply keeps on GitHub as a trash copy,
      // and the deletion of the path itself still reaches the branch.
      resolved.trash.push({ path: trashPath(conflict.path, at), sha: entry.sha });
      const bytes = await textus.files.read(root + "/" + conflict.path).catch(() => null);
      if (bytes) resolved.pushes.push({ local: conflict.path, remote: conflict.path });
      else resolved.pushes.push({ local: null, remote: conflict.path });
    } else if (entry) {
      resolved.trash.push({ path: trashPath(conflict.path, at), sha: entry.sha });
      resolved.pushes.push({ local: conflict.path, remote: conflict.path });
    } else {
      resolved.pushes.push({ local: null, remote: conflict.path });
    }
    const rules = await effectiveRules(this.config, root);
    const { files: local } = await scanLocal(root, rules, maxFileBytes(this.config), new AbortController().signal, this.cache);
    await this.apply(api, root, local, resolved, new AbortController().signal);
    this.state.conflicts = this.state.conflicts.filter((item) => item.path !== conflict.path);
    this.broadcast();
    await this.recount();
  }

  failed(error) {
    this.ctx.log.error("GitHub Sync: " + String((error && error.stack) || error));
    this.state.error = formatError(error, this.t);
    this.state.message = this.state.error;
    if (error instanceof ApiError && error.kind === "rateLimit") this.state.quota = { left: 0, reset: null };
    this.broadcast();
  }

  // --- background work ---------------------------------------------------

  saved() {
    if (!this.config.autoPush || !this.state.configured) return;
    if (this.settle) clearTimeout(this.settle);
    this.settle = setTimeout(() => {
      this.settle = null;
      this.run("push");
    }, Math.max(1, this.config.settleSeconds) * 1000);
  }

  restartTimer() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (!this.config.autoPull || !this.state.configured) return;
    this.timer = setInterval(() => {
      // A pull while this side has its own changes would either overwrite
      // them or manufacture conflicts nobody asked for; the merge is the
      // user's next sync.
      if (this.state.ahead === 0 && this.state.conflicts.length === 0) this.run("pull");
    }, Math.max(1, this.config.pullMinutes) * 60 * 1000);
  }
}

exports.activate = (ctx) => {
  const plugin = new GitHubSync(ctx);
  plugin.activate();
  return plugin;
};

// Node can load this file, which is how the table in README.md is tested.
// Textus gives the plugin a CommonJS module too, and calls
// `module.exports.activate`; assigning a fresh object here would leave it
// with nothing to call, so the extra names go on the object already there.
if (typeof module !== "undefined" && module.exports) {
  module.exports.plan = plan;
  module.exports.applyPolicy = applyPolicy;
  module.exports.parseRules = parseRules;
  module.exports.isExcluded = isExcluded;
  module.exports.hardExcluded = hardExcluded;
  module.exports.trashPath = trashPath;
  module.exports.blobSha = blobSha;
  module.exports.withTrashRule = withTrashRule;
  module.exports.DEFAULT_CUSTOM_RULES = DEFAULT_CUSTOM_RULES;
  module.exports.effectiveRulesNow = effectiveRulesNow;
  module.exports.parseTrashStamp = parseTrashStamp;
  module.exports.planTrashCleanup = planTrashCleanup;
  module.exports.carryDeletions = carryDeletions;
}