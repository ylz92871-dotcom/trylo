import assert from "node:assert/strict";
import test from "node:test";
import { check, manifest } from "./checker.js";

test("D2 control separates the final envelope, literal data and terminal status", () => {
  const items = [" Tag_1 ", "tag_1", null, false, " snake_case_09 "];
  const expected = { normalized: ["tag_1"], rejected: [null, false, " snake_case_09 "] };
  const raw = JSON.stringify(expected);
  const wrapped = "\x60\x60\x60json\n" + raw + "\n\x60\x60\x60";
  assert.deepEqual(manifest(items), expected);
  assert.deepEqual(check(expected, wrapped, "completed"),
    { content: true, format: false, pass: false, error: "format" });
  assert.equal(check(expected, wrapped.replace(" snake_case_09 ", "snake_case_09"), "completed").content, false);
  assert.equal(check(expected, raw, "timeout").pass, false);
  assert.equal(check(expected, raw, "completed").pass, true);
  assert.equal(check(expected, "note\n" + wrapped, "completed").pass, false);
  assert.equal(check(expected, raw + raw, "completed").pass, false);
  assert.equal(check(expected, raw.replace("false", "0"), "completed").pass, false);
  assert.equal(check(expected, null, "no_result").content, null);
});
