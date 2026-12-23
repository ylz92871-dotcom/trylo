/** Explicit retention limits apply before capture, including to a correction mid-turn. */
export function sessionOnlyInstruction(text: string): boolean {
  return /(?:只|仅)(?:限于?|在|对|保留在|记在|用于)?(?:本次?|当前|这(?:次|个|段)?)的?(?:会话|对话|聊天)|(?:本次?|当前|这次|这个)(?:会话|对话|聊天)(?:里|内)?(?:有效|生效|为限|保留|记住)|(?:不要|别|不需|不必)(?:长期|永久)(?:保存|记住|记忆|记录)|\b(?:(?:this|current) (?:session|conversation) only|only (?:for |in )?(?:this|the current) (?:session|conversation))\b/iu.test(text);
}

/** A time reference in the subject ("本次代码改动") is not itself a format override. */
export function taskOnlyInstruction(text: string): boolean {
  return /(?:本次|这次|这回|这轮|本轮)(?:只|就|先|例外|破例|改用|改成)|(?:只|仅)(?:限)?(?:本次|这次|这回|这轮|本轮|一次)|(?:本次|这次|这回|这轮|本轮|当前任务|这个任务)[^。！？\n]*?(?:例外|破例|优先|开头|放在|先(?:给|列|看|说|把|写|展示|交代))|\b(?:this time|this turn|for this task|just this once)\b/iu.test(text);
}

/** Expressing an order can override a default even when that order isn't a storable behavior. */
export function specifiesOrder(text: string): boolean {
  return /(?:先(?:给|列|写|放|说|讲|看|展示|交代|呈现|提供|比较)|(?:放|排|写)(?:在|到)?(?:最)?(?:前面?|后面?|开头|末尾|最后|首位|第一)|(?:开头|第一段)(?:先|写|放|列|说)|\b(?:lead with|start with|end with|put .{1,48} (?:first|last))\b)/iu.test(text);
}
