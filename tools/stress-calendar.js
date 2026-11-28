// Stress test of the calendar cache under concurrent opens, run by hand:
//
//   node tools/stress-calendar.js [runs] [parallel]
//
// Each run starts from an empty cache and opens a show with two seasons in
// ROUNDS rounds of OPENS opens at once, each open in a runtime of its own
// (test/runtimes.js), every calendar page taking 80 ms. After the rounds no
// day may be stuck: a record whose next cursor was already claimed, with no
// call reading it, would send nothing until it lapses. No cursor may be sent
// twice. Both paths run: with host.cache.add and without.
import { calendarServer } from "../test/fake-hongguo.js";
import { createRuntimes } from "../test/runtimes.js";

const TODAY = "20261127";
const DAYS = [TODAY, "20261128"];
const ROUNDS = 6;
const OPENS = 4;
const runs = Number(process.argv[2]) || 300;
const parallel = Number(process.argv[3]) || 8;

console.log = () => {}; // the plugin's logs

async function once(cacheAdd) {
  const server = calendarServer({ today: TODAY });
  const rt = createRuntimes({ handle: server.handle, cacheAdd });
  try {
    for (let round = 0; round < ROUNDS; round++) {
      await rt.warm(OPENS);
      await Promise.all(
        Array.from({ length: OPENS }, () => rt.call("media", { id: "7100000000000001" }).catch(() => null))
      );
    }
    const stuck = [];
    let pending = 0;
    for (const date of DAYS) {
      const rec = JSON.parse(rt.host.cache.get(`hongguo_cal:${date}`) || "null");
      if (rec?.pending) pending++;
      if (!rec?.next || rec.pending) continue;
      if (rt.host.cache.get(`hongguo_cal_cursor:${rt.host.crypto.md5(rec.next)}`)) stuck.push(date);
    }
    return { stuck, pending, twice: server.twice.length, sent: server.sent.length };
  } finally {
    await rt.close();
  }
}

for (const cacheAdd of [true, false]) {
  const t = Date.now();
  let done = 0;
  let stuckRuns = 0;
  let pendingRuns = 0;
  let twice = 0;
  let sent = 0;
  const worker = async () => {
    while (done < runs) {
      done++;
      const r = await once(cacheAdd);
      if (r.stuck.length > 0) stuckRuns++;
      if (r.pending > 0) pendingRuns++;
      twice += r.twice;
      sent += r.sent;
    }
  };
  await Promise.all(Array.from({ length: parallel }, worker));
  process.stdout.write(
    `${cacheAdd ? "with" : "without"} host.cache.add: ${runs} runs, ${stuckRuns} with a stuck day, ` +
      `${pendingRuns} with a pending mark left (it lapses in 10 s), ` +
      `${twice} cursors sent twice, ${sent} cursor pages in all, ${Math.round((Date.now() - t) / 1000)}s\n`
  );
  if (stuckRuns > 0 || twice > 0) process.exitCode = 1;
}
