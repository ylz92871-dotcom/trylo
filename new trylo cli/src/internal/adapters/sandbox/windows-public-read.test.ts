import assert from "node:assert/strict";
import test from "node:test";
import { hasCommonReadExecute, readPublicExecutableAclReport } from "./windows/windows-public-read.js";

test("public-read optimization requires all read/execute bits and never guesses through a deny", () => {
  const rule = { sid: "S-1-5-32-545", mask: 0x1200a9, deny: false, inheritOnly: false };

  assert.equal(hasCommonReadExecute([rule]), true);
  assert.equal(hasCommonReadExecute([{ ...rule, mask: 1 }]), false);
  assert.equal(hasCommonReadExecute([{ ...rule, sid: "S-1-5-21-private" }]), false);
  assert.equal(hasCommonReadExecute([{ ...rule, inheritOnly: true }]), false);
  assert.equal(hasCommonReadExecute([rule, { ...rule, sid: "S-1-5-21-unknown-group", deny: true }]), false);
  assert.equal(hasCommonReadExecute([]), false);
});

test("a native ACL report proves both paths and rejects missing, malformed or applicable deny rows", () => {
  const mask = 0x1200a9;
  const file = `path:0\r\nS-1-5-32-545,${mask},0,0\r\n`;
  const directory = `path:1\r\nS-1-1-0,${mask},0,0\r\n`;

  assert.equal(readPublicExecutableAclReport(file + directory), true);
  assert.equal(readPublicExecutableAclReport(file), false);
  assert.equal(readPublicExecutableAclReport(file + directory + "path:2\r\n"), false);
  assert.equal(readPublicExecutableAclReport(file + directory + "unparsed diagnostic\r\n"), false);
  assert.equal(readPublicExecutableAclReport(file + directory + "S-1-5-12,1,1,0\r\n"), false);
  assert.equal(readPublicExecutableAclReport(file + directory + "S-1-5-12,1,1,1\r\n"), true);
});
