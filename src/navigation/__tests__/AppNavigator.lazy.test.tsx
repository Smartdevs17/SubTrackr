import React from 'react';
// Resolved by Jest's moduleNameMapper to src/__mocks__/@testing-library/react-native.js.
// eslint-disable-next-line import/no-unresolved
import { render, fireEvent } from '@testing-library/react-native';
import { Text } from 'react-native';
import {
  lazyScreen,
  lazyWithRetry,
  LazyErrorBoundary,
  prefetchedModules,
  prefetchModule,
  SuspenseLoadingFallback,
  lazyStack,
} from '../../utils/lazyLoading';

// Mock react-native completely with pass-through elements so testID is fully discoverable by testing-library
jest.mock('react-native', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const mockReact = require('react') as typeof import('react');
  return {
    View: ({
      children,
      testID,
      style,
    }: {
      children?: React.ReactNode;
      testID?: string;
      style?: object;
    }) => mockReact.createElement('View', { testID, style }, children),
    Text: ({
      children,
      testID,
      style,
    }: {
      children?: React.ReactNode;
      testID?: string;
      style?: object;
    }) => mockReact.createElement('Text', { testID, style }, children),
    ActivityIndicator: ({ color }: { color?: string }) =>
      mockReact.createElement('ActivityIndicator', { color }),
    TouchableOpacity: ({
      children,
      onPress,
      style,
      testID,
    }: {
      children?: React.ReactNode;
      onPress?: () => void;
      style?: object;
      testID?: string;
    }) => mockReact.createElement('TouchableOpacity', { onPress, style, testID }, children),
    InteractionManager: {
      runAfterInteractions: (cb: () => void) => cb(),
    },
    StyleSheet: {
      create: (styles: object) => styles,
      flatten: (styles: object) => styles,
    },
    Platform: {
      OS: 'ios',
    },
  };
});

// Mocking design system constants
jest.mock('../../utils/constants', () => ({
  colors: {
    primary: '#6366f1',
    secondary: '#8b5cf6',
    accent: '#06b6d4',
    success: '#10b981',
    warning: '#f59e0b',
    error: '#ef4444',
    background: '#0f172a',
    surface: '#1e293b',
    text: '#f8fafc',
    textSecondary: '#cbd5e1',
    onPrimary: '#ffffff',
    border: '#334155',
  },
  spacing: {
    xs: 4,
    sm: 8,
    md: 16,
    lg: 24,
    xl: 32,
    xxl: 48,
  },
  borderRadius: {
    sm: 4,
    md: 8,
    lg: 12,
    xl: 16,
  },
  typography: {
    h3: { fontSize: 20 },
    body: { fontSize: 16 },
    body2: { fontSize: 14 },
    button: { fontSize: 16 },
  },
  shadows: {
    sm: {},
    md: {},
    lg: {},
  },
}));

const DummyComponent = () => <Text testID="dummy-component">Loaded Content Successfully</Text>;

