import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';

/**
 * Argos visual testing on the `@lumx/react` Storybook.
 *
 * The captured surface is the static build produced by `build:storybook`, which
 * is the very artifact `packages/lumx-react/chromatic.config.json` points at
 * today, so the stories reviewed here are the ones the Chromatic run already
 * looks at.
 */
const PORT = Number(process.env['ARGOS_PORT'] ?? 6104);
const STATIC_DIR = fileURLToPath(new URL('../packages/lumx-react/storybook-static', import.meta.url));

const isCI = Boolean(process.env['CI']);

export default defineConfig({
    testDir: fileURLToPath(new URL('.', import.meta.url)),
    fullyParallel: true,
    forbidOnly: isCI,
    workers: isCI ? 2 : undefined,
    timeout: 90_000,
    expect: { timeout: 15_000 },
    reporter: isCI ? [['list'], ['@argos-ci/playwright/reporter', { uploadToArgos: true }]] : [['list']],
    use: {
        ...devices['Desktop Chrome'],
        baseURL: `http://localhost:${PORT}`,
        viewport: { width: 1280, height: 800 },
        colorScheme: 'light',
        // Text antialiasing is subpixel by default on some platforms, which
        // makes screenshots depend on the host. Only matters on CI.
        launchOptions: {
            args: ['--disable-lcd-text', '--font-render-hinting=none'],
        },
    },
    webServer: {
        // A static server that keeps the exact path: `serve` and friends turn
        // `/iframe.html` into a redirect, and Storybook then never boots.
        command: `python3 -m http.server ${PORT} --directory ${STATIC_DIR}`,
        url: `http://localhost:${PORT}/iframe.html`,
        reuseExistingServer: !isCI,
        timeout: 120_000,
    },
});
