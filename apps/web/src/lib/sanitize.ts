import DOMPurify from 'dompurify';

const SAFE_SVG_FORBID_TAGS = [
  'script',
  'foreignObject',
  'iframe',
  'object',
  'embed',
  'audio',
  'video',
  'a',
  'image',
];

const SAFE_SVG_FORBID_ATTR = [
  'onload',
  'onerror',
  'onclick',
  'onmouseover',
  'onmouseenter',
  'onmouseleave',
  'onfocus',
  'onblur',
  'href',
  'xlink:href',
];

export function sanitizeSvgMarkup(rawSvg: string): string {
  const trimmed = rawSvg.trim();
  if (!trimmed) {
    return '';
  }

  return DOMPurify.sanitize(trimmed, {
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: SAFE_SVG_FORBID_TAGS,
    FORBID_ATTR: SAFE_SVG_FORBID_ATTR,
  });
}

export function getSafeDiagramUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }

  if (trimmed.startsWith('/')) {
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}
