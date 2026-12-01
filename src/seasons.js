// Multi-season normalization and 上新 calendar annotation
// (ported from ichiwa internal/catalog/seasons.go).

const CALENDAR_DAYS = 7;
const CALENDAR_PAGES = 3;
const CALENDAR_CACHE_TTL_SEC = 600;
const CALENDAR_CACHE_PREFIX = "hongguo_cal:";
export const CALENDAR_BUDGET_MS = 1000;
// Before the deadline is set, a cursor page is sent when a page is expected
// to take at most this long: the details and the season list still have to
// come in, so there is more time than the calendar budget.
const CALENDAR_PREFETCH_MS = 2000;
export const CALENDAR_PARALLEL = 4;

export function seasonsOf(rawSeasons) {
  const seen = new Set();
  const out = [];
  for (const s of rawSeasons || []) {
    const id = s.seriesId || s.id || "";
    if (!id || id === "0" || seen.has(id)) continue;
    seen.add(id);
    const episodes = Number(s.episodeCount) || 0;
    out.push({
      id,
      title: s.title || "",
      coverUrl: s.coverUrl || "",
      description: s.description || "",
      episodeCount: episodes,
      index: Number(s.index) || 0,
      online: episodes > 0,
      isNew: false,
      note: "",
      heat: "",
    });
  }
  out.sort((a, b) => {
    if (a.index === 0 || b.index === 0) {
      if (a.index === b.index) return 0;
      return a.index !== 0 ? -1 : 1; // unnumbered last
    }
    return a.index - b.index;
  });
  let prev = 0;
  for (const s of out) {
    if (s.index <= prev) {
      s.index = prev + 1;
    }
    prev = s.index;
  }
  return out;
}

export function normTitle(t) {
  return String(t || "").replace(/[ 　·・：:（）()《》]/g, "");
}

function byId(items, season) {
  return (items || []).find((r) => r.seriesId === season.id) || null;
}

function byTitle(items, season) {
  const title = normTitle(season.title);
  if (!title) return null;
  return (items || []).find((r) => normTitle(r.title) === title) || null;
}

// matchRelease finds a season in one day's releases: by ID, then by title.
export function matchRelease(items, season) {
  return byId(items, season) || byTitle(items, season);
}

