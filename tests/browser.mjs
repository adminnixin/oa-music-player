import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve, extname } from "node:path";
import { chromium } from "playwright";
import { createServer as createViteServer } from "vite";

// Uses the installed Edge browser; set OA_BROWSER=chromium after `npx playwright install chromium` elsewhere.
const browser = await chromium.launch({ channel: process.env.OA_BROWSER ?? "msedge", headless: true });
const artifacts = resolve("artifacts/qa");
await mkdir(artifacts, { recursive: true });
const vite = await createViteServer({ server: { host: "127.0.0.1", port: 1422, strictPort: true } });
await vite.listen();
const base = "http://127.0.0.1:1422";
const results = [];
const errors = [];
const context = await browser.newContext({ viewport: { width: 1180, height: 780 } });
const blank = { id: "tone", path: "C:/fixtures/tone.wav", title: "Tone", artist: "Artist", album: "Album", albumArtist: "Artist",
  trackNo: 1, discNo: 1, year: null, genre: null, duration: 60, sampleRate: 48000, bitDepth: 16, channels: 2,
  format: "WAV", bitrate: null, start: 0, end: null, cue: null, hasCover: false };
const dsp = { order: ["eq", "crossfeed", "width", "limiter"], eqEnabled: false, preampDb: 0,
  bands: [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000].map((freq) => ({ kind: "peak", freq, gain: 0, q: 1.41, enabled: true })),
  crossfeedEnabled: false, crossfeedLevelDb: -6, crossfeedCutoff: 700, widthEnabled: false, width: 1,
  limiterEnabled: false, limiterThresholdDb: -0.3, limiterReleaseMs: 80 };
