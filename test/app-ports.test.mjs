import { test } from "node:test";
import assert from "node:assert/strict";
import { appPorts, baseUrls } from "../bin/app-ports.mjs";

test("8787 alone by default", () => {
  assert.deepEqual(appPorts({}), [8787]);
  assert.equal(baseUrls({}), "");
});

test("8787 first, then the other ports once each", () => {
  assert.deepEqual(appPorts({ appPorts: [8789, 8787, 8788, 8788] }), [8787, 8789, 8788]);
  assert.equal(baseUrls({ appPorts: [8788] }), "http://localhost:8787,http://localhost:8788");
});

test("ignores values that aren't ports", () => {
  assert.deepEqual(appPorts({ appPorts: ["x", -1, 70000, 1.5, "8790"] }), [8787, 8790]);
  assert.deepEqual(appPorts({ appPorts: "8788" }), [8787]);
});
