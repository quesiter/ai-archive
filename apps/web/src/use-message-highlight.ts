import { useEffect } from "react";
import { searchPattern } from "./search-text.js";

export function revealMessage(target: HTMLElement, query: string) {
  const pattern = searchPattern(query);
  let destination = target;
  let range: Range | undefined;
  if (pattern) {
    const nodes = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
    for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
      const match = pattern.exec(node.textContent ?? "");
      if (!match || !node.parentElement) continue;
      destination = node.parentElement;
      range = new Range();
      range.setStart(node, match.index);
      range.setEnd(node, match.index + match[0].length);
      break;
    }
  }
  for (let element: HTMLElement | null = destination; element; element = element.parentElement) {
    if (element instanceof HTMLDetailsElement) element.open = true;
  }
  const code = destination.closest("pre");
  const hit = range?.getBoundingClientRect?.();
  if (hit && code) {
    const bounds = code.getBoundingClientRect();
    code.scrollTop += hit.top - bounds.top - code.clientHeight / 2;
    code.scrollLeft += hit.left - bounds.left - code.clientWidth / 3;
  }
  (code ?? destination).scrollIntoView?.({ block: "center" });
}

/** Markdown code blocks may finish rendering after the archived message arrives. */
export function useMessageHighlight(anchor: string, query: string, data: unknown) {
  useEffect(() => {
    if (!anchor || !query || !data || typeof Highlight === "undefined" || !CSS.highlights) return;
    const target = document.getElementById(anchor);
    const pattern = searchPattern(query);
    if (!target || !pattern) return;
    const paint = () => {
      const nodes = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
      const highlight = new Highlight();
      for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
        for (const match of (node.textContent ?? "").matchAll(pattern)) {
          const range = new Range();
          range.setStart(node, match.index);
          range.setEnd(node, match.index + match[0].length);
          highlight.add(range);
        }
      }
      CSS.highlights.set("archive-search", highlight);
    };
    paint();
    // Replace the initial plain-text position once the deferred Markdown renderer mounts.
    let waiting = Boolean(target.querySelector('[aria-busy="true"]'));
    const observer = new MutationObserver(() => {
      paint();
      if (waiting && !target.querySelector('[aria-busy="true"]')) {
        waiting = false;
        const rect = target.getBoundingClientRect();
        if (rect.bottom > 0 && rect.top < window.innerHeight) revealMessage(target, query);
      }
    });
    observer.observe(target, { childList: true, subtree: true, characterData: true });
    return () => { observer.disconnect(); CSS.highlights.delete("archive-search"); };
  }, [anchor, query, data]);
}
