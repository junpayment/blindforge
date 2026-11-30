import assert from "node:assert/strict";
import { test } from "node:test";
import { attachmentsNote, failureAttachments } from "../bin/judge-evidence.mjs";

const result = (status, attachments) => ({ status, attachments });
const report = {
  suites: [{
    title: "a.spec.ts",
    specs: [
      {
        title: "A2 the field stays in place",
        tests: [{ results: [
          result("failed", [
            { name: "error-context", contentType: "text/markdown", path: "/out/test-results/a-A2-chromium/error-context.md" },
            { name: "screenshot", contentType: "image/png", path: "/out/test-results/a-A2-chromium/test-failed-1.png" },
            { name: "trace", contentType: "application/zip", path: "/out/test-results/a-A2-chromium/trace.zip" },
            { name: "video", contentType: "video/webm", path: "/out/test-results/a-A2-chromium/video.webm" },
          ]),
          result("passed", [{ name: "screenshot", contentType: "image/png", path: "/out/test-results/a-A2-chromium-retry1/ok.png" }]),
        ] }],
      },
      { title: "A3 passes", tests: [{ results: [result("failed", [{ name: "error-context", contentType: "text/markdown", path: "/out/test-results/a-A3/error-context.md" }])] }] },
    ],
    suites: [{
      title: "nested",
      specs: [{ title: "B1 nested", tests: [{ results: [result("timedOut", [
        { name: "error-context", contentType: "text/markdown", path: "/tmp/h/test-results/b-B1/error-context.md" },
        { name: "error-context", contentType: "text/markdown", path: "/out/test-results/../escape.md" },
        { name: "error-context", contentType: "text/markdown", path: "/out/test-results/b-B1/error-context.md" },
      ])] }] }],
    }],
  }],
};

test("failureAttachments: error context and screenshots of the failed results of these IDs, under /out/test-results", () => {
  assert.deepEqual(failureAttachments(report, ["A2", "B1"]), [
    { id: "A2", name: "error-context", path: "a-A2-chromium/error-context.md" },
    { id: "A2", name: "screenshot", path: "a-A2-chromium/test-failed-1.png" },
    { id: "B1", name: "error-context", path: "b-B1/error-context.md" },
  ]);
  assert.deepEqual(failureAttachments(report, ["A2"], { max: 1 }).map((a) => a.name), ["error-context"]);
  assert.deepEqual(failureAttachments(report, ["Z9"]), []);
  assert.deepEqual(failureAttachments({}, ["A2"]), []);
  assert.deepEqual(failureAttachments(undefined, ["A2"]), []);
});

test("attachmentsNote lists the files at their /out path, and is empty without any", () => {
  assert.equal(attachmentsNote([]), "");
  const note = attachmentsNote([{ id: "A2", name: "error-context", path: "a-A2-chromium/error-context.md" }]);
  assert.match(note, /A2 \(error-context\): `\/out\/test-results\/a-A2-chromium\/error-context\.md`/);
  assert.match(note, /whether the element the test acted on was in view/);
});
