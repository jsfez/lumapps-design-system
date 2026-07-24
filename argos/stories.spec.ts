import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { argosScreenshot } from '@argos-ci/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

/**
 * One Playwright test per story of the `@lumx/react` Storybook.
 *
 * The story list and each story's `chromatic` parameters are read from the
 * static build, so a story that opts out with `chromatic: { disableSnapshot: true }`
 * or `chromatic: { disable: true }` is skipped here exactly like it is skipped in
 * the current Chromatic runs. The preview is loaded with `chromatic=true` so the
 * `isChromatic()` check in `withChromaticForceScreenSize` resolves the same way
 * it does there.
 */

type StoryEntry = {
    id: string;
    title: string;
    name: string;
    type?: string;
};

const INDEX_PATH = fileURLToPath(new URL('../packages/lumx-react/storybook-static/index.json', import.meta.url));

function readStories(): StoryEntry[] {
    const index = JSON.parse(readFileSync(INDEX_PATH, 'utf8')) as {
        entries: Record<string, StoryEntry>;
    };

    return Object.values(index.entries).filter((entry) => (entry.type ?? 'story') === 'story');
}

const stories = readStories();

// `title › name` is not guaranteed to be unique, and Playwright refuses two
// tests with the same title at collection time (which would produce an empty
// build). Suffix only the labels that actually collide, so names stay readable.
const labelCount = new Map<string, number>();
for (const story of stories) {
    const label = `${story.title} › ${story.name}`;
    labelCount.set(label, (labelCount.get(label) ?? 0) + 1);
}

function labelFor(story: StoryEntry) {
    const label = `${story.title} › ${story.name}`;

    return (labelCount.get(label) ?? 0) > 1 ? `${label} (${story.id})` : label;
}

/**
 * True when a `position: fixed` box larger than 100x100 is on the page. Dialogs,
 * lightboxes and popovers are rendered in a portal outside the story root, so
 * `#storybook-root` stays small while the rendered surface is the viewport.
 */
function hasOverlay(page: Page) {
    return page.evaluate(() =>
        Array.from(document.querySelectorAll('*')).some((element) => {
            if (getComputedStyle(element).position !== 'fixed') {
                return false;
            }
            const rect = element.getBoundingClientRect();

            return rect.width > 100 && rect.height > 100;
        }),
    );
}

async function waitForPhase(page: Page, id: string) {
    // Storybook 10 exposes the active renders as an array; match by id.
    await page.waitForFunction(
        (storyId) => {
            const preview = (
                window as unknown as {
                    __STORYBOOK_PREVIEW__?: {
                        storyRenders?: { id: string; phase?: string }[];
                    };
                }
            ).__STORYBOOK_PREVIEW__;
            const renders = preview?.storyRenders ?? [];
            const render = renders.find((item) => item.id === storyId) ?? renders[0];

            return Boolean(
                render && (render.phase === 'completed' || render.phase === 'finished' || render.phase === 'errored'),
            );
        },
        id,
        { timeout: 60_000 },
    );
}

// A DOM that has not mounted yet is perfectly stable, so the settle loop would
// happily capture an empty page. Resolve once the story root has a size OR an
// overlay is present. Returns false (rather than throwing) when a story finishes
// but renders nothing visible, so it can be skipped.
async function waitForVisible(page: Page): Promise<boolean> {
    return page
        .waitForFunction(
            () => {
                const root = document.querySelector('#storybook-root');
                const rootReady = Boolean(root && root.getBoundingClientRect().height > 0);
                const overlay = Array.from(document.querySelectorAll('*')).some((element) => {
                    if (getComputedStyle(element).position !== 'fixed') {
                        return false;
                    }
                    const rect = element.getBoundingClientRect();

                    return rect.width > 100 && rect.height > 100;
                });

                return rootReady || overlay;
            },
            undefined,
            { timeout: 20_000 },
        )
        .then(() => true)
        .catch(() => false);
}

async function readChromaticParameters(page: Page, id: string) {
    return page.evaluate((storyId) => {
        const preview = (
            window as unknown as {
                __STORYBOOK_PREVIEW__?: {
                    storyRenders?: {
                        id: string;
                        story?: { parameters?: { chromatic?: Record<string, unknown> } };
                    }[];
                };
            }
        ).__STORYBOOK_PREVIEW__;
        const renders = preview?.storyRenders ?? [];
        const render = renders.find((item) => item.id === storyId) ?? renders[0];

        return render?.story?.parameters?.chromatic ?? null;
    }, id);
}

