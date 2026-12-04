// CSS identifier escaping without depending on the CSS global — the scanner
// also runs under jsdom in the eval harness, which doesn't provide it.

export function cssEscape(value: string): string {
  const g = globalThis as { CSS?: { escape?: (s: string) => string } };
  if (typeof g.CSS?.escape === "function") return g.CSS.escape(value);
  // minimal fallback: escape everything outside [a-zA-Z0-9_-]
  return value.replace(/([^a-zA-Z0-9_-])/g, "\\$1");
}

/**
 * The tree an element's id references resolve in: its shadow root when it
 * lives in one, else its document. aria-labelledby / <label for> /
 * aria-controls are tree-scoped, so a document-wide lookup misses every
 * label inside a shadow root. Node types, not instanceof: iframe documents
 * come from another realm.
 */
export function idScope(el: Node): Document | ShadowRoot {
  const root = el.getRootNode();
  if (root.nodeType === Node.DOCUMENT_NODE) return root as Document;
  if (root.nodeType === Node.DOCUMENT_FRAGMENT_NODE && "host" in root) return root as ShadowRoot;
  return el.ownerDocument!; // detached subtree
}

export function byId(el: Node, id: string): Element | null {
  return idScope(el).getElementById(id);
}
