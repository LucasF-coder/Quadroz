const createDOMPurify = require('dompurify');
const { JSDOM } = require('jsdom');

const window = new JSDOM('').window;
const DOMPurify = createDOMPurify(window);

/**
 * Sanitizes input text to prevent XSS.
 * If allowHtml is true, it keeps basic formatting tags (b, i, em, strong, a).
 * Otherwise, it strips all HTML.
 */
function sanitize(input, allowHtml = false) {
  if (typeof input !== 'string') return '';
  return allowHtml 
    ? DOMPurify.sanitize(input, { ALLOWED_TAGS: ['b', 'i', 'em', 'strong', 'a', 'p', 'br'], ALLOWED_ATTR: ['href'] })
    : DOMPurify.sanitize(input, { ALLOWED_TAGS: [] });
}

module.exports = { sanitize };
