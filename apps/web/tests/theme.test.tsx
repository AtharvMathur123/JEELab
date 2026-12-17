import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { DiagramSvg } from '../src/components/MathText';
import { THEME_STORAGE_KEY } from '../src/lib/theme';

function mockMatchMedia(prefersDark: boolean) {
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: query === '(prefers-color-scheme: dark)' ? prefersDark : false,
      media: query,
      onchange: null,
      addEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) => {
        listeners.add(cb);
      },
      removeEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) => {
        listeners.delete(cb);
      },
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
  return listeners;
}

function renderApp() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/']}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('Dark Mode Theme Support & Diagram Surface', () => {
  beforeEach(() => {
    window.localStorage.removeItem(THEME_STORAGE_KEY);
    document.documentElement.classList.remove('dark');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ status: 'ok', service: 'jeelab-api', database: 'up', latency_ms: 1 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );
  });

  afterEach(() => {
    window.localStorage.removeItem(THEME_STORAGE_KEY);
    document.documentElement.classList.remove('dark');
    vi.unstubAllGlobals();
  });

  it('defaults to system prefers-color-scheme: dark on first visit when localStorage is empty', () => {
    mockMatchMedia(true);
    renderApp();

    expect(document.documentElement.classList.contains('dark')).toBe(true);
    const toggleBtn = screen.getByRole('button', { name: 'Switch to light mode' });
    expect(toggleBtn).toHaveAttribute('aria-pressed', 'true');
  });

  it('toggles documentElement.dark class and persists jeelab-theme in localStorage', () => {
    mockMatchMedia(false);
    renderApp();

    expect(document.documentElement.classList.contains('dark')).toBe(false);
    const toDarkBtn = screen.getByRole('button', { name: 'Switch to dark mode' });
    expect(toDarkBtn).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(toDarkBtn);

    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    const toLightBtn = screen.getByRole('button', { name: 'Switch to light mode' });
    expect(toLightBtn).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(toLightBtn);

    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');
  });

  it('honors persisted light theme even if system prefers dark, and syncs across storage events', async () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, 'light');
    mockMatchMedia(true);
    renderApp();

    expect(document.documentElement.classList.contains('dark')).toBe(false);

    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', { key: THEME_STORAGE_KEY, newValue: 'dark' }),
      );
    });

    await waitFor(() => {
      expect(document.documentElement.classList.contains('dark')).toBe(true);
    });
  });

  it('wraps SVG diagrams on a low-glare paper surface in dark mode without CSS invert', () => {
    const { container } = render(
      <DiagramSvg
        markup='<svg viewBox="0 0 100 60" xmlns="http://www.w3.org/2000/svg"><circle cx="40" cy="30" r="10" stroke="#111827" /></svg>'
        alt="Physics wedge schematic"
      />,
    );

    const figure = container.querySelector('figure');
    expect(figure).not.toBeNull();
    expect(figure?.className).toContain('dark:bg-slate-100');
    expect(figure?.className).toContain('dark:border-slate-700');
    expect(figure?.className).toContain('dark:shadow-inner');
    expect(figure?.className).not.toContain('invert');
  });
});