// Format a Unix-second timestamp in Asia/Shanghai (UTC+8) without relying on ICU tz tables.
function formatShanghaiDate(unixSec, includeTime = false) {
  const d = new Date((unixSec + 8 * 3600) * 1000);
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  if (!includeTime) {
    return `${month}月${day}日`;
  }
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${month}月${day}日 ${hh}:${mm}`;
}

export function annotateSeason(season, release) {
  season.heat = release.heat || "";
  if (!season.coverUrl && release.coverUrl) {
    season.coverUrl = release.coverUrl;
  }
  if (!season.title && release.title) {
    season.title = release.title;
  }
  if (!season.description && release.description) {
    season.description = release.description;
  }
  if (release.online) {
    season.isNew = true;
    if (release.publishAt > 0) {
      season.note = `${formatShanghaiDate(release.publishAt, false)}上新`;
    }
    return;
  }
  if (release.note) {
    season.note = release.note;
  } else if (release.publishAt > 0) {
    season.note = `预计${formatShanghaiDate(release.publishAt, true)}上线`;
  }
}

export function calendarDates(dates, today, online) {
  const out = [];
  for (const d of dates || []) {
    if (d === today || d.length !== 8) continue;
    if (online === (d < today)) {
      out.push(d);
    }
  }
  out.sort();
  if (online) out.reverse(); // yesterday first
  return out.slice(0, CALENDAR_DAYS);
}

// The calendar is cached page by page, in host.cache, shared by every call:
//
//   hongguo_cal:today          {date, dates}: which day is today
//   hongguo_cal:<YYYYMMDD>     the pages of one day read so far (DayRecord)
//   hongguo_cal_cursor:<md5>   claims a cursor, so it is sent once only
//   hongguo_cal_lock:<YYYYMMDD> held while a call reads, changes and writes
//                              back the record of a day
//   hongguo_cal_page_ms        how long a page takes, smoothed
//
// The server keeps a session per day: a cursor sent twice, or sent and cut
// off, loses a page for good. So before a call sends a cursor it claims it
// and takes it out of the record, marking the record pending; the answer
// puts the next cursor back. A pending mark older than
// CALENDAR_PENDING_FRESH_MS is a call that was cut off: that session is
// dropped and the day read again from its first page, keeping the items
// already in. A day is complete once a page says there is no more or
// CALENDAR_PAGES pages are in. A record lives CALENDAR_CACHE_TTL_SEC from the
// first page of its session and is never extended; each item keeps the
// time it was read (cachedAt) and goes CALENDAR_CACHE_TTL_SEC after it,
// whatever session carries it on.
//
// Every change to a day record is made under the day's lock, read, change
// and write with no await in between, so that no call writes back a record
// older than one another call wrote meanwhile. A claim records when it was
// made: a cursor claimed more than CALENDAR_PENDING_FRESH_MS ago that is
// still the record's next one belongs to a call cut off between the claim
// and the pending mark, and the day starts over.
//
// DayRecord: {date, dates, items, pages, next, deviceId, startedAt,
// complete, pending: {at, token} | null}
const TODAY_KEY = `${CALENDAR_CACHE_PREFIX}today`;
const CURSOR_CLAIM_PREFIX = "hongguo_cal_cursor:";
const DAY_LOCK_PREFIX = "hongguo_cal_lock:";
const DAY_LOCK_TRIES = 200;
const DAY_LOCK_WAIT_MS = 5;
const PAGE_MS_KEY = "hongguo_cal_page_ms";
const ESTIMATE_DECAY = 0.8;
const CALENDAR_PENDING_FRESH_MS = 10_000;
// Without host.cache.add a claim is written, read back after this long, and
// held only by the last writer.
const CLAIM_SETTLE_MS = 30;

function cacheGetJSON(key) {
  try {
    const raw = host.cache.get(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function loadDay(date) {
  const rec = cacheGetJSON(CALENDAR_CACHE_PREFIX + date);
  if (!rec || !Array.isArray(rec.items)) return null;
  const now = Date.now();
  rec.items = rec.items.filter((r) => !(r.cachedAt > 0) || now - r.cachedAt < CALENDAR_CACHE_TTL_SEC * 1000);
  return rec;
}

function stamp(items) {
  const now = Date.now();
  return (items || []).map((r) => ({ ...r, cachedAt: now }));
}

function hasAdd() {
  return typeof host.cache.add === "function";
}

function tryLock(key) {
  try {
    return host.cache.add(key, "1", 1);
  } catch {
    return false;
  }
}

function unlock(key) {
  try {
    host.cache.delete(key);
  } catch {
    // The lock lapses in a second.
  }
}

// withDayLock runs fn, which must not await, holding the day's lock. Without
// host.cache.add there is no lock and fn runs at once; with it, fn runs
// without the lock only if the lock could not be had for a second, when it
// would have lapsed anyway.
async function withDayLock(date, fn) {
  const key = DAY_LOCK_PREFIX + date;
  let held = false;
  for (let i = 0; i < DAY_LOCK_TRIES && hasAdd(); i++) {
    if ((held = tryLock(key))) break;
    await sleep(DAY_LOCK_WAIT_MS);
  }
  try {
    return fn();
  } finally {
    if (held) unlock(key);
  }
}

// withDayLockNow is withDayLock for a call that cannot wait: it tries the
// lock once and, failing, does nothing and returns undefined.
function withDayLockNow(date, fn) {
  const key = DAY_LOCK_PREFIX + date;
  const held = hasAdd() && tryLock(key);
  if (hasAdd() && !held) return undefined;
  try {
    return fn();
  } finally {
    if (held) unlock(key);
  }
}

function saveDay(rec) {
  const ttl = Math.floor(CALENDAR_CACHE_TTL_SEC - (Date.now() - rec.startedAt) / 1000);
  try {
    if (ttl <= 0) host.cache.delete(CALENDAR_CACHE_PREFIX + rec.date);
    else host.cache.set(CALENDAR_CACHE_PREFIX + rec.date, JSON.stringify(rec), ttl);
  } catch {
    // Ignore cache quota errors.
  }
}

function freshPending(rec) {
  return Boolean(rec?.pending && Date.now() - (Number(rec.pending.at) || 0) < CALENDAR_PENDING_FRESH_MS);
}

// mergeItems adds the items of b to a; an item of b replaces the item of a
// for the same series, in its place.
function mergeItems(a, b) {
  const out = [];
  const at = new Map();
  for (const r of [...a, ...b]) {
    const k = r.seriesId || `t:${r.title}`;
    if (at.has(k)) {
      out[at.get(k)] = r;
      continue;
    }
    at.set(k, out.length);
    out.push(r);
  }
  return out;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomToken() {
  return host.encoding.hex(host.crypto.randomBytes(8));
}

function claimKey(cursor) {
  return CURSOR_CLAIM_PREFIX + host.crypto.md5(cursor);
}

// claimCursor makes sure a cursor is sent by one call only, ever. The claim
// is "<ms>:<token>", the time it was made first.
async function claimCursor(cursor) {
  const key = claimKey(cursor);
  const token = `${Date.now()}:${randomToken()}`;
  try {
    if (hasAdd()) {
      return host.cache.add(key, token, CALENDAR_CACHE_TTL_SEC);
    }
    if (host.cache.get(key)) return false;
    host.cache.set(key, token, CALENDAR_CACHE_TTL_SEC);
    await sleep(CLAIM_SETTLE_MS);
    return host.cache.get(key) === token;
  } catch {
    return false;
  }
}

// claimedAt is when a cursor was claimed, or 0 when that is not known.
function claimedAt(cursor) {
  try {
    const at = Number(String(host.cache.get(claimKey(cursor)) || "").split(":")[0]);
    return at > 0 ? at : 0;
  } catch {
    return 0;
  }
}

// dropPendingNow gives up the session of a day whose cursor page this call
// sent and lost: the next read starts the day over. The caller holds the
// day's lock.
function dropPendingNow(date, token, cursor) {
  const rec = loadDay(date);
  if (!rec || (rec.pending?.token !== token && rec.next !== cursor)) return;
  rec.pending = null;
  rec.next = "";
  saveDay(rec);
}

class Calendar {
  constructor(client, { cursors = true } = {}) {
    this.client = client;
    // controller cuts off the first pages and keeps new pages from starting;
    // cursorController cuts off the cursor pages in flight, which are lost
    // when cut off, and so are left to finish while there is time.
    this.controller = new AbortController();
    this.signal = this.controller.signal;
    this.cursorController = new AbortController();
    // Cursor pages wait for allowCursors: a show with one season reads no
    // calendar, and a cursor page it cut off would be lost.
    this.cursorsAllowed = cursors;
    this.gate = new Promise((resolve) => {
      this.openGate = resolve;
    });
    if (cursors) this.openGate();
    // How long a page takes: the slowest page of this call, or the
    // estimate cached by earlier calls.
    this.pageMs = 0;
    this.cachedPageMs = Number(cacheGetJSON(PAGE_MS_KEY)) || 0;
    this.deadlineAt = 0;
    this.days = new Map(); // date -> {items, settled}
    this.today = null; // {date, dates}
    this.onChange = null;
    this.sending = new Map(); // token -> {date, cursor, at} of the cursor pages in flight
    this.first = new Promise((resolve) => {
      this.settleFirst = resolve;
    });
  }

  estimate() {
    return this.pageMs || this.cachedPageMs;
  }

  // canStart says whether a page can be started. A first page has no
  // cursor to lose and starts as long as the calendar runs. A cursor page
  // starts only when it can come back in time: before the deadline is set
  // (the season list is not in yet), when a page takes at most
  // CALENDAR_PREFETCH_MS; after, when it fits in the time left.
  //
  // The estimate only changes when a page comes back or is cut off. Were it
  // kept as it is while it keeps every cursor page from starting, a few slow
  // pages would stop the days read in part for as long as it is cached; so a
  // call that turns a cursor page down on the estimate before the deadline
  // is set, having timed no page itself, lowers it by a fifth for the calls
  // after. This call keeps the estimate it had: lowered at once, it would
  // let the next days send cursor pages that cannot come back in time. A
  // page then starts again before long, and its time sets the estimate
  // right. After the deadline is set, a page turned down says only that
  // little time is left.
  canStart(withCursor) {
    if (this.signal.aborted) return false;
    if (!withCursor) return true;
    const room = this.deadlineAt ? this.deadlineAt - Date.now() : CALENDAR_PREFETCH_MS;
    if (room >= this.estimate()) return true;
    if (!this.deadlineAt) this.lowerEstimate();
    return false;
  }

  lowerEstimate() {
    if (this.lowered || this.pageMs || !this.cachedPageMs) return;
    this.lowered = true;
    try {
      host.cache.set(PAGE_MS_KEY, String(Math.round(this.cachedPageMs * ESTIMATE_DECAY)), CALENDAR_CACHE_TTL_SEC);
    } catch {
      // Ignore cache errors.
    }
  }

  allowCursors() {
    this.cursorsAllowed = true;
    this.openGate();
  }

  // timed runs a page and times it. A page cut off by signal took at least
  // as long as it ran: that time is a floor under the estimate, which a
  // page timed only when it comes back would leave too low when pages are
  // slow, and the cursor pages sent on it would be cut off and lost.
  async timed(fn, signal) {
    const t = Date.now();
    let out;
    try {
      out = await fn();
    } catch (err) {
      if (signal?.aborted) this.timeFloor(Date.now() - t);
      throw err;
    }
    const ms = Date.now() - t;
    this.pageMs = Math.max(this.pageMs, ms);
    this.saveEstimate(this.cachedPageMs ? Math.round(this.cachedPageMs * 0.7 + ms * 0.3) : ms);
    return out;
  }

  timeFloor(ms) {
    this.pageMs = Math.max(this.pageMs, ms);
    if (ms > this.cachedPageMs) this.saveEstimate(ms);
  }

  saveEstimate(ms) {
    this.cachedPageMs = ms;
    try {
      host.cache.set(PAGE_MS_KEY, String(ms), CALENDAR_CACHE_TTL_SEC);
    } catch {
      // Ignore cache errors.
    }
  }

  day(date) {
    let d = this.days.get(date);
    if (!d) {
      d = { items: [], settled: false };
      this.days.set(date, d);
    }
    return d;
  }

  absorb(date, items) {
    const d = this.day(date);
    d.items = mergeItems(d.items, items || []);
    this.onChange?.();
  }

  settle(date) {
    if (!date) return;
    this.day(date).settled = true;
    this.onChange?.();
  }

  setToday(date, dates) {
    if (this.today || !date) return;
    this.today = { date, dates: dates || [] };
    this.settleFirst(this.today);
  }

  // readDay reads one day, today when date is "", from the cache and then
  // page by page as long as there is time. It never throws.
  async readDay(date) {
    let known = date;
    try {
      if (!known) {
        const ptr = cacheGetJSON(TODAY_KEY);
        if (ptr?.date) {
          known = ptr.date;
          this.setToday(ptr.date, ptr.dates);
        }
      }
      let rec = known ? loadDay(known) : null;
      if (rec) this.absorb(known, rec.items);
      let firstPages = 0;
      for (;;) {
        if (rec?.complete || freshPending(rec)) break; // whole, or another call reads on
        if (rec?.next && !rec.pending && rec.deviceId === this.currentDevice()) {
          if (!this.cursorsAllowed) {
            await this.gate;
            if (this.signal.aborted) break;
            // Another call may have read on meanwhile, even to the end.
            rec = loadDay(known);
            if (rec) this.absorb(known, rec.items);
            continue;
          }
          if (!this.canStart(true)) break;
          const next = await this.cursorPage(known, rec.next);
          if (!next) break;
          rec = next;
          continue;
        }
        // A new session from the first page: none yet, or the last one was
        // cut off, or its cursor belongs to another device.
        if (firstPages++ > 0 || !this.canStart(false)) break;
        let page;
        try {
          page = await this.timed(
            () => this.client.newReleases({ date: date || "", signal: this.signal }),
            this.signal
          );
        } catch {
          break;
        }
        known = page.date || known;
        if (!known) break;
        if (!date) {
          this.setToday(known, page.dates);
          try {
            host.cache.set(TODAY_KEY, JSON.stringify({ date: known, dates: page.dates }), CALENDAR_CACHE_TTL_SEC);
          } catch {
            // Ignore cache errors.
          }
        }
        this.absorb(known, page.items);
        const day = known;
        const items = stamp(page.items);
        const device = this.currentDevice();
        rec = await withDayLock(day, () => {
          const latest = loadDay(day);
          if (latest && (latest.complete || freshPending(latest) || (latest.next && latest.deviceId === device))) {
            // Another call has a usable session for the day: keep it.
            latest.items = mergeItems(latest.items, items);
            saveDay(latest);
            return latest;
          }
          const more = Boolean(page.hasMore && page.cursor);
          const fresh = {
            date: day,
            dates: page.dates || [],
            items: mergeItems(latest?.items || [], items),
            pages: 1,
            next: more ? page.cursor : "",
            deviceId: page.deviceId || "",
            startedAt: Date.now(),
            complete: !more,
            pending: null,
          };
          saveDay(fresh);
          return fresh;
        });
      }
    } finally {
      if (!date && !this.today) this.settleFirst(null);
      this.settle(known);
    }
  }

  currentDevice() {
    return typeof this.client.currentDeviceId === "function" ? this.client.currentDeviceId() : "";
  }

  // cursorPage sends the cursor of a day once, and returns the day's record
  // with the page in, the record started over when the cursor was lost by a
  // call cut off, or null when the page cannot be had.
  async cursorPage(date, cursor) {
    if (!(await claimCursor(cursor))) {
      // Claimed by another call. If that call was cut off before it could
      // mark the day pending, the cursor is lost: start the day over.
      return withDayLock(date, () => {
        const rec = loadDay(date);
        if (!rec || rec.next !== cursor || freshPending(rec)) return null;
        const at = claimedAt(cursor);
        if (!at || Date.now() - at < CALENDAR_PENDING_FRESH_MS) return null;
        rec.next = "";
        rec.pending = null;
        saveDay(rec);
        return rec;
      });
    }
    const token = randomToken();
    const rec = await withDayLock(date, () => {
      const rec = loadDay(date);
      if (!rec || rec.next !== cursor || rec.pending) return null;
      rec.next = "";
      rec.pending = { at: Date.now(), token };
      saveDay(rec);
      return rec;
    });
    if (!rec) return null;
    this.sending.set(token, { date, cursor, at: Date.now() });
    let page;
    try {
      const signal = this.cursorController.signal;
      page = await this.timed(
        () => this.client.newReleases({ cursor, deviceId: rec.deviceId, signal }),
        signal
      );
    } catch {
      this.sending.delete(token);
      await withDayLock(date, () => dropPendingNow(date, token, cursor));
      return null;
    }
    this.sending.delete(token);
    this.absorb(date, page.items);
    const items = stamp(page.items);
    return withDayLock(date, () => {
      const latest = loadDay(date) || rec;
      latest.items = mergeItems(latest.items, items);
      // The page is this session's next one while the record is still
      // pending on this call, or, if a call that read the record before
      // this one claimed the cursor has written it back since, while the
      // record still has this cursor next.
      if (latest.pending?.token === token || (!latest.pending && latest.next === cursor)) {
        latest.pending = null;
        latest.pages = (latest.pages || 1) + 1;
        const more = Boolean(page.hasMore && page.cursor) && latest.pages < CALENDAR_PAGES;
        latest.next = more ? page.cursor : "";
        latest.complete = !more;
      }
      saveDay(latest);
      return latest;
    });
  }

  // quiet starts no more pages and cuts off the first pages in flight; the
  // cursor pages in flight go on.
  quiet() {
    this.controller.abort();
    this.openGate();
  }

  // stop cuts off every request. A cursor page cut off is lost, so its day
  // is marked to start over at once rather than look pending; if the lock
  // cannot be had at once, the pending mark lapses in
  // CALENDAR_PENDING_FRESH_MS instead. The time it ran is a floor under the
  // estimate, noted here and not when its request gives up: the call may be
  // over by then.
  stop() {
    this.controller.abort();
    this.cursorController.abort();
    this.openGate();
    const now = Date.now();
    for (const [token, { date, cursor, at }] of this.sending) {
      this.timeFloor(now - at);
      withDayLockNow(date, () => dropPendingNow(date, token, cursor));
    }
    this.sending.clear();
  }
}

// startCalendar starts reading today's calendar at once, so that media can
// have it under way while the details and the season list are read: today's
// first page, or the next page of a day read in part by an earlier call.
// cal.first settles with today's {date, dates}, or null. With
// options.cursors false, cursor pages wait until announceSeasons runs: until
// the show is known to have seasons to look for.
export function startCalendar(client, options = {}) {
  const cal = new Calendar(client, options);
  cal.done = cal.readDay("");
  return cal;
}

// announceSeasons notes on the seasons that are not out yet, and on the
// latest one, when the calendar has them, giving up after budgetMs with the
// notes found so far. options.calendar is a calendar from startCalendar
// already under way; without one, today's calendar is read here.
//
// As in the Go source, the days are searched in order, today first, and a
// season is matched by ID before title within a day. A match counts for
// sure once every day before it is read whole (or will not be read in this
// call), and, for a match by title, its own day too.
export async function announceSeasons(client, seasons, options = {}) {
  const out = seasons.map((s) => ({ ...s }));
  const wanted = [];
  for (let i = 0; i < out.length; i++) {
    if (!out[i].online || i === out.length - 1) {
      wanted.push(i);
    }
  }
  const cal = options.calendar || startCalendar(client);
  if (wanted.length === 0) {
    cal.stop();
    return out;
  }
  cal.allowCursors();

  const budgetMs =
    typeof options.budgetMs === "number" && options.budgetMs > 0
      ? options.budgetMs
      : CALENDAR_BUDGET_MS;
  let order = [];
  // match finds each wanted season's release and whether it is final.
  const match = () =>
    wanted.map((idx) => {
      let final = true;
      for (const date of order.length > 0 ? order : [...cal.days.keys()]) {
        const d = cal.days.get(date);
        const items = d?.items || [];
        const settled = Boolean(d?.settled);
        const id = byId(items, out[idx]);
        if (id) return { idx, release: id, final };
        const title = byTitle(items, out[idx]);
        if (title) return { idx, release: title, final: final && settled };
        if (!settled) final = false;
      }
      return { idx, release: null, final: final && order.length > 0 };
    });
  const unsure = (online) => match().some((m) => !m.final && out[m.idx].online === online);

  let timedOut = false;
  let timer = null;
  cal.deadlineAt = Date.now() + budgetMs;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve(null);
    }, budgetMs);
  });

  try {
    const today = await Promise.race([cal.first, deadline]);
    if (!today || cal.signal.aborted) return out;

    order = [today.date];
    for (const online of [false, true]) {
      if (!wanted.some((idx) => out[idx].online === online)) continue;
      for (const day of calendarDates(today.dates, today.date, online)) {
        if (!order.includes(day)) order.push(day);
      }
    }
    // Once every match is final no new page starts, but a cursor page in
    // flight is read to the end while there is time: cut off, it is lost.
    cal.onChange = () => {
      if (match().every((m) => m.final)) cal.quiet();
    };
    cal.onChange();

    // Today's pages go on in cal.done; the other days are read in order, at
    // most CALENDAR_PARALLEL of them at once, so at most CALENDAR_PARALLEL + 1
    // requests are in flight.
    const days = order.slice(1);
    let next = 0;
    const worker = async () => {
      while (next < days.length && !cal.signal.aborted) {
        const day = days[next++];
        if (!unsure(day < today.date)) {
          cal.settle(day);
          continue;
        }
        await cal.readDay(day);
      }
    };
    const workers = [cal.done];
    for (let i = 0; i < Math.min(CALENDAR_PARALLEL, days.length); i++) {
      workers.push(worker());
    }
    await Promise.race([Promise.allSettled(workers), deadline]);
    return out;
  } finally {
    clearTimeout(timer);
    cal.onChange = null;
    cal.stop();
    let unmatched = 0;
    for (const m of match()) {
      if (m.release) annotateSeason(out[m.idx], m.release);
      else unmatched++;
    }
    if (timedOut && unmatched > 0) {
      console.log(`[hongguo] season calendar: ${budgetMs}ms budget spent with ${unmatched} season(s) unmatched`);
    }
  }
}
