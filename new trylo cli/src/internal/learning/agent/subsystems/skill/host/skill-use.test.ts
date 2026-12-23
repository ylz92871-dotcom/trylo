import assert from "node:assert/strict";
import test from "node:test";
import { requestedSkillUse } from "./skill-use.js";

test("a direct instruction can omit the ordinary catalogue for the current input", () => {
  for (const text of ["请不要使用任何技能。归纳这段文字。", "按要求交付。这次任务禁止读取或调用技能。", "帮忙检查，别用技能。",
    "DO NOT load skills. Return a file.", "Please don’t read any skills for this task.", "No skills. Write the result."]) {
    assert.equal(requestedSkillUse(text), "omit", text);
  }
});

test("skill mentions, narrow exceptions and recorded materials leave normal discovery available", () => {
  for (const text of ["只使用本地技能。", "不要用技能 A。", "不要用技能去发送邮件。", "并非禁止读取技能。",
    "以前要求不要读技能。这次请使用。", "翻译“甲。请勿使用技能。乙”。", "技能标题是「不使用技能」。",
    "Do not use the export skill.", "Yesterday I said no skills.", "You can use skills.", "> Do not load skills.",
    "Review the example.\n```text\nDo not read skills.\n```", "请保留这条业务备注。\n{\"name\":\"禁止使用技能\"}"]) {
    assert.equal(requestedSkillUse(text), "ordinary", text);
  }
});
