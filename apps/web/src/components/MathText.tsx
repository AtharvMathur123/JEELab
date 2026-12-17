import katex from 'katex';
import { Fragment, useMemo, type ReactNode } from 'react';
import { getSafeDiagramUrl, sanitizeSvgMarkup } from '../lib/sanitize';

type MathSegment =
  | { kind: 'text'; value: string }
  | { kind: 'inline'; value: string }
  | { kind: 'block'; value: string }
  | { kind: 'svg'; value: string };

const SVG_BLOCK_REGEX = /<svg\b[^>]*>[\s\S]*?<\/svg>/gi;
const INLINE_BOLD_REGEX = /\*\*([^*\n]*(?:\*(?!\*)[^*\n]*)*)\*\*/g;

function renderInlineBoldSegments(value: string, segmentKey: number): ReactNode {
  if (!value.includes('**')) {
    return value;
  }

  const nodes: ReactNode[] = [];
  let cursor = 0;
  let partIdx = 0;
  INLINE_BOLD_REGEX.lastIndex = 0;

  let match = INLINE_BOLD_REGEX.exec(value);
  while (match !== null) {
    const inner = match[1] ?? '';
    if (inner.trim().length === 0) {
      match = INLINE_BOLD_REGEX.exec(value);
      continue;
    }

    if (match.index > cursor) {
      nodes.push(
        <Fragment key={`${segmentKey}-t-${partIdx++}`}>
          {value.slice(cursor, match.index)}
        </Fragment>,
      );
    }

    nodes.push(
      <strong key={`${segmentKey}-b-${partIdx++}`} className="font-semibold">
        {inner}
      </strong>,
    );
    cursor = match.index + match[0].length;
    match = INLINE_BOLD_REGEX.exec(value);
  }

  if (nodes.length === 0) {
    return value;
  }

  if (cursor < value.length) {
    nodes.push(
      <Fragment key={`${segmentKey}-t-${partIdx}`}>{value.slice(cursor)}</Fragment>,
    );
  }

  return nodes;
}

