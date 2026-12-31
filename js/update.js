// Keeps everyone on the same version. Browsers hold on to old copies of the files, and
// phones keep old pages open for days, but players on different versions cannot always
// play together. version.txt always holds the newest version: raise both numbers together.

export const VERSION = 4;

const TRIED_KEY = 'baku.updatedTo';
const WAIT_MS = 3000;

// Reloads the page with fresh files if a newer version has been published.
// Resolves to true if it is doing so, in which case the caller should stop.
export async function updateIfOutdated() {
  try {
    const newest = await withTimeout(fetch('version.txt', { cache: 'no-store' }).then((r) => (r.ok ? r.text() : '')));
    const version = Number(newest.trim());
    // Trying only once per version avoids reloading for ever if the new files are not out yet.
    if (!version || version === VERSION || sessionStorage.getItem(TRIED_KEY) === String(version)) return false;
    sessionStorage.setItem(TRIED_KEY, String(version));
    const files = performance.getEntriesByType('resource').map((entry) => entry.name)
      .filter((name) => name.startsWith(new URL('.', location.href).href) && !name.endsWith('version.txt'));
    const page = location.href.split('#')[0];
    await withTimeout(Promise.all([page, ...new Set(files)].map((file) => fetch(file, { cache: 'reload' }))), 10000);
    location.reload();
    return true;
  } catch {
    return false; // offline or blocked: carry on with what we have
  }
}

function withTimeout(promise, ms = WAIT_MS) {
  return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);
}

updateIfOutdated();
