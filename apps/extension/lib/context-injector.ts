import type { Provider } from "@chatarchive/contracts";

const PROVIDER_INPUT_SELECTORS: Partial<Record<Provider, string[]>> = {
  chatgpt: ["#prompt-textarea", "textarea[data-id]", "div[contenteditable='true']"],
  gemini: ["rich-textarea div[contenteditable='true']", "div[contenteditable='true']", "textarea"],
  grok: ["textarea", "div[contenteditable='true']"],
  yuanbao: ["div[contenteditable='true']", "textarea"],
  doubao: ["textarea", "div[contenteditable='true']"],
  minimax_agent: ["textarea", "div[contenteditable='true']"],
  deepseek: ["textarea#chat-input", "textarea", "div[contenteditable='true']"],
  qianwen: ["textarea", "div[contenteditable='true']"],
  kimi: ["div[contenteditable='true']", "textarea"],
};

const FALLBACK_SELECTORS = [
  "#prompt-textarea",
  "textarea#chat-input",
  "rich-textarea div[contenteditable='true']",
  "textarea:not([disabled]):not([readonly])",
  "div[contenteditable='true'][role='textbox']",
  "div[contenteditable='true']",
];

export function findChatInputElement(
  doc: Document = document,
  provider?: Provider,
): HTMLElement | null {
  const candidates = [
    ...(provider ? (PROVIDER_INPUT_SELECTORS[provider] ?? []) : []),
    ...FALLBACK_SELECTORS,
  ];
  for (const selector of candidates) {
    const elements = Array.from(doc.querySelectorAll<HTMLElement>(selector));
    const visible = elements.find((el) => {
      if ((el as HTMLTextAreaElement).disabled) return false;
      const style = doc.defaultView?.getComputedStyle(el);
      if (style && (style.display === "none" || style.visibility === "hidden")) return false;
      return true;
    });
    if (visible) return visible;
  }
  return null;
}

export async function injectTextIntoChatInput(
  text: string,
  options: { doc?: Document; provider?: Provider; copyFallback?: boolean } = {},
): Promise<{ ok: boolean; method: "injected" | "clipboard" | "failed" }> {
  const doc = options.doc ?? document;
  const target = findChatInputElement(doc, options.provider);
  if (target) {
    try {
      target.focus();
      if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
        const current = target.value;
        const nextValue = current.trim() ? `${current.trimEnd()}\n\n${text}` : text;
        const proto = target instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) {
          setter.call(target, nextValue);
        } else {
          target.value = nextValue;
        }
        target.dispatchEvent(new Event("input", { bubbles: true }));
        target.dispatchEvent(new Event("change", { bubbles: true }));
        return { ok: true, method: "injected" };
      }

      if (target.isContentEditable) {
        const existing = target.innerText.trim();
        const nextText = existing ? `${existing}\n\n${text}` : text;
        target.textContent = nextText;
        target.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            inputType: "insertText",
            data: nextText,
          }),
        );
        return { ok: true, method: "injected" };
      }
    } catch {
      /* fall back to clipboard */
    }
  }

  if (options.copyFallback !== false && typeof navigator !== "undefined" && navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return { ok: true, method: "clipboard" };
    } catch {
      /* ignore */
    }
  }

  return { ok: false, method: "failed" };
}
