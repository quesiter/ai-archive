export const sourceCleanupMode = "source-cleanup";
export const extensionName = "知言归藏 ChatArchive";
export const sourceCleanupName = `${extensionName} · 对话清理`;

declare const __SOURCE_CLEANUP_BUILD__: boolean | undefined;
export const isSourceCleanupBuild = typeof __SOURCE_CLEANUP_BUILD__ !== "undefined" && __SOURCE_CLEANUP_BUILD__;

export function supportsSourceCleanup(provider: string): boolean {
  return provider === "chatgpt" || provider === "gemini" || provider === "yuanbao" || provider === "grok";
}
