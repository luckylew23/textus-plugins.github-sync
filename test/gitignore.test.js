// The rules the settings page writes, and how they meet the folder's
// .gitignore. Textus keeps dot-named files closed to plugins, so the rules
// are kept in the plugin's own config (which travels with the project) and
// the .gitignore is only ever read. Run: node --test
const test = require("node:test");
const assert = require("node:assert/strict");

const { withTrashRule, DEFAULT_CUSTOM_RULES, effectiveRulesNow, isExcluded } = require("../host.js");

// The trash is the plugin's own folder — the copies of the versions a sync
// discards — and it is in the list from the first sync, before the user has
// written a single rule.
test("the trash rule is in the default list", () => {
  assert.equal(DEFAULT_CUSTOM_RULES, ".trash/\n");
});

test("the trash rule stays whatever the user writes", () => {
  assert.equal(withTrashRule(""), ".trash/\n");
  assert.equal(withTrashRule("node_modules/\n*.log"), ".trash/\nnode_modules/\n*.log\n");
  // Already there — not added twice, and a bare .trash counts.
  assert.equal(withTrashRule(".trash/\nnode_modules/"), ".trash/\nnode_modules/\n");
  assert.equal(withTrashRule(".trash"), ".trash\n");
});

const excluded = (path, rules) => isExcluded(path, false, rules);

test("with the .gitignore switch on, both lists apply", () => {
  const rules = effectiveRulesNow(
    { gitignore: true, customRules: withTrashRule("*.log") },
    "node_modules/\n",
  );
  assert.equal(excluded("node_modules/pkg/index.js", rules), true);
  assert.equal(excluded("notes/a.log", rules), true);
  assert.equal(excluded(".trash/20261126-040506/a.md", rules), true);
  assert.equal(excluded("notes/a.md", rules), false);
});

test("with the switch off, only the typed rules apply", () => {
  const rules = effectiveRulesNow(
    { gitignore: false, customRules: withTrashRule("") },
    "node_modules/\n",
  );
  assert.equal(excluded("node_modules/pkg/index.js", rules), false);
  assert.equal(excluded(".trash/20261126-040506/a.md", rules), true);
  assert.equal(excluded("notes/a.md", rules), false);
});

// --- trash retention -------------------------------------------------------

const { parseTrashStamp, planTrashCleanup } = require("../host.js");

const NOW = new Date(2026, 11, 1, 20, 0, 0).getTime();
const stamp = (at) => {
  const d = new Date(at);
  const p = (n) => String(n).padStart(2, "0");
  return (
    d.getFullYear() +
    p(d.getMonth() + 1) +
    p(d.getDate()) +
    "-" +
    p(d.getHours()) +
    p(d.getMinutes()) +
    p(d.getSeconds())
  );
};
const trash = (at, path = "notes/a.md") => ".trash/" + stamp(at) + "/" + path;
const HOUR = 3600000;
const DAY = 86400000;

test("a trash path tells its age and its original path", () => {
  const parsed = parseTrashStamp(trash(NOW - 5 * DAY, "Arch/x.md"));
  assert.equal(parsed.original, "Arch/x.md");
  assert.equal(parsed.at, new Date(2026, 10, 26, 20, 0, 0).getTime());
  assert.equal(parseTrashStamp("notes/a.md"), null);
});

test("within the first day one copy an hour is kept", () => {
  const paths = [trash(NOW - 3 * HOUR), trash(NOW - 3 * HOUR + 600000), trash(NOW - 2 * HOUR)];
  const drop = planTrashCleanup(paths, 90, NOW);
  assert.deepEqual(drop, [trash(NOW - 3 * HOUR)]);
});

test("after the first day one copy a day is kept", () => {
  // The newest of a day survives; the earlier copy of the same day goes.
  const paths = [trash(NOW - 3 * DAY), trash(NOW - 3 * DAY + 2 * HOUR), trash(NOW - 2 * DAY)];
  const drop = planTrashCleanup(paths, 90, NOW);
  assert.deepEqual(drop, [trash(NOW - 3 * DAY)]);
});

test("nothing older than keepDays survives, and 0 keeps everything", () => {
  const paths = [trash(NOW - 100 * DAY), trash(NOW - 89 * DAY)];
  assert.deepEqual(planTrashCleanup(paths, 90, NOW), [trash(NOW - 100 * DAY)]);
  assert.deepEqual(planTrashCleanup(paths, 0, NOW), []);
});

test("each file is capped at 200 copies", () => {
  const paths = [];
  for (let i = 0; i < 260; i++) paths.push(trash(NOW - i * DAY - 1));
  const drop = planTrashCleanup(paths, 0, NOW);
  assert.equal(drop.length, 60);
});
