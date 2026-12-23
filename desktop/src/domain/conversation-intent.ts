export type ConversationSendIntent = 'tool-creation'

const toolCreationInstructions = `
用户在当前会话选择了「创建工具」。围绕可复用的工具与用户对话。结合已有上下文梳理用途、输入、输出和验收例子，只追问会影响方案的缺项。
用户明确要求提交后，用现有 library_tool 工具的 request 操作提交需求。command.demand 包含稳定的 requestKey、taskId 和 512 字以内的 capability。填写已确认的需求，由工具库处理申请和审批。
根据工具返回说明复用、排队或待审批的实际状态。需要时用 get-request 按原 requestId 查询进度。工具生成、验证和启用以各自的实际结果为准。`

export function withConversationIntent(text: string | undefined, intent?: ConversationSendIntent): string | undefined {
  if (intent !== 'tool-creation') return text
  return [text, toolCreationInstructions.trim()].filter(Boolean).join('\n\n')
}
