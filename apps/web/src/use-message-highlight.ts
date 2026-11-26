import { useEffect } from "react";
import { searchPattern } from "./search-text.js";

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
    const observer = new MutationObserver(paint);
    observer.observe(target, { childList: true, subtree: true, characterData: true });
    return () => { observer.disconnect(); CSS.highlights.delete("archive-search"); };
  }, [anchor, query, data]);
}
