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
