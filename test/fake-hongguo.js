// A fake Hongguo server for the media calls of test/runtimes.js: device
// registration, the details and season list of a show with two seasons, and
// a 上新 calendar of three pages a day whose sessions the server keeps, so
// that a cursor sent twice is seen. Used by test/calendar.test.js and
// tools/stress-calendar.js. node --test also loads this file as a test of
// its own; it has none.
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// calendarServer answers with handle(url). sent lists the cursor pages
// asked for, twice those asked for twice. Each page takes pageMs(), 80 ms
// unless given.
export function calendarServer({ today, pageMs = () => 80 } = {}) {
  const TODAY = today;
  const sent = [];
  const twice = [];
  let sessions = 0;
  const used = new Set();
  const handle = async (u) => {
    const p = u.pathname;
    if (p.includes("/service/2/device_register/")) {
      await delay(10);
      return {
        body: { device_id_str: "7123456789012345678", install_id_str: "7123456789012345679", new_user: 1 },
        setCookies: ["ttreq=1$mock; Path=/"],
      };
    }
    if (p.includes("/novel/player/video_detail/v1/")) {
      await delay(30);
      return {
        body: {
          code: 0,
          data: {
            video_data: {
              series_id_str: "7100000000000001",
              series_title: "剧 第一季",
              episode_cnt: 1,
              is_multi_season: true,
              season_index: 1,
              video_list: [{ vid: "7100000000001001", vid_index: 1, duration: 90 }],
            },
          },
        },
      };
    }
    if (p.includes("/reading/bookapi/plan/v1/")) {
      await delay(20);
      return {
        body: {
          code: 0,
          data: [
            {
              show_type: 547,
              video_data: [
                { series_id: "7100000000000001", title: "剧 第一季", season_index: 1, episode_cnt: 60 },
                { series_id: "7100000000000002", title: "剧 第二季", season_index: 2, episode_cnt: 0 },
              ],
            },
          ],
        },
      };
    }
    if (p.includes("/reading/user/subscribe/list/v1/")) {
      const offset = Number(u.searchParams.get("offset") || 0);
      const session = u.searchParams.get("session_id") || `s${++sessions}`;
      const date = u.searchParams.get("target_date") || TODAY;
      const key = `${date}|${session}|${offset}`;
      if (offset > 0) {
        sent.push(key);
        if (used.has(key)) twice.push(key);
        used.add(key);
      }
      await delay(pageMs());
      const last = offset >= 30;
      return {
        body: {
          code: 0,
          data: {
            calendar_schema: { default_date: date, date_list: [TODAY, "20261128"] },
            has_more: !last,
            next_offset: offset + 15,
            session_id: session,
            subscribe_items:
              date === "20261128" && last
                ? [{ item_id: "7100000000000002", name: "剧 第二季", is_online: false, sub_info: "明天上线" }]
                : [{ item_id: `71000000000099${String(offset).padStart(2, "0")}`, name: `别的剧${offset}`, is_online: false }],
          },
        },
      };
    }
    throw new Error(`unexpected ${u}`);
  };
  return { handle, sent, twice, used };
}
