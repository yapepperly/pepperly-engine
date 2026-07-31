/**
 * Workaround for tsx/esbuild `keepNames`.
 *
 * tsx runs the engine through esbuild with keepNames:true (not configurable), which
 * wraps named functions/classes with a `__name(fn, "name")` helper. When Playwright
 * serializes a callback for page.evaluate(), any inner named function in the body
 * carries that `__name(...)` call into the browser — where the helper is undefined,
 * throwing `ReferenceError: __name is not defined`.
 *
 * Defining `__name` in the page fixes every evaluate at once. We inject it as a raw
 * string via addInitScript({content}) so the shim itself is never esbuild-transformed.
 */
import type { BrowserContext, Page } from 'playwright';

const SHIM = 'if(!globalThis.__name){globalThis.__name=function(t){return t}}';

/**
 * Install the __name shim. On a context it applies to every page + navigation; on
 * a page, to that page's future documents. Call right after creating/acquiring the
 * context (or page) and before any navigation/evaluate.
 */
export async function installNameShim(target: BrowserContext | Page): Promise<void> {
  await target.addInitScript({ content: SHIM });
}