const server = {
  library: { revision: 0, folders: [], tracks: Array.from({ length: 120 }, (_, i) => ({ ...blank, id: `tone-${i}`, title: `Tone ${i + 1}` })) },
  playlists: { revision: 0, playlists: [] },
  snap: { state: "stopped", queue: [], queueRevision: 0, currentQid: null, shuffle: false, repeat: "off", volume: 0.8, speed: 1,
    crossfade: 0, crossfadeSkipSameAlbum: true, output: { device: "Fixture", sampleRate: 48000, channels: 2, exclusive: false, format: "F32" },
    outputConfig: { device: null, exclusive: false, rateLock: true }, sourceRate: null, resampling: false, bitPerfect: false, dsp, dspRevision: 0, error: null, revision: 0 },
  failPlaylist: false, failDsp: false, plays: [],
};
const clone = (v) => structuredClone(v);
const broadcast = (event, payload) => {
  const saved = clone(payload);
  // The real backend emits independent events; delivery and command response can race.
  setTimeout(() => {
    for (const page of context.pages()) page.evaluate(({ event, payload }) => window.qa?.emit(event, payload), { event, payload: saved }).catch(() => {});
  }, 0);
};
await context.exposeBinding("qaInvoke", async (_source, command, args) => {
  switch (command) {
    case "library_get": return clone(server.library);
    case "playlists_get": return clone(server.playlists);
    case "player_state": return clone(server.snap);
    case "get_lyrics": return null;
    case "output_devices": return [];
    case "plugin:app|version": return "0.1.0";
    case "dsp_patch": {
      if (server.failDsp) { server.failDsp = false; throw { code: "operation_failed", detail: "fixture rejection" }; }
      server.snap.dsp = { ...server.snap.dsp, ...args.patch };
      server.snap.dspRevision++; server.snap.revision++;
      broadcast("player://state", server.snap);
      return { dsp: clone(server.snap.dsp), dspRevision: server.snap.dspRevision };
    }
    case "playlists_edit": {
      if (server.failPlaylist) { server.failPlaylist = false; throw { code: "save_failed", detail: "fixture disk failure" }; }
      const edit = args.edit;
      const list = server.playlists.playlists;
      let p = list.find((p) => p.id === edit.id);
      if (edit.kind === "create" && !p) {
        p = { id: edit.id, name: edit.name, tracks: [], entryIds: [] }; list.push(p);
      }
      if ((edit.kind === "create" || edit.kind === "addTracks") && p) {
        for (const entry of edit.entries) if (!p.entryIds.includes(entry.id)) { p.entryIds.push(entry.id); p.tracks.push(entry.track); }
      } else if (edit.kind === "rename" && p) p.name = edit.name;
      else if (edit.kind === "delete") server.playlists.playlists = list.filter((p) => p.id !== edit.id);
      else if (edit.kind === "removeTrack" && p) {
        const i = p.entryIds.indexOf(edit.entryId); if (i >= 0) { p.entryIds.splice(i, 1); p.tracks.splice(i, 1); }
      } else if (edit.kind === "moveTrack" && p) {
        const from = p.entryIds.indexOf(edit.entryId);
        const [track] = p.tracks.splice(from, 1); p.entryIds.splice(from, 1);
        const to = edit.beforeEntryId === null ? p.tracks.length : p.entryIds.indexOf(edit.beforeEntryId);
        p.tracks.splice(to, 0, track); p.entryIds.splice(to, 0, edit.entryId);
      }
      server.playlists.revision++; broadcast("playlists://changed", server.playlists);
      return clone(server.playlists);
    }
    case "player_play_tracks": server.plays.push(clone(args)); return;
    default: return null;
  }
});
await context.addInitScript(() => {
  localStorage.setItem("oa.lang", "en");
  // Exercise the fallback used by older WebView2 versions, including padded panels.
  const supports = CSS.supports.bind(CSS);
  CSS.supports = (...args) => String(args[0]).includes("corner-shape") ? false : supports(...args);
});
await context.route("http://art.localhost/**", (route) => route.fulfill({
  status: 200, contentType: "image/png", body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6bdkAAAAASUVORK5CYII=", "base64"),
}));
async function pageAt(suffix = "") {
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (msg) => { if (msg.type() === "error" && /same key|uncaught|maximum update depth/i.test(msg.text())) errors.push(msg.text()); });
  await page.goto(`${base}/tests/fixture.html${suffix}`);
  await page.waitForFunction(() => !!window.qa?.usePlayer.getState().snap);
  return page;
}
async function check(name, run) {
  await run(); results.push({ name, passed: true }); console.log(`PASS ${name}`);
}
let production;
try {
  const main = await pageAt();
  const detached = await pageAt("?panel=library");
  let playlistId;
  await check("two ordinary windows keep both playlist creations and later edits", async () => {
    const ids = await Promise.all([
      main.evaluate(() => window.qa.usePlayer.getState().createPlaylist("Window A")),
      detached.evaluate(() => window.qa.usePlayer.getState().createPlaylist("Window B")),
    ]); playlistId = ids[0];
    for (const page of [main, detached]) await page.waitForFunction(() => window.qa.usePlayer.getState().playlists.length === 2);
    await Promise.all([
      main.evaluate((id) => window.qa.usePlayer.getState().renamePlaylist(id, "Renamed"), playlistId),
      detached.evaluate(({ id, track }) => window.qa.usePlayer.getState().addToPlaylist(id, [track, track]), { id: playlistId, track: blank }),
    ]);
    for (const page of [main, detached]) await page.waitForFunction((id) => {
      const p = window.qa.usePlayer.getState().playlists.find((p) => p.id === id);
      return p?.name === "Renamed" && p.tracks.length === 2;
    }, playlistId);
  });
  await check("duplicate songs can be selected, filtered and removed independently by keyboard", async () => {
    await detached.getByRole("button", { name: /Renamed/ }).click();
    const rows = detached.getByRole("option"); await rows.first().waitFor();
    assert.equal(await rows.count(), 2);
    await rows.first().click();
    assert.equal(await rows.first().getAttribute("aria-selected"), "true");
    assert.equal(await rows.nth(1).getAttribute("aria-selected"), "false");
    await detached.getByRole("textbox").fill("Tone");
    await rows.nth(1).focus(); await detached.keyboard.press("Space");
    assert.equal(await rows.first().getAttribute("aria-selected"), "false");
    assert.equal(await rows.nth(1).getAttribute("aria-selected"), "true");
    const before = server.playlists.playlists.find((p) => p.id === playlistId).entryIds[0];
    await detached.keyboard.press("Shift+F10");
    await detached.getByRole("menuitem", { name: "Remove from playlist" }).click();
    await detached.waitForFunction((id) => window.qa.usePlayer.getState().playlists.find((p) => p.id === id)?.tracks.length === 1, playlistId);
    assert.equal(server.playlists.playlists.find((p) => p.id === playlistId).entryIds[0], before);
    await rows.first().focus(); await detached.keyboard.press("Enter");
    await detached.waitForTimeout(50); assert.equal(server.plays.at(-1)?.tracks.length, 1);
  });
  await check("stale playlist events cannot roll back confirmed edits", async () => {
    const count = await main.evaluate(() => window.qa.usePlayer.getState().playlists.length);
    await main.evaluate(() => window.qa.emit("playlists://changed", { revision: 0, playlists: [] }));
    assert.equal(await main.evaluate(() => window.qa.usePlayer.getState().playlists.length), count);
  });
  await check("a rejected playlist save leaves the UI confirmed state intact", async () => {
    server.failPlaylist = true;
    await main.evaluate((id) => window.qa.usePlayer.getState().renamePlaylist(id, "Must not appear"), playlistId);
    await main.waitForFunction(() => window.qa.usePlayer.getState().notice?.text.includes("fixture disk failure"));
    assert.equal(await main.evaluate((id) => window.qa.usePlayer.getState().playlists.find((p) => p.id === id).name, playlistId), "Renamed");
  });
  await check("EQ and DSP updates from two windows merge and failed patches roll back", async () => {
    await Promise.all([
      main.evaluate(() => window.qa.usePlayer.getState().updateDsp({ crossfeedEnabled: true })),
      detached.evaluate(() => window.qa.usePlayer.getState().updateDsp({ preampDb: -3 })),
    ]);
    for (const page of [main, detached]) await page.waitForFunction(() => {
      const s = window.qa.usePlayer.getState(); return !s.dspPending.length && s.dsp.crossfeedEnabled && s.dsp.preampDb === -3;
    });
    server.failDsp = true;
    await main.evaluate(() => window.qa.usePlayer.getState().updateDsp({ preampDb: -9 }));
    await main.waitForFunction(() => !window.qa.usePlayer.getState().dspPending.length);
    assert.equal(await main.evaluate(() => window.qa.usePlayer.getState().dsp.preampDb), -3);
  });
  await check("virtual library follows viewport growth and keyboard navigation", async () => {
    await detached.getByRole("textbox").fill("");
    await detached.getByRole("button", { name: /^Library/ }).click();
    await detached.setViewportSize({ width: 720, height: 360 });
    await detached.waitForTimeout(120);
    const before = await detached.getByRole("option").count();
    await detached.setViewportSize({ width: 720, height: 900 });
    await detached.waitForTimeout(120);
    assert.ok(await detached.getByRole("option").count() > before);
    await detached.getByRole("option").first().focus(); await detached.keyboard.press("End");
    await detached.waitForFunction(() => document.activeElement?.getAttribute("data-row-index") === "119");
    await detached.keyboard.press("Home");
    await detached.waitForFunction(() => document.activeElement?.getAttribute("data-row-index") === "0");
    await detached.screenshot({ path: resolve(artifacts, "library.png") });
  });
  await check("EQ plot follows actual panel size at normal and narrow widths", async () => {
    await detached.goto(`${base}/tests/fixture.html?panel=eq`);
    await detached.waitForFunction(() => !!window.qa?.usePlayer.getState().dsp);
    const widths = [];
    for (const width of [720, 420, 280]) {
      await detached.setViewportSize({ width, height: 420 });
      await detached.waitForTimeout(150);
      const size = await detached.locator("svg.absolute.inset-0").evaluate((svg) => ({ w: Number(svg.getAttribute("width")), parent: svg.parentElement.clientWidth }));
      assert.ok(Math.abs(size.w - size.parent) <= 1, JSON.stringify(size)); widths.push(size.w);
    }
    assert.ok(widths[0] > widths[1] && widths[1] > widths[2]);
    await detached.screenshot({ path: resolve(artifacts, "eq-narrow.png") });
  });
  await check("appearance/about/confirm dialogs contain focus and restore their opener", async () => {
    await main.evaluate(() => window.qa.usePlayer.getState().dismissNotice());
    const title = await main.evaluate(() => window.qa.i18n.t("title.transparency"));
    const opener = main.getByTitle(title, { exact: true });
    await main.evaluate(() => { window.qa.focusTrail = []; document.addEventListener("focusin", (e) => window.qa.focusTrail.push(e.target.outerHTML.slice(0, 300))); });
    await opener.focus(); await opener.click();
    let dialog = main.getByRole("dialog"); await dialog.waitFor();
    assert.ok(await dialog.evaluate((el) => el.contains(document.activeElement)));
    for (let i = 0; i < 20; i++) await main.keyboard.press("Tab");
    assert.ok(await dialog.evaluate((el) => el.contains(document.activeElement)));
    await main.keyboard.press("Escape"); await dialog.waitFor({ state: "hidden" });
    assert.ok(await opener.evaluate((el) => el === document.activeElement), await main.evaluate(() => JSON.stringify({ active: document.activeElement.outerHTML.slice(0, 300), trail: window.qa.focusTrail })));
    await main.evaluate(() => window.qa.usePlayer.getState().set({ aboutOpen: true }));
    dialog = main.getByRole("dialog"); await dialog.waitFor();
    await main.keyboard.press("Shift+Tab");
    assert.ok(await dialog.evaluate((el) => el.contains(document.activeElement)));
    await main.waitForTimeout(450);
    await main.screenshot({ path: resolve(artifacts, "about.png") });
    const clip = await dialog.evaluate((el) => ({ clip: el.style.clipPath, w: el.offsetWidth, h: el.offsetHeight }));
    assert.ok(clip.clip.includes(String(clip.w)) && clip.clip.includes(String(clip.h)), JSON.stringify(clip));
    await main.keyboard.press("Escape"); await dialog.waitFor({ state: "hidden" });
    await main.evaluate(() => { window.qa.confirmDialog({ title: "Confirm fixture" }).then((answer) => { window.qa.answer = answer; }); });
    dialog = main.getByRole("dialog"); await dialog.waitFor();
    await main.keyboard.press("Escape"); await dialog.waitFor({ state: "hidden" });
    assert.equal(await main.evaluate(() => window.qa.answer), false);
    assert.ok(await opener.evaluate((el) => el === document.activeElement), await main.evaluate(() => JSON.stringify({ active: document.activeElement.outerHTML.slice(0, 300), trail: window.qa.focusTrail })));
    const brand = main.locator('button[aria-haspopup="menu"]');
    await brand.focus(); await brand.press("Enter");
    await main.getByRole("menu").waitFor();
    assert.ok(await main.getByRole("menu").evaluate((el) => el.contains(document.activeElement)));
    await main.getByRole("menuitem", { name: /About/ }).click();
    await main.getByRole("dialog").waitFor(); await main.keyboard.press("Escape");
    await main.getByRole("dialog").waitFor({ state: "hidden" });
    assert.ok(await brand.evaluate((el) => el === document.activeElement));
  });
  await check("Chinese backend notices are localized", async () => {
    await main.evaluate(async () => { await window.qa.i18n.changeLanguage("zh"); });
    server.snap.error = { code: "device_disconnected", detail: "" }; server.snap.revision++;
    await main.evaluate((snap) => window.qa.emit("player://state", snap), server.snap);
    await main.waitForFunction(() => window.qa.usePlayer.getState().notice?.text.includes("音频设备已断开"));
  });
  await check("the main player remains usable at its 420 by 560 minimum size", async () => {
    await main.setViewportSize({ width: 420, height: 560 });
    await main.evaluate(() => window.qa.usePlayer.getState().dismissNotice());
    await main.waitForTimeout(400);
    assert.ok(await main.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const title = await main.evaluate(() => window.qa.i18n.t("common.play"));
    const bounds = await main.getByTitle(title, { exact: true }).first().boundingBox();
    assert.ok(bounds && bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= 420 && bounds.y + bounds.height <= 560);
    await main.screenshot({ path: resolve(artifacts, "main-minimum.png") });
  });
  await check("production CSP allows the UI and blocks injected inline scripts", async () => {
    const cfg = JSON.parse(await readFile("src-tauri/tauri.conf.json", "utf8"));
    production = createServer(async (request, response) => {
      const url = new URL(request.url, "http://127.0.0.1");
      const path = resolve("dist", `.${url.pathname === "/" ? "/index.html" : url.pathname}`);
      if (!path.startsWith(resolve("dist"))) { response.writeHead(403).end(); return; }
      try {
        const bytes = await readFile(path);
        response.writeHead(200, { "Content-Type": ({ ".html": "text/html", ".js": "text/javascript", ".css": "text/css" })[extname(path)] ?? "application/octet-stream",
          "Content-Security-Policy": cfg.app.security.csp }); response.end(bytes);
      } catch { response.writeHead(404).end(); }
    });
    await new Promise((r) => production.listen(1423, "127.0.0.1", r));
    const page = await context.newPage();
    await page.goto("http://127.0.0.1:1423/");
    await page.getByRole("button", { name: "Listen", exact: true }).waitFor();
    await page.evaluate(() => {
      window.cspViolations = [];
      document.addEventListener("securitypolicyviolation", (e) => window.cspViolations.push(e.violatedDirective));
      const script = document.createElement("script"); script.textContent = "window.unapprovedScriptRan = true"; document.body.append(script);
    });
    await page.waitForFunction(() => window.cspViolations.length > 0);
    assert.equal(await page.evaluate(() => window.unapprovedScriptRan), undefined);
    await page.close();
  });
  assert.deepEqual(errors, [], "no runtime errors or duplicate React keys");
  console.log(`${results.length} UI regressions passed`);
} catch (error) {
  results.push({ name: "failure", passed: false, error: String(error) });
  for (const [i, page] of context.pages().entries()) await page.screenshot({ path: resolve(artifacts, `failure-${i}.png`) }).catch(() => {});
  throw error;
} finally {
  await writeFile(resolve(artifacts, "browser-results.json"), JSON.stringify({ results, errors, boundary: "Real frontend and mocked IPC; no native DAC or hardware latency validation." }, null, 2));
  await context.close(); await browser.close(); await vite.close();
  if (production) await new Promise((r) => production.close(r));
}