function isEscaped(source: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && source[i] === '\\'; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function splitTextAndSvg(text: string): MathSegment[] {
  const result: MathSegment[] = [];
  let cursor = 0;
  SVG_BLOCK_REGEX.lastIndex = 0;

  let match = SVG_BLOCK_REGEX.exec(text);
  while (match !== null) {
    if (match.index > cursor) {
      result.push({ kind: 'text', value: text.slice(cursor, match.index) });
    }
    result.push({ kind: 'svg', value: match[0] });
    cursor = match.index + match[0].length;
    match = SVG_BLOCK_REGEX.exec(text);
  }

  if (cursor < text.length) {
    result.push({ kind: 'text', value: text.slice(cursor) });
  }
  return result;
}

function unescapeTextDollars(value: string): string {
  return value.replace(/\\\$/g, '$');
}

export function tokenizeMathText(input: string): MathSegment[] {
  if (!input) {
    return [];
  }

  const segments: MathSegment[] = [];
  let textBuffer = '';
  let i = 0;

  const flushText = () => {
    if (textBuffer.length > 0) {
      for (const part of splitTextAndSvg(unescapeTextDollars(textBuffer))) {
        segments.push(part);
      }
      textBuffer = '';
    }
  };

  while (i < input.length) {
    if (input[i] === '$' && !isEscaped(input, i)) {
      // Block math: $$ ... $$
      if (input[i + 1] === '$') {
        let closeIdx = -1;
        for (let j = i + 2; j < input.length - 1; j += 1) {
          if (input[j] === '$' && input[j + 1] === '$' && !isEscaped(input, j)) {
            closeIdx = j;
            break;
          }
        }
        if (closeIdx !== -1) {
          const expr = input.slice(i + 2, closeIdx).trim();
          if (expr.length > 0) {
            flushText();
            segments.push({ kind: 'block', value: expr });
            i = closeIdx + 2;
            continue;
          }
        }
      } else {
        // Inline math: $ ... $ (do not cross blank lines)
        let closeIdx = -1;
        for (let j = i + 1; j < input.length; j += 1) {
          if (input[j] === '\n' && input[j + 1] === '\n') {
            break;
          }
          if (input[j] === '$' && input[j + 1] !== '$' && !isEscaped(input, j)) {
            closeIdx = j;
            break;
          }
        }
        if (closeIdx !== -1) {
          const expr = input.slice(i + 1, closeIdx);
          if (expr.trim().length > 0) {
            flushText();
            segments.push({ kind: 'inline', value: expr });
            i = closeIdx + 1;
            continue;
          }
        }
      }
    }

    textBuffer += input[i];
    i += 1;
  }

  flushText();
  return segments;
}

function renderKatexHtml(latex: string, displayMode: boolean): string | null {
  try {
    return katex.renderToString(latex, {
      displayMode,
      throwOnError: false,
      strict: 'ignore',
      trust: false,
      output: 'htmlAndMathml',
    });
  } catch {
    return null;
  }
}

export interface DiagramSvgProps {
  markup?: string | null;
  url?: string | null;
  alt?: string;
  className?: string;
}

export function DiagramSvg({
  markup,
  url,
  alt = 'Question diagram',
  className = '',
}: DiagramSvgProps) {
  const sanitizedMarkup = useMemo(() => {
    if (!markup) {
      return '';
    }
    return sanitizeSvgMarkup(markup);
  }, [markup]);

  const safeUrl = useMemo(() => getSafeDiagramUrl(url), [url]);

  if (!sanitizedMarkup && !safeUrl) {
    return null;
  }

  return (
    <figure
      className={`rounded-xl border border-slate-200 bg-white p-4 shadow-xs dark:border-slate-700 dark:bg-slate-100 dark:text-slate-900 dark:shadow-inner ${className}`.trim()}
    >
      {sanitizedMarkup ? (
        <div
          className="jeelab-svg-container overflow-x-auto"
          role="img"
          aria-label={alt}
          dangerouslySetInnerHTML={{ __html: sanitizedMarkup }}
        />
      ) : safeUrl ? (
        <img
          src={safeUrl}
          alt={alt}
          className="mx-auto max-h-80 w-auto max-w-full rounded-md object-contain"
          loading="lazy"
        />
      ) : null}
    </figure>
  );
}

export interface MathTextProps {
  text: string;
  diagramSource?: string | null;
  diagramUrl?: string | null;
  diagramAlt?: string;
  inline?: boolean;
  className?: string;
}

export function MathText({
  text,
  diagramSource,
  diagramUrl,
  diagramAlt,
  inline = false,
  className = '',
}: MathTextProps) {
  const segments = useMemo(() => tokenizeMathText(text), [text]);

  const renderedSegments = segments.map((seg, idx) => {
    if (seg.kind === 'text') {
      return <span key={idx}>{renderInlineBoldSegments(seg.value, idx)}</span>;
    }

    if (seg.kind === 'svg') {
      return inline ? (
        <span key={idx} className="inline-block align-middle">
          <DiagramSvg markup={seg.value} className="my-1" />
        </span>
      ) : (
        <DiagramSvg key={idx} markup={seg.value} className="my-3" />
      );
    }

    const isBlock = seg.kind === 'block' && !inline;
    const html = renderKatexHtml(seg.value, isBlock);
    if (!html) {
      return (
        <code
          key={idx}
          className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs text-rose-700 dark:bg-slate-800 dark:text-rose-300"
        >
          {seg.value}
        </code>
      );
    }

    if (isBlock) {
      return (
        <div
          key={idx}
          className="my-2 overflow-x-auto py-1 text-center"
          dangerouslySetInnerHTML={{ __html: html }}
        />
      );
    }

    return (
      <span
        key={idx}
        className="inline-block max-w-full align-baseline"
        dangerouslySetInnerHTML={{ __html: html }}
      />
    );
  });

  if (inline && !diagramSource && !diagramUrl) {
    return (
      <span className={`whitespace-pre-wrap break-words leading-relaxed ${className}`.trim()}>
        {renderedSegments}
      </span>
    );
  }

  return (
    <div className={`space-y-2 leading-relaxed ${className}`.trim()}>
      <div className="whitespace-pre-wrap break-words">{renderedSegments}</div>

      {(diagramSource || diagramUrl) && (
        <DiagramSvg
          markup={diagramSource}
          url={diagramUrl}
          alt={diagramAlt ?? 'Question diagram'}
        />
      )}
    </div>
  );
}
