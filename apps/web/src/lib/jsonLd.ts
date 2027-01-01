/**
 * JSON for a <script type="application/ld+json"> block.
 *
 * JSON.stringify leaves `<` alone, so an event, organization or course named
 * "</script><script>…" would close the block and run on the public page (EA3).
 * `\u003c` is the same character to a JSON parser and inert to an HTML one.
 */
export function jsonLdHtml(data: unknown): string {
  return JSON.stringify(data).replace(/</g, '\\u003c');
}
