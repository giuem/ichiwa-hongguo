import assert from "node:assert/strict";
import test from "node:test";

import "./net.js";

import { installHost } from "./host.js";
import * as plugin from "../index.js";
import { announceSeasons, CALENDAR_PARALLEL, seasonsOf, startCalendar } from "../src/seasons.js";

function mockResponse(body, { setCookies = [] } = {}) {
  const bytes = Buffer.from(JSON.stringify(body), "utf8");
  return {
    status: 200,
    headers: {
      getSetCookie: () => setCookies,
      get: (name) => (name.toLowerCase() === "set-cookie" ? setCookies.join(", ") || null : null),
    },
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const DAYS = ["20261120", "20261121", "20261122", "20261123", "20261124", "20261125", "20261126", "20261127"];

function quietLogs() {
  const orig = console.log;
  console.log = () => {};
  return () => {
    console.log = orig;
  };
}

test("announceSeasons reads at most four calendar days at once", async () => {
  installHost();
  const seasons = seasonsOf([
    { seriesId: "100", title: "剧 第一季", index: 1, episodeCount: 60 },
    { seriesId: "200", title: "剧 第二季", index: 2, episodeCount: 60 },
  ]);
  let inFlight = 0;
  let maxInFlight = 0;
  const client = {
    async newReleases({ date }) {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await delay(date ? 40 : 1);
        const items =
          date === "20261120" ? [{ seriesId: "200", title: "剧 第二季", online: true, publishAt: 1795132800 }] : [];
        return { date: date || "20261127", dates: DAYS, items, hasMore: false, cursor: "" };
      } finally {
        inFlight--;
      }
    },
  };
  const out = await announceSeasons(client, seasons, { budgetMs: 1000 });
  assert.equal(CALENDAR_PARALLEL, 4);
  assert.equal(maxInFlight, 4, `read ${maxInFlight} days at once`);
  assert.equal(out[1].note, "11月20日上新");
});

test("media reads the details and the season list at once and caches the list but not the notes", async () => {
  installHost();
  const restoreLogs = quietLogs();
  const counts = { detail: 0, plan: 0, calendar: 0 };
  let detailDone = 0;
  let planStarted = 0;
  let calendarStarted = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.includes("/service/2/device_register/")) {
      return mockResponse(
        { device_id_str: "7123456789012345678", install_id_str: "7123456789012345679", new_user: 1 },
        { setCookies: ["ttreq=1$mock; Path=/"] }
      );
    }
    if (u.pathname.includes("/novel/player/video_detail/v1/")) {
      counts.detail++;
      // Long enough that the list and the calendar, which wait for the
      // device this call registers, are asked for first even under load.
      await delay(600);
      detailDone = Date.now();
      return mockResponse({
        code: 0,
        data: {
          video_data: {
            series_id_str: "7100000000000001",
            series_title: "家里家外 第一季",
            episode_cnt: 1,
            is_multi_season: true,
            season_index: 1,
            video_list: [{ vid: "7100000000001001", vid_index: 1, duration: 90, vertical: true }],
          },
        },
      });
    }
    if (u.pathname.includes("/reading/bookapi/plan/v1/")) {
      counts.plan++;
      planStarted = Date.now();
      await delay(100);
      return mockResponse({
        code: 0,
        data: [
          {
            show_type: 547,
            video_data: [
              { series_id: "7100000000000001", title: "家里家外 第一季", season_index: 1, episode_cnt: 60 },
              {
                series_id: "7100000000000002",
                title: "家里家外2",
                season_index: 2,
                cover: "https://p3-reading-sign.fqnovelpic.com/s2.jpg",
                episode_cnt: 80,
              },
            ],
          },
        ],
      });
    }
    if (u.pathname.includes("/reading/user/subscribe/list/v1/")) {
      counts.calendar++;
      if (!calendarStarted) calendarStarted = Date.now();
      const date = u.searchParams.get("target_date") || "20261127";
      await delay(20);
      const items =
        date === "20261122"
          ? [
              {
                item_id: "7100000000000002",
                name: "家里家外2",
                is_online: true,
                schedule_publish_time: 1795305600,
                rec_tags: [{ content: "12万热度" }],
              },
            ]
          : [];
      return mockResponse({
        code: 0,
        data: {
          calendar_schema: { default_date: date, date_list: DAYS },
          has_more: false,
          subscribe_items: items,
        },
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };

  try {
    const first = await plugin.media({ id: "7100000000000001" });
    assert.ok(planStarted > 0 && planStarted < detailDone, "the season list is requested before the details are in");
    assert.ok(calendarStarted > 0 && calendarStarted < detailDone, "today's calendar is requested before the details are in");
    assert.equal(first.seasons.length, 2);
    assert.equal(first.seasons[1].name, "家里家外2");
    assert.equal(first.seasons[1].image, "https://p3-reading-sign.fqnovelpic.com/s2.jpg");
    const note = first.seasons[1].note;
    assert.match(note || "", /^11月22日上新/);
    assert.ok(counts.calendar >= 2);

    // The list and the whole calendar days are cached; the notes are put
    // together again from the cached days.
    const calendarBefore = counts.calendar;
    const second = await plugin.media({ id: "7100000000000001" });
    assert.equal(counts.plan, 1, "the season list comes from host.cache");
    assert.equal(counts.calendar, calendarBefore, "the days come from host.cache");
    assert.equal(second.seasons[1].note, note);

    // Season 2 opened from season 1 reuses the cached list too.
    await plugin.media({ id: "7100000000000002" }).catch(() => {});
    assert.equal(counts.plan, 1);
  } finally {
    globalThis.fetch = origFetch;
    restoreLogs();
  }
});

test("cursor pages that cannot finish before the deadline are not started; first pages are", async () => {
  const seasons = seasonsOf([
    { seriesId: "100", title: "剧 第一季", index: 1, episodeCount: 60 },
    { seriesId: "200", title: "剧 第二季", index: 2, episodeCount: 60 },
  ]);
  const run = async (budgetMs) => {
    installHost();
    const calls = [];
    const client = {
      async newReleases({ date, cursor, signal }) {
        calls.push(date || cursor || "today");
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 300);
          signal?.addEventListener("abort", () => {
            clearTimeout(t);
            reject(new Error("aborted"));
          });
        });
        return { date: date || "20261127", dates: DAYS, items: [], hasMore: true, cursor: `${date || "t"}-p2` };
      },
    };
    await announceSeasons(client, seasons, { budgetMs, calendar: startCalendar(client) });
    return calls;
  };
  // A 300ms page leaves 200ms of a 500ms budget: no cursor page is started,
  // but the first pages of the other days are, having no cursor to lose.
  const short = await run(500);
  assert.equal(short[0], "today");
  assert.ok(!short.some((c) => c.endsWith("-p2")), `read ${short.join(",")}`);
  assert.ok(short.length > 1, `read ${short.join(",")}`);
  // With 1000ms, the cursor pages fit and are read.
  const more = await run(1000);
  assert.ok(more.includes("t-p2"), `read ${more.join(",")}`);
});

