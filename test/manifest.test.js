import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import "./net.js";

const manifest = JSON.parse(fs.readFileSync(new URL("../plugin.json", import.meta.url), "utf8"));

// Streams and covers come from CDNs that change without notice, so the plugin
// may reach any public host; Ichiwa still keeps it off private addresses.
test("the plugin may reach any public host", () => {
  assert.deepEqual(manifest.permissions.network, ["*"]);
});
