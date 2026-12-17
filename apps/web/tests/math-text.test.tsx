import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { DiagramSvg, MathText } from '../src/components/MathText';

describe('MathText & DiagramSvg rendering', () => {
  it('renders inline ($...$) and block ($$...$$) KaTeX formulas safely while preserving plain text', () => {
    const { container } = render(
      <MathText
        text={
          'Given $a = \\frac{2}{3}g\\sin\\theta$, evaluate $$E = \\frac{1}{2}mv^2$$ for \\$50 and unclosed $x.'
        }
      />,
    );

    const katexElements = container.querySelectorAll('.katex');
    expect(katexElements.length).toBe(2);
    expect(container.querySelectorAll('.katex-display').length).toBe(1);
    expect(container.textContent).toContain('$50');
    expect(container.textContent).toContain('unclosed $x.');
  });

  it('sanitizes inline SVG diagrams and strips script/event-handler XSS payloads', () => {
    const unsafeSvg = `
      <svg viewBox="0 0 120 80" xmlns="http://www.w3.org/2000/svg" onload="alert(1)">
        <script>window.__xss = true;</script>
        <circle cx="40" cy="40" r="20" fill="#4f46e5" onclick="alert(2)" />
        <text x="70" y="45">m1</text>
      </svg>
    `;

    const { container } = render(
      <MathText text="Consider the pulley diagram below." diagramSource={unsafeSvg} />,
    );

    const svgEl = container.querySelector('svg');
    expect(svgEl).not.toBeNull();
    expect(svgEl?.getAttribute('onload')).toBeNull();
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('circle')?.getAttribute('onclick')).toBeNull();
    expect(container.textContent).toContain('m1');
  });

  it('rejects unsafe javascript: diagram URLs', () => {
    render(<DiagramSvg url="javascript:alert('xss')" alt="Unsafe diagram" />);
    expect(screen.queryByRole('img', { name: 'Unsafe diagram' })).toBeNull();
  });

  it('renders inline Markdown **bold** in non-math text segments while leaving $math$ intact', () => {
    const { container } = render(
      <MathText
        text={
          'Match **List I** with **List II**: **P -> 2** where $a**2 + b = c$ and leave **unclosed intact.'
        }
      />,
    );

    const strongEls = Array.from(container.querySelectorAll('strong')).map((el) => el.textContent);
    expect(strongEls).toEqual(['List I', 'List II', 'P -> 2']);
    expect(container.querySelectorAll('.katex').length).toBe(1);
    expect(container.textContent).toContain('where ');
    expect(container.textContent).toContain('**unclosed intact.');
    expect(container.textContent).not.toContain('**List I**');
    expect(container.textContent).not.toContain('**P -> 2**');
  });
});
