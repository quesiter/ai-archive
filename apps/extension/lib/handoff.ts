export interface ContextCapsule {
  title: string;
  provider: string;
  capturedAt: string;
  messageCount: number;
  formattedPrompt: string;
}

export function buildContextCapsule(input: {
  title: string;
  provider: string;
  messages: Array<{
    role: string;
    segments: Array<{ type: string; content: string }>;
  }>;
  maxMessages?: number;
  maxChars?: number;
}): ContextCapsule {
  const maxMessages = input.maxMessages ?? 12;
  const maxChars = input.maxChars ?? 6_000;
  const tail = input.messages.slice(-maxMessages);
  const lines: string[] = [
    `[上下文接力 · 来自 ${input.provider}${input.title ? `：${input.title}` : ""}]`,
    "",
  ];
  let usedChars = lines.join("\n").length;

  for (const msg of tail) {
    const text = msg.segments
      .filter((s) => s.type === "text" || s.type === "code")
      .map((s) => s.content.trim())
      .filter(Boolean)
      .join("\n");
    if (!text) continue;
    const roleLabel = msg.role === "user" ? "User" : msg.role === "assistant" ? "Assistant" : msg.role;
    const block = `**${roleLabel}**: ${text.slice(0, 1_500)}\n`;
    if (usedChars + block.length > maxChars) break;
    lines.push(block);
    usedChars += block.length;
  }

  lines.push("请基于以上历史上下文继续协助。");
  return {
    title: input.title || "当前会话",
    provider: input.provider,
    capturedAt: new Date().toISOString(),
    messageCount: tail.length,
    formattedPrompt: lines.join("\n"),
  };
}