test("media waits at most a second for the season list once the details are in", async () => {
  const restoreLogs = quietLogs();
  const origFetch = globalThis.fetch;
  const hang = (init, what) =>
    new Promise((_, reject) => {
      init.signal?.addEventListener("abort", () => {
        aborted.push(what);
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      });
    });
  let aborted = [];
  let mode = "plan";
  globalThis.fetch = async (url, init) => {
    const u = new URL(url);
    if (u.pathname.includes("/service/2/device_register/")) {
      return mockResponse(
        { device_id_str: "7123456789012345678", install_id_str: "7123456789012345679", new_user: 1 },
        { setCookies: ["ttreq=1$mock; Path=/"] }
      );
    }
    if (u.pathname.includes("/novel/player/video_detail/v1/")) {
      return mockResponse({
        code: 0,
        data: {
          video_data: {
            series_id_str: "7100000000000001",
            series_title: "家里家外 第一季",
            episode_cnt: 1,
            is_multi_season: true,
            related_album_id: "7200000000000001",
            season_index: 1,
            video_list: [{ vid: "7100000000001001", vid_index: 1, duration: 90 }],
          },
        },
      });
    }
    if (u.pathname.includes("/reading/bookapi/plan/v1/")) {
      // The list hangs, or comes back empty so the album is tried next.
      if (mode === "plan") return hang(init, "plan");
      return mockResponse({ code: 0, data: [] });
    }
    if (u.pathname.includes("/novel/player/album_detail/v1/")) return hang(init, "album");
    if (u.pathname.includes("/reading/user/subscribe/list/v1/")) {
      return mockResponse({ code: 0, data: { calendar_schema: { default_date: "20261127", date_list: DAYS }, has_more: false } });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  try {
    for (mode of ["plan", "album"]) {
      installHost();
      aborted = [];
      const t0 = Date.now();
      const m = await plugin.media({ id: "7100000000000001" });
      const took = Date.now() - t0;
      assert.ok(took >= 950 && took < 1500, `${mode}: media took ${took}ms`);
      assert.equal(m.seasons, undefined, `${mode}: no seasons`);
      assert.equal(m.episodes.length, 1);
      assert.equal(globalThis.host.cache.get("hongguo_seasons:7100000000000001"), undefined, `${mode}: nothing cached`);
      await delay(1);
      assert.deepEqual(aborted, [mode], `${mode}: the request is cut off`);
    }
  } finally {
    globalThis.fetch = origFetch;
    restoreLogs();
  }
});
