/**
 * The label of a button whose icon changes, such as into a spinner while it
 * works. Its own element gives React a node it owns to insert the new icon
 * before: something outside React (a page translator, for example) may replace
 * a bare label text node, and inserting before that detached node throws.
 */
export function StableLabel({ children }: { children: string }) {
  return <span>{children}</span>;
}
