// The 上新 calendar, cached page by page (src/seasons.js).
import assert from "node:assert/strict";
import test from "node:test";

import "./net.js";

import { installHost } from "./host.js";
import { calendarServer } from "./fake-hongguo.js";
import { createRuntimes } from "./runtimes.js";
import { announceSeasons, seasonsOf, startCalendar } from "../src/seasons.js";

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const TODAY = "20261127";
// Only past days: the seasons looked for are not out yet, so only today and
// the days to come are read.
const DATES = ["20261124", "20261125", "20261126", "20261127"];

function quietLogs() {
  const orig = console.log;
  console.log = () => {};
  return () => {
    console.log = orig;
  };
}

// fakeCalendar serves pages[date] = [items of page 1, page 2, ...]. Each
// first page opens a session; a cursor names its session and page, and is
// good once: sent again, it answers the page after, as the server does.
function fakeCalendar(pages, { pageMs = 5, device = "dev-1", fail = () => false, onSend = () => {} } = {}) {
  const log = [];
  const used = new Set();
  let sessions = 0;
  const client = {
    device,
    currentDeviceId: () => client.device,
    async newReleases({ date, cursor, deviceId, signal }) {
      const day = cursor ? cursor.split("|")[0] : date || TODAY;
      let page = 0;
      let session;
      if (cursor) {
        if (deviceId && deviceId !== client.device) throw new Error("calendar cursor belongs to another device");
        [, session, page] = cursor.split("|");
        page = Number(page);
        if (used.has(cursor)) page++;
        used.add(cursor);
      } else {
        session = `s${++sessions}`;
      }
      log.push(cursor ? `${day}:p${page + 1}` : `${day}:p1`);
      onSend(day, page, cursor);
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, typeof pageMs === "function" ? pageMs(day, page) : pageMs);
        signal?.addEventListener("abort", () => {
          clearTimeout(t);
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
      if (fail(day, page)) throw new Error("HTTP 500");
      const all = pages[day] || [[]];
      const more = page + 1 < all.length;
      return {
        date: day,
        dates: DATES,
        items: all[page] || [],
        hasMore: more,
        cursor: more ? `${day}|${session}|${page + 1}` : "",
        deviceId: client.device,
      };
    },
  };
  return { client, log };
}

const rel = (seriesId, title, extra = {}) => ({ seriesId, title, online: false, note: `note ${seriesId}`, ...extra });
const twoSeasons = () =>
  seasonsOf([
    { seriesId: "100", title: "剧 第一季", index: 1, episodeCount: 60 },
    { seriesId: "200", title: "剧 第二季", index: 2, episodeCount: 0 },
  ]);
const day = (date) => JSON.parse(host().cache.get(`hongguo_cal:${date}`) || "null");
const host = () => globalThis.host;

test("a day is read page by page across opens and complete only when whole", async () => {
  installHost();
  // The season is on page 3 of today; each open has time for one page.
  const pages = { [TODAY]: [[rel("1", "甲")], [rel("2", "乙")], [rel("200", "剧 第二季")]] };
  const { client, log } = fakeCalendar(pages, { pageMs: 300 });
  for (let i = 0; i < 2; i++) {
    const out = await announceSeasons(client, twoSeasons(), { budgetMs: 350 });
    assert.equal(out[1].note, "", `open ${i + 1} has no note yet`);
  }
  assert.deepEqual(log, [`${TODAY}:p1`, `${TODAY}:p2`]);
  let rec = day(TODAY);
  assert.equal(rec.pages, 2);
  assert.equal(rec.complete, false);
  assert.deepEqual(rec.items.map((r) => r.seriesId), ["1", "2"]);

  const out = await announceSeasons(client, twoSeasons(), { budgetMs: 350 });
  assert.equal(out[1].note, "note 200");
  rec = day(TODAY);
  assert.equal(rec.pages, 3);
  assert.equal(rec.complete, true, "three pages make a day whole");
  assert.equal(rec.next, "");

  // has_more=false makes it whole too.
  installHost();
  const short = fakeCalendar({ [TODAY]: [[rel("200", "剧 第二季")]] });
  await announceSeasons(short.client, twoSeasons(), { budgetMs: 500 });
  assert.equal(day(TODAY).complete, true);
  assert.equal(day(TODAY).pages, 1);
});

test("today's next page is sent as the calendar starts", async () => {
  installHost();
  const pages = { [TODAY]: [[rel("1", "甲")], [rel("200", "剧 第二季")]] };
  const { client, log } = fakeCalendar(pages, { pageMs: 50 });
  await announceSeasons(client, twoSeasons(), { budgetMs: 80 }); // reads page 1 only
  assert.deepEqual(log, [`${TODAY}:p1`]);

  // The next open starts with page 2, before the season list is in.
  const cal = startCalendar(client);
  await delay(1);
  assert.deepEqual(log, [`${TODAY}:p1`, `${TODAY}:p2`]);
  const out = await announceSeasons(client, twoSeasons(), { budgetMs: 500, calendar: cal });
  assert.equal(out[1].note, "note 200");
});

test("a cursor page that cannot come back in time is not sent", async () => {
  installHost();
  const pages = { [TODAY]: [[rel("1", "甲")], [rel("200", "剧 第二季")]] };
  const { client, log } = fakeCalendar(pages, { pageMs: 50 });
  await announceSeasons(client, twoSeasons(), { budgetMs: 80 });
  // Earlier calls found a page takes 2.5 seconds: more than the details
  // and the season list leave.
  host().cache.set("hongguo_cal_page_ms", "2500", 600);
  const cal = startCalendar(client);
  await delay(1);
  await announceSeasons(client, twoSeasons(), { budgetMs: 200, calendar: cal });
  assert.deepEqual(log, [`${TODAY}:p1`], "the estimate keeps the cursor page from starting");
  assert.ok(day(TODAY).next, "the cursor is still there for later");
  // The estimate is kept, smoothed, for the calls after.
  assert.ok(Number(host().cache.get("hongguo_cal_page_ms")) > 0);
});

test("an estimate that keeps every cursor page back is lowered until a page goes out", async () => {
  installHost();
  // Today has its first page in and a cursor next.
  const pages = { [TODAY]: [[rel("1", "甲")], [rel("200", "剧 第二季")]] };
  const { client, log } = fakeCalendar(pages, { pageMs: 5 });
  putToday();
  putDay(record());
  // A few slow pages left an estimate of 5 seconds; pages now take 5 ms.
  host().cache.set("hongguo_cal_page_ms", "5000", 600);
  const estimates = [];
  let out;
  for (let open = 0; open < 12 && !out?.[1]?.note; open++) {
    out = await announceSeasons(client, twoSeasons(), { budgetMs: 300 });
    estimates.push(Number(host().cache.get("hongguo_cal_page_ms")));
  }
  assert.equal(out[1].note, "note 200", `estimates: ${estimates.join(", ")}`);
  assert.deepEqual(log, [`${TODAY}:p2`], "the cursor page goes out once the estimate is low enough");
  assert.ok(estimates.length > 2, "and not at once");
  for (let i = 1; i < estimates.length - 1; i++) assert.ok(estimates[i] < estimates[i - 1], "each open lowers it");
  assert.ok(estimates.at(-1) < estimates.at(-2) * 0.75, "the page that went out brings it down by its own time");
});

test("a cursor is never sent twice and a failed cursor page is not retried", async () => {
  installHost();
  const restore = quietLogs();
  try {
    const pages = { [TODAY]: [[rel("1", "甲")], [rel("2", "乙")], [rel("200", "剧 第二季")]] };
    const { client, log } = fakeCalendar(pages, { fail: (d, page) => page === 1 && log.length === 2 });
    await announceSeasons(client, twoSeasons(), { budgetMs: 500 });
    // Page 2 failed once: the session is dropped, not the cursor sent again.
    assert.deepEqual(log, [`${TODAY}:p1`, `${TODAY}:p2`]);
    const rec = day(TODAY);
    assert.equal(rec.next, "");
    assert.equal(rec.pending, null);
    assert.equal(rec.complete, false);

    // The next open starts today over from page 1, keeping the items in.
    const out = await announceSeasons(client, twoSeasons(), { budgetMs: 500 });
    assert.deepEqual(log.slice(2), [`${TODAY}:p1`, `${TODAY}:p2`, `${TODAY}:p3`]);
    assert.equal(out[1].note, "note 200");
    assert.deepEqual(day(TODAY).items.map((r) => r.seriesId), ["1", "2", "200"], "no repeats");
  } finally {
    restore();
  }
});

test("a pending page left by a call cut off starts the day over; one in flight is left alone", async () => {
  installHost();
  const pages = { [TODAY]: [[rel("1", "甲")], [rel("200", "剧 第二季")]] };
  const { client, log } = fakeCalendar(pages);
  const base = { date: TODAY, dates: DATES, items: [rel("9", "旧")], pages: 1, next: "", deviceId: "dev-1", complete: false };
  host().cache.set("hongguo_cal:today", JSON.stringify({ date: TODAY, dates: DATES }), 600);

  // Another call sent page 2 a moment ago: only what is cached is used.
  host().cache.set(
    `hongguo_cal:${TODAY}`,
    JSON.stringify({ ...base, startedAt: Date.now(), pending: { at: Date.now() - 1000, token: "x" } }),
    600
  );
  await announceSeasons(client, twoSeasons(), { budgetMs: 300 });
  assert.deepEqual(log, [], "nothing is sent for a day another call reads");

  // A call cut off 20 seconds ago left its mark: the session is lost.
  host().cache.set(
    `hongguo_cal:${TODAY}`,
    JSON.stringify({ ...base, startedAt: Date.now() - 30_000, pending: { at: Date.now() - 20_000, token: "x" } }),
    600
  );
  const out = await announceSeasons(client, twoSeasons(), { budgetMs: 500 });
  assert.deepEqual(log, [`${TODAY}:p1`, `${TODAY}:p2`]);
  assert.equal(out[1].note, "note 200");
  assert.deepEqual(day(TODAY).items.map((r) => r.seriesId), ["9", "1", "200"]);
});

test("a cursor issued to another device starts the day over", async () => {
  installHost();
  const pages = { [TODAY]: [[rel("1", "甲")], [rel("200", "剧 第二季")]] };
  const { client, log } = fakeCalendar(pages, { pageMs: 50 });
  await announceSeasons(client, twoSeasons(), { budgetMs: 80 });
  client.device = "dev-2";
  await announceSeasons(client, twoSeasons(), { budgetMs: 500 });
  assert.deepEqual(log, [`${TODAY}:p1`, `${TODAY}:p1`, `${TODAY}:p2`]);
  assert.equal(day(TODAY).deviceId, "dev-2");
});

test("a day lives ten minutes from its first page and is never extended", async () => {
  installHost();
  const pages = { [TODAY]: [[rel("1", "甲")], [rel("2", "乙")], [rel("200", "剧 第二季")]] };
  const { client } = fakeCalendar(pages);
  const ttls = [];
  const set = host().cache.set;
  host().cache.set = (k, v, ttl) => {
    if (k === `hongguo_cal:${TODAY}`) ttls.push([JSON.parse(v).pages, ttl]);
    return set(k, v, ttl);
  };
  host().cache.set("hongguo_cal:today", JSON.stringify({ date: TODAY, dates: DATES }), 600);
  // The session started 590 seconds ago.
  set(
    `hongguo_cal:${TODAY}`,
    JSON.stringify({
      date: TODAY, dates: DATES, items: [rel("1", "甲")], pages: 1, next: `${TODAY}|s0|1`,
      deviceId: "dev-1", startedAt: Date.now() - 590_000, complete: false, pending: null,
    }),
    600
  );
  await announceSeasons(client, twoSeasons(), { budgetMs: 500 });
  assert.ok(ttls.length >= 2);
  for (const [pages, ttl] of ttls) assert.ok(ttl <= 10, `page ${pages} kept for ${ttl}s`);
});

test("the days are searched in order, by ID before title within a day", async () => {
  installHost();
  const seasons = seasonsOf([
    { seriesId: "100", title: "剧 第一季", index: 1, episodeCount: 60 },
    { seriesId: "200", title: "剧 第二季", index: 2, episodeCount: 0 },
    { seriesId: "300", title: "", index: 3, episodeCount: 0 },
  ]);
  const pages = {
    // Today: season 2 by title on page 1, by ID on page 2.
    [TODAY]: [[rel("999", "剧 第二季", { note: "by title" })], [rel("200", "别名", { note: "by id" })]],
    // Tomorrow is read first and fast, yet today comes first.
    "20261128": [[rel("300", "剧 第三季", { note: "tomorrow" })]],
    // The day after has season 3 too, by ID, but comes later.
    "20261129": [[rel("300", "剧 第三季", { note: "later" })]],
  };
  const dates = [...DATES, "20261128", "20261129"];
  const { client } = fakeCalendar(pages, { pageMs: (d) => (d === TODAY ? 60 : 5) });
  const nr = client.newReleases;
  client.newReleases = async (q) => ({ ...(await nr(q)), dates });
  const out = await announceSeasons(client, seasons, { budgetMs: 1000 });
  assert.equal(out[1].note, "by id", "an ID match on today's page 2 beats a title match on page 1");
  assert.equal(out[2].note, "tomorrow");
  assert.equal(out[2].title, "剧 第三季", "an empty season name comes from the calendar");
});

const record = (fields) => ({
  date: TODAY, dates: DATES, items: [rel("1", "甲")], pages: 1, next: `${TODAY}|s0|1`,
  deviceId: "dev-1", startedAt: Date.now(), complete: false, pending: null, ...fields,
});
const putDay = (rec) => host().cache.set(`hongguo_cal:${rec.date}`, JSON.stringify(rec), 600);
const putToday = () => host().cache.set("hongguo_cal:today", JSON.stringify({ date: TODAY, dates: DATES }), 600);

for (const cacheAdd of [true, false]) {
  const how = cacheAdd ? "with host.cache.add" : "without host.cache.add";

  test(`an old record written back while a cursor page is out does not stall the day (${how})`, async () => {
    installHost({ cacheAdd });
    const pages = { [TODAY]: [[rel("1", "甲")], [rel("2", "乙")], [rel("200", "剧 第二季")]] };
    putToday();
    const before = record();
    putDay(before);
    // Call A read the record (next = page 2) before call B claimed page 2;
    // A writes it back while B's page 2 is out.
    // Page 2 takes 300 ms of a 500 ms budget: it comes back in time even
    // under load, and leaves less than a page for page 3 to start.
    const { client, log } = fakeCalendar(pages, {
      pageMs: 300,
      onSend: (d, page) => {
        if (page === 1) putDay(before);
      },
    });
    await announceSeasons(client, twoSeasons(), { budgetMs: 500 });
    assert.deepEqual(log, [`${TODAY}:p2`]);
    let rec = day(TODAY);
    assert.equal(rec.pages, 2, "page 2 counts although the record was written back");
    assert.equal(rec.next, `${TODAY}|s0|2`);
    assert.equal(rec.pending, null);

    // The opens after go on reading.
    const out = await announceSeasons(client, twoSeasons(), { budgetMs: 1000 });
    assert.deepEqual(log, [`${TODAY}:p2`, `${TODAY}:p3`]);
    assert.equal(out[1].note, "note 200");
    assert.equal(day(TODAY).complete, true);
  });

  test(`a cursor page lost after an old record was written back starts the day over (${how})`, async () => {
    installHost({ cacheAdd });
    const restore = quietLogs();
    try {
      const pages = { [TODAY]: [[rel("1", "甲")], [rel("200", "剧 第二季")]] };
      putToday();
      const before = record();
      putDay(before);
      let failed = false;
      const { client, log } = fakeCalendar(pages, {
        onSend: (d, page) => {
          if (page === 1 && !failed) putDay(before);
        },
        fail: (d, page) => page === 1 && !failed && (failed = true),
      });
      await announceSeasons(client, twoSeasons(), { budgetMs: 300 });
      assert.equal(day(TODAY).next, "", "the lost cursor is not left as the next one");
      const out = await announceSeasons(client, twoSeasons(), { budgetMs: 500 });
      assert.deepEqual(log, [`${TODAY}:p2`, `${TODAY}:p1`, `${TODAY}:p2`]);
      assert.equal(out[1].note, "note 200");
    } finally {
      restore();
    }
  });
}

test("a cursor claimed by a call cut off before it marked the day pending starts the day over", async () => {
  installHost();
  const pages = { [TODAY]: [[rel("1", "甲")], [rel("200", "剧 第二季")]] };
  const { client, log } = fakeCalendar(pages);
  putToday();
  const next = `${TODAY}|s0|1`;
  putDay(record({ next }));
  const claim = `hongguo_cal_cursor:${host().crypto.md5(next)}`;

  // Claimed a second ago: that call may still mark the day; nothing is sent,
  // above all not the cursor.
  host().cache.set(claim, `${Date.now() - 1000}:x`, 600);
  await announceSeasons(client, twoSeasons(), { budgetMs: 300 });
  assert.deepEqual(log, [], "a claimed cursor is never sent again");
  assert.equal(day(TODAY).next, next);

  // Claimed 20 seconds ago and still next: that call was cut off.
  host().cache.set(claim, `${Date.now() - 20_000}:x`, 600);
  const out = await announceSeasons(client, twoSeasons(), { budgetMs: 500 });
  assert.deepEqual(log, [`${TODAY}:p1`, `${TODAY}:p2`]);
  assert.equal(out[1].note, "note 200");
});

test("cursor pages wait until the show is known to have seasons", async () => {
  installHost();
  const pages = { [TODAY]: [[rel("1", "甲")], [rel("200", "剧 第二季")]] };
  const { client, log } = fakeCalendar(pages);
  putToday();
  putDay(record());

  // A show whose season list is not known yet turns out to have one season.
  let cal = startCalendar(client, { cursors: false });
  await delay(20);
  cal.stop();
  await cal.done;
  assert.deepEqual(log, [], "the cursor page is not sent");
  assert.equal(day(TODAY).next, `${TODAY}|s0|1`, "today's cursor is kept for later");

  // One with seasons sends it once they are known.
  cal = startCalendar(client, { cursors: false });
  await delay(20);
  assert.deepEqual(log, []);
  const out = await announceSeasons(client, twoSeasons(), { budgetMs: 500, calendar: cal });
  assert.deepEqual(log, [`${TODAY}:p2`]);
  assert.equal(out[1].note, "note 200");
});

test("a call waiting to send a cursor page takes up what another call read meanwhile", async () => {
  installHost();
  const { client, log } = fakeCalendar({ [TODAY]: [[rel("1", "甲")], [rel("200", "剧 第二季")]] });
  putToday();
  putDay(record());
  const cal = startCalendar(client, { cursors: false });
  await delay(5);
  // Another call reads today to the end while this one waits.
  putDay(record({ next: "", pages: 2, complete: true, items: [rel("1", "甲"), rel("200", "剧 第二季")] }));
  const out = await announceSeasons(client, twoSeasons(), { budgetMs: 300, calendar: cal });
  assert.deepEqual(log, []);
  assert.equal(out[1].note, "note 200");
});

test("a day's record is not written while another call holds the day's lock", async () => {
  installHost();
  const { client, log } = fakeCalendar({ [TODAY]: [[rel("1", "甲")]] });
  const lock = `hongguo_cal_lock:${TODAY}`;
  putToday();
  assert.equal(host().cache.add(lock, "other", 600), true);
  const cal = startCalendar(client);
  await delay(60);
  assert.deepEqual(log, [`${TODAY}:p1`], "the page is in");
  assert.equal(day(TODAY), null, "but not written under another call's lock");
  host().cache.delete(lock);
  await cal.done;
  assert.equal(day(TODAY).complete, true, "written once the lock is free");
  cal.stop();
});

test("an estimate lowered on a cursor page turned down holds for the rest of the call", async () => {
  installHost();
  // The season looked for is out: the days before today are read, each
  // with a cursor next. Pages take a little over the budget.
  const seasons = seasonsOf([
    { seriesId: "100", title: "剧 第一季", index: 1, episodeCount: 60 },
    { seriesId: "200", title: "剧 第二季", index: 2, episodeCount: 60 },
  ]);
  const { client, log } = fakeCalendar({}, { pageMs: 1100 });
  putToday();
  putDay(record({ next: "", complete: true }));
  for (const d of DATES.slice(0, 3)) putDay(record({ date: d, next: `${d}|s0|1` }));
  host().cache.set("hongguo_cal_page_ms", "1100", 600);
  await announceSeasons(client, seasons, { budgetMs: 1000 });
  assert.deepEqual(log, [], "no cursor page is sent to be cut off");
  for (const d of DATES.slice(0, 3)) assert.equal(day(d).next, `${d}|s0|1`, `${d} keeps its cursor`);
  assert.equal(host().cache.get("hongguo_cal_page_ms"), "1100", "little time left says nothing of the estimate");
});

test("a cursor page cut off raises the estimate to the time it ran", async () => {
  installHost();
  const { client, log } = fakeCalendar({ [TODAY]: [[rel("1", "甲")], [rel("2", "乙")]] }, { pageMs: 1000 });
  putToday();
  putDay(record());
  host().cache.set("hongguo_cal_page_ms", "100", 600);
  await announceSeasons(client, twoSeasons(), { budgetMs: 400 });
  assert.deepEqual(log, [`${TODAY}:p2`]);
  assert.ok(Number(host().cache.get("hongguo_cal_page_ms")) >= 390, host().cache.get("hongguo_cal_page_ms"));
});

test("a cursor page in flight is read to the end once every season is matched", async () => {
  installHost();
  // Today's first page, cached, has the season by ID: the match is final at
  // once, while page 2 is out.
  const pages = { [TODAY]: [[rel("200", "剧 第二季")], [rel("2", "乙")], [rel("3", "丙")]] };
  const { client, log } = fakeCalendar(pages, { pageMs: 60 });
  putToday();
  putDay(record({ items: [rel("200", "剧 第二季")] }));
  const cal = startCalendar(client);
  await delay(1);
  const out = await announceSeasons(client, twoSeasons(), { budgetMs: 500, calendar: cal });
  assert.equal(out[1].note, "note 200");
  assert.deepEqual(log, [`${TODAY}:p2`], "no new page is started");
  const rec = day(TODAY);
  assert.equal(rec.pages, 2, "the page in flight is kept");
  assert.equal(rec.next, `${TODAY}|s0|2`);
});

test("a page taking a little over the budget is still sent before the deadline", async () => {
  installHost();
  const pages = { [TODAY]: [[rel("1", "甲")], [rel("200", "剧 第二季")]] };
  const { client, log } = fakeCalendar(pages);
  putToday();
  putDay(record());
  host().cache.set("hongguo_cal_page_ms", "1100", 600);
  const cal = startCalendar(client);
  await delay(1);
  assert.deepEqual(log, [`${TODAY}:p2`]);
  await announceSeasons(client, twoSeasons(), { budgetMs: 500, calendar: cal });
});

test("a newer page replaces the items of the same series and old items lapse", async () => {
  installHost();
  const pages = { [TODAY]: [[rel("1", "甲", { note: "新" }), rel("2", "乙")]] };
  const { client } = fakeCalendar(pages);
  putToday();
  // A session cut off long ago left items: one read 11 minutes ago, one
  // read a minute ago.
  putDay(
    record({
      next: "",
      pending: { at: Date.now() - 20_000, token: "x" },
      items: [
        { ...rel("1", "甲", { note: "旧" }), cachedAt: Date.now() - 60_000 },
        { ...rel("9", "旧剧"), cachedAt: Date.now() - 11 * 60_000 },
      ],
    })
  );
  await announceSeasons(client, twoSeasons(), { budgetMs: 300 });
  const rec = day(TODAY);
  assert.deepEqual(rec.items.map((r) => [r.seriesId, r.note]), [["1", "新"], ["2", "note 2"]]);
});

test("pages read by another call while this one reads are kept", async () => {
  installHost();
  const pages = { [TODAY]: [[rel("1", "甲")], [rel("2", "乙")], [rel("3", "丙")]] };
  // While this call's page 2 is out, another call adds an item it read.
  const { client } = fakeCalendar(pages, {
    pageMs: 50,
    onSend: (d, page) => {
      if (page !== 1) return;
      const rec = day(TODAY);
      rec.items.push(rel("8", "别的"));
      putDay(rec);
    },
  });
  putToday();
  putDay(record());
  await announceSeasons(client, twoSeasons(), { budgetMs: 80 });
  assert.deepEqual(day(TODAY).items.map((r) => r.seriesId), ["1", "8", "2"]);

  // A first page read while another call starts a session keeps its session
  // and adds the page's items.
  installHost();
  const other = fakeCalendar({ [TODAY]: [[rel("1", "甲")], [rel("2", "乙")]] }, {
    pageMs: 50,
    onSend: (d, page, cursor) => {
      if (!cursor) putDay(record({ items: [rel("7", "别的")], next: `${TODAY}|s9|1` }));
    },
  });
  await announceSeasons(other.client, twoSeasons(), { budgetMs: 80 });
  const rec = day(TODAY);
  assert.equal(rec.next, `${TODAY}|s9|1`, "the other call's session is kept");
  assert.deepEqual(rec.items.map((r) => r.seriesId), ["7", "1"]);
});

// Four opens at once, each in a runtime of its own, share the cached pages.
test("media opened at once in several runtimes never send a cursor twice", { timeout: 120_000 }, async () => {
  const server = calendarServer({ today: TODAY });
  const { sent, twice, used } = server;
  const handle = server.handle;
  for (const cacheAdd of [true, false]) {
    sent.length = 0;
    twice.length = 0;
    used.clear();
    const rt = createRuntimes({ handle, cacheAdd });
    try {
      // Opens go on until today is whole. Under load that may take more,
      // up to the ten seconds a pending mark or a claim left behind by a
      // page cut off takes to lapse.
      const until = Date.now() + 25_000;
      let rounds = 0;
      for (;;) {
        await rt.warm(4);
        await Promise.all([1, 2, 3, 4].map(() => rt.call("media", { id: "7100000000000001" })));
        rounds++;
        const whole = JSON.parse(rt.host.cache.get(`hongguo_cal:${TODAY}`) || "{}").complete;
        if ((rounds >= 3 && whole) || Date.now() > until) break;
      }
      const today = JSON.parse(rt.host.cache.get(`hongguo_cal:${TODAY}`));
      assert.equal(
        today.complete,
        true,
        `today read whole between the opens (${cacheAdd ? "with" : "without"} add, ${rounds} rounds): ` +
          `${JSON.stringify(today)}; page ms ${rt.host.cache.get("hongguo_cal_page_ms")}`
      );
      assert.equal(today.pending, null);
      assert.ok(sent.length >= 2, `cursor pages sent: ${sent.join(", ")}`);
      assert.deepEqual(twice, [], "no cursor is sent twice");
      // A page cut off while another call held the day's lock leaves its
      // pending mark, and a record written back over a claim leaves a
      // claimed cursor next; either lapses in CALENDAR_PENDING_FRESH_MS (10
      // s), so the opens go on a while longer than that.
      let note = "";
      const noteUntil = Date.now() + 25_000;
      while (!note && Date.now() < noteUntil) {
        note = (await rt.call("media", { id: "7100000000000001" })).seasons[1].note || "";
        if (!note) await new Promise((r) => setTimeout(r, 200));
      }
      const state = ["hongguo_cal:20261128", "hongguo_cal_page_ms"].map((k) => `${k} = ${rt.host.cache.get(k)}`);
      assert.match(note, /明天上线/, `no note (${cacheAdd ? "with" : "without"} add); ${state.join("; ")}`);
      assert.deepEqual(twice, [], "no cursor is sent twice");
    } finally {
      await rt.close();
    }
  }
});