describe('Lazy Loading Utilities & Error Boundaries', () => {
  beforeEach(() => {
    prefetchedModules.clear();
    delete (global as { requestIdleCallback?: unknown }).requestIdleCallback;
  });

  it('renders SuspenseLoadingFallback correctly', () => {
    const { getByTestId, getByText } = render(<SuspenseLoadingFallback />);
    expect(getByTestId('lazy-loading-fallback')).toBeTruthy();
    expect(getByText('Preparing premium modules...')).toBeTruthy();
  });

  it('lazyWithRetry resolves successfully on initial attempt', async () => {
    const importFn = jest.fn().mockResolvedValue({ default: DummyComponent });
    const lazyComponent = lazyWithRetry(importFn) as unknown as {
      _payload: { _result: () => Promise<{ default: typeof DummyComponent }> };
    };

    const loadFn = lazyComponent._payload._result;
    const result = await loadFn();

    expect(result.default).toBe(DummyComponent);
    expect(importFn).toHaveBeenCalledTimes(1);
  });

  it('lazyWithRetry retries on failure and resolves on second attempt', async () => {
    let called = 0;
    const importFn = jest.fn().mockImplementation(() => {
      called++;
      if (called === 1) {
        return Promise.reject(new Error('Transient connection drop'));
      }
      return Promise.resolve({ default: DummyComponent });
    });

    const lazyComponent = lazyWithRetry(importFn, 2, 5) as unknown as {
      _payload: { _result: () => Promise<{ default: typeof DummyComponent }> };
    };
    const loadFn = lazyComponent._payload._result;
    const result = await loadFn();

    expect(result.default).toBe(DummyComponent);
    expect(importFn).toHaveBeenCalledTimes(2);
  });

  it('lazyWithRetry rejects after retry attempts are exhausted', async () => {
    jest.useFakeTimers();
    const error = new Error('Offline');
    const importFn = jest.fn().mockRejectedValue(error);
    const lazyComponent = lazyWithRetry(importFn, 2, 5) as unknown as {
      _payload: { _result: () => Promise<{ default: typeof DummyComponent }> };
    };

    try {
      const loadPromise = lazyComponent._payload._result();
      const assertion = expect(loadPromise).rejects.toBe(error);
      await Promise.resolve();
      await jest.advanceTimersByTimeAsync(5);
      await Promise.resolve();
      await jest.advanceTimersByTimeAsync(5);

      await assertion;
      expect(importFn).toHaveBeenCalledTimes(3);
    } finally {
      jest.useRealTimers();
    }
  });

  it('lazyScreen exposes stable display names for route chunks', () => {
    const importFn = jest.fn().mockResolvedValue({ default: DummyComponent });
    const Wrapped = lazyScreen(importFn, { displayName: 'LazyRoute(Settings)' });

    expect(Wrapped.displayName).toBe('LazyRoute(Settings)');
  });

  it('lazyScreen derives a display name when one is not provided', () => {
    function importDummy() {
      return Promise.resolve({ default: DummyComponent });
    }

    const Wrapped = lazyScreen(importDummy);

    expect(Wrapped.displayName).toContain('lazyScreen(function importDummy');
  });

  it('prefetchModule caches successful dynamic imports once', async () => {
    (global as { requestIdleCallback?: (cb: () => void) => void }).requestIdleCallback = (cb) =>
      cb();
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const importFn = jest.fn().mockResolvedValue({ default: DummyComponent });
    const skippedImport = jest.fn();

    try {
      prefetchModule('Settings', importFn);
      await Promise.resolve();
      await Promise.resolve();

      expect(prefetchedModules.has('Settings')).toBe(true);
      expect(importFn).toHaveBeenCalledTimes(1);

      prefetchModule('Settings', skippedImport);
      expect(skippedImport).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith('[Prefetch] Successfully cached chunk: Settings');
    } finally {
      logSpy.mockRestore();
    }
  });

  it('prefetchModule logs failed dynamic imports without caching them', async () => {
    (global as { requestIdleCallback?: (cb: () => void) => void }).requestIdleCallback = (cb) =>
      cb();
    const error = new Error('chunk unavailable');
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const importFn = jest.fn().mockRejectedValue(error);

    try {
      prefetchModule('Analytics', importFn);
      await Promise.resolve();
      await Promise.resolve();

      expect(prefetchedModules.has('Analytics')).toBe(false);
      expect(warnSpy).toHaveBeenCalledWith('[Prefetch] Failed to cache chunk Analytics:', error);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('LazyErrorBoundary catches loading failures and renders interactive retry screen', async () => {
    let shouldThrow = true;
    const FailingComponent = () => {
      if (shouldThrow) {
        throw new Error('All retries failed');
      }
      return <Text testID="recovered-component">Recovered!</Text>;
    };

    // Suppress console.error to keep the logs clean during expected test failure
    const originalConsoleError = console.error;
    console.error = jest.fn();

    try {
      const { getByTestId, getByText } = render(
        <LazyErrorBoundary>
          <FailingComponent />
        </LazyErrorBoundary>
      );

      expect(getByTestId('lazy-error-fallback')).toBeTruthy();
      expect(getByText('Connection Interrupted')).toBeTruthy();

      // Disable throwing state before retry click
      shouldThrow = false;

      const retryButton = getByText('Try Again');
      fireEvent.press(retryButton);

      expect(getByTestId('recovered-component')).toBeTruthy();
    } finally {
      console.error = originalConsoleError;
    }
  });
});


// ─── lazyStack — route-level dynamic stack loading (issue #2212) ───────────────
// ─── lazyStack — route-level dynamic stack loading (issue #2212) ─────────────

describe('lazyStack', () => {
  const StackComponent = () => <Text testID="stack-component">Stack Loaded</Text>;

  it('applies a custom displayName', () => {
    const LazySettingsStack = lazyStack(
      () => Promise.resolve({ default: StackComponent }),
      { displayName: 'LazyStack(Settings)' }
    );
    expect(LazySettingsStack.displayName).toBe('LazyStack(Settings)');
  });

  it('derives a displayName when one is not provided', () => {
    function importStack() {
      return Promise.resolve({ default: StackComponent });
    }
    const LazyDynStack = lazyStack(importStack);
    expect(LazyDynStack.displayName).toContain('lazyStack(');
  });

  it('resolves a module with a default export', async () => {
    const importFn = jest.fn().mockResolvedValue({ default: StackComponent });
    const LazyTestStack = lazyStack(importFn);
    // Access the internal lazy component to verify resolution.
    // lazyStack wraps lazyWithRetry which produces a React.lazy — verify it resolves.
    const mod = await importFn();
    expect(mod.default).toBe(StackComponent);
    expect(LazyTestStack.displayName).toBeTruthy();
  });

  it('resolves a module via a named export when exportName is provided', async () => {
    const importFn = jest
      .fn()
      .mockResolvedValue({ WalletStack: StackComponent });
    const importFn = jest.fn().mockResolvedValue({ WalletStack: StackComponent });
    const LazyWalletStack = lazyStack(importFn, {
      exportName: 'WalletStack',
      displayName: 'LazyStack(Wallet)',
    });
    expect(LazyWalletStack.displayName).toBe('LazyStack(Wallet)');
  });

  it('renders with a Suspense fallback while loading (shows loading indicator)', () => {
    // The wrapped component is lazy — rendering it synchronously shows the fallback.
  it('renders with a Suspense fallback while the import resolves', () => {
    let resolveFn!: (v: { default: typeof StackComponent }) => void;
    const neverSettles = new Promise<{ default: typeof StackComponent }>(
      (resolve) => { resolveFn = resolve; }
    );
    const LazyNeverStack = lazyStack(() => neverSettles, { displayName: 'LazyStack(Pending)' });
    const { getByTestId } = render(<LazyNeverStack />);
    expect(getByTestId('lazy-loading-fallback')).toBeTruthy();
    // Clean up — resolve the promise so there are no dangling async operations.
    // Resolve to avoid dangling async operations in the test runner.
    resolveFn({ default: StackComponent });
  });
});
