/**
 * Replaces every text node inside the element with nested `<font>` elements,
 * as a page translator does. React keeps the detached text nodes, so inserting
 * an icon before a bare label then throws insertBefore NotFoundError.
 */
export function translateLikeAPageTranslator(element: Element): void {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  if (nodes.length === 0) throw new Error("There is no text to translate");
  for (const node of nodes) {
    const outer = document.createElement("font");
    const inner = document.createElement("font");
    inner.textContent = node.nodeValue;
    outer.append(inner);
    node.parentNode!.replaceChild(outer, node);
  }
}