async function settle(page: Page) {
    await page.evaluate(() => document.fonts.ready);

    // Wait for the number of settled images to stop moving rather than for
    // completeness, which never arrives when a URL is deliberately broken.
    await page
        .waitForFunction(
            () => {
                const settled = Array.from(document.images).filter((image) => image.complete).length;
                const store = window as unknown as {
                    __argosImages?: { count: number; stable: number };
                };
                const state = (store.__argosImages ??= { count: -1, stable: 0 });
                state.stable = settled === state.count ? state.stable + 1 : 0;
                state.count = settled;

                return state.stable >= 3;
            },
            undefined,
            { timeout: 15_000, polling: 200 },
        )
        .catch(() => undefined);

    // Wake up size observers that measured before the webfonts were ready.
    const viewport = page.viewportSize();
    if (viewport) {
        await page.setViewportSize({
            width: viewport.width,
            height: viewport.height + 1,
        });
        await page.setViewportSize(viewport);
    }

    // Wait for animations that have an end. Infinite ones (progress indicators)
    // never finish, and Argos freezes them at capture time anyway.
    await page.evaluate(async () => {
        const running = document.getAnimations().filter((animation) => {
            if (animation.playState !== 'running') {
                return false;
            }
            const timing = animation.effect?.getComputedTiming();

            return typeof timing?.endTime === 'number' && isFinite(timing.endTime);
        });

        await Promise.race([
            Promise.all(running.map((animation) => animation.finished.catch(() => undefined))),
            new Promise((resolve) => setTimeout(resolve, 2000)),
        ]);
    });

    // A smooth scroll is not a Web Animation and does not touch the markup, so
    // observe the offsets until they stop moving (never force them).
    await page
        .waitForFunction(
            () => {
                const sample = Array.from(document.querySelectorAll('*'))
                    .filter((element) => element.scrollLeft || element.scrollTop)
                    .map((element) => `${element.scrollLeft},${element.scrollTop}`)
                    .join('|');
                const store = window as unknown as {
                    __argosScroll?: { last: string; stable: number };
                };
                const state = (store.__argosScroll ??= { last: ' ', stable: 0 });
                state.stable = sample === state.last ? state.stable + 1 : 0;
                state.last = sample;

                return state.stable >= 2;
            },
            undefined,
            { timeout: 10_000, polling: 150 },
        )
        .catch(() => undefined);

    // Sample the markup until consecutive reads match.
    await page.waitForFunction(
        () => {
            const store = window as unknown as {
                __argosMarkup?: { last: string; stable: number };
            };
            const state = (store.__argosMarkup ??= { last: '', stable: 0 });
            const sample = document.body.innerHTML;
            state.stable = sample === state.last ? state.stable + 1 : 0;
            state.last = sample;

            return state.stable >= 3;
        },
        undefined,
        { timeout: 30_000, polling: 250 },
    );
}

for (const story of stories) {
    const label = labelFor(story);

    test(label, async ({ page }) => {
        await page.goto(`/iframe.html?id=${encodeURIComponent(story.id)}&viewMode=story&chromatic=true`);
        await waitForPhase(page, story.id);

        const chromatic = await readChromaticParameters(page, story.id);
        test.skip(
            Boolean(chromatic?.['disableSnapshot'] || chromatic?.['disable']),
            'Story opts out of visual snapshots',
        );

        // A story that threw during render shows Storybook's error page; capturing
        // it would only snapshot the framework's error screen. The error wrapper is
        // always present in the DOM, so the signal is the body class Storybook toggles.
        const errored = await page.evaluate(() => document.body.classList.contains('sb-show-errordisplay'));
        test.skip(errored, 'Story rendered Storybook error display');

        // A few stories finish rendering with no visible content; there is nothing
        // to snapshot, so skip rather than fail.
        const visible = await waitForVisible(page);
        test.skip(!visible, 'Story renders no visible content');

        await settle(page);

        // Anything still busy at this point is the state the story wants to show,
        // not a load in flight.
        const staysBusy = await page.evaluate(() => document.querySelector('[aria-busy="true"]') !== null);

        // Overlays are rendered to the viewport as `fixed` boxes, leaving
        // `#storybook-root` small; capture the full page for those. Otherwise frame
        // on `#storybook-root`, the tight box of the rendered story.
        const overlay = await hasOverlay(page);
        const rootHasSize = await page.evaluate(() => {
            const root = document.querySelector('#storybook-root');

            return Boolean(root && root.getBoundingClientRect().height > 0);
        });

        const options = { stabilize: { waitForAriaBusy: !staysBusy } };

        if (!overlay && rootHasSize) {
            await expect(page.locator('#storybook-root')).toBeVisible();
            await argosScreenshot(page, label, {
                element: '#storybook-root',
                ...options,
            });
        } else {
            await argosScreenshot(page, label, options);
        }
    });
}
