import sanitizeHtml from "sanitize-html";

export const RICH_TEXT_ALLOWED_TAGS = [
  "p",
  "b",
  "i",
  "u",
  "strong",
  "em",
  "ul",
  "ol",
  "li",
  "br",
  "div",
  "span",
];

export const NON_TEXT_HTML_TAGS = [
  "script",
  "style",
  "textarea",
  "option",
  "noscript",
  "iframe",
  "object",
  "embed",
  "svg",
  "canvas",
  "form",
  "button",
  "input",
  "select",
];

const RICH_TEXT_SANITIZE_OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: RICH_TEXT_ALLOWED_TAGS,
  allowedAttributes: {
    p: ["style"],
    div: ["style"],
    li: ["style"],
  },
  allowedStyles: {
    "*": {
      "text-align": [/^(?:left|center|right|justify)$/i],
    },
  },
  allowedSchemes: [],
  disallowedTagsMode: "discard",
  nonTextTags: NON_TEXT_HTML_TAGS,
};

const PLAIN_TEXT_SANITIZE_OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: [],
  allowedAttributes: {},
  disallowedTagsMode: "discard",
  nonTextTags: NON_TEXT_HTML_TAGS,
};

export function decodeBasicHtmlEntities(raw: string): string {
  return raw
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'");
}

/**
 * Sanitizes rich-text HTML via AST parsing while preserving safe formatting tags
 * and explicit text-align styles, stripping comments and executable markup.
 */
export function sanitizeRichTextHtml(html?: string | null): string {
  if (!html) return "";
  return sanitizeHtml(html, RICH_TEXT_SANITIZE_OPTIONS)
    .replace(
      /style="text-align:\s*(left|center|right|justify)"/gi,
      (_match, dir: string) => `style="text-align: ${dir.toLowerCase()}"`,
    )
    .trim();
}

/**
 * Extracts readable plain text from rich-text HTML, preserving spacing across
 * block boundaries and decoding common HTML entities.
 */
export function extractRichTextPlainText(html?: string | null): string {
  if (!html) return "";

  const spaced = html
    .replace(/<\/(p|div|li|h[1-6])>/gi, " ")
    .replace(/<br\s*\/?>/gi, " ");

  const stripped = sanitizeHtml(spaced, PLAIN_TEXT_SANITIZE_OPTIONS);

  return decodeBasicHtmlEntities(stripped)
    .replace(/\s+([,.:;?!])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Strips all HTML tags and executable elements from plain-text metadata strings.
 */
export function sanitizePlainText(raw: string): string {
  const stripped = sanitizeHtml(raw, PLAIN_TEXT_SANITIZE_OPTIONS);
  return decodeBasicHtmlEntities(stripped).replace(/\s+/g, " ").trim();
}
