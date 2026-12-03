// 팬 투표 중간 프로그램 (Vercel Function, 주소: /api/votes)
// - GET  /api/votes                         → 선수별 ▲▼ 투표 수
// - POST /api/votes {fighter, direction}    → 한 표 더하고, 그 선수의 새 투표 수를 돌려줌
// 투표 수는 직접 만든 Redis에 저장. 접속 주소(비밀번호 포함)는 Vercel 환경변수에만 둠:
//   REDIS_URL  예: redis://default:비밀번호@호스트:6379  (TLS면 rediss://)

import { createClient } from "redis";

// 페이지(index.html)의 선수 명단과 같아야 함. 명단에 없는 이름은 받지 않음
const FIGHTERS = ["정한국", "카밀", "난딘에르덴", "박시원", "박어진", "문기범", "권아솔", "김정균"];
const DIRECTIONS = ["up", "down"];
const KEY = { up: "votes:up", down: "votes:down" };
// 같은 사람이 버튼을 마구 누르는 것을 막는 정도의 한도 (1분에 IP당)
// 휴대폰 통신사는 여러 사람이 같은 IP를 쓰기도 해서 넉넉하게 둠
const RATE_LIMIT_PER_MIN = 30;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });

// 함수가 따뜻할 때(연속 호출)는 연결을 다시 쓰도록 바깥에 둠
let clientPromise;

function getClient() {
  if (!clientPromise) {
    const url = process.env.REDIS_URL;
    if (!url) throw new Error("Redis 연결 정보가 없습니다 (REDIS_URL 확인)");
    const client = createClient({ url, socket: { connectTimeout: 5000 } });
    client.on("error", (e) => console.error("Redis 오류", e.message));
    clientPromise = client.connect().then(() => client).catch((e) => {
      clientPromise = undefined; // 다음 요청에서 다시 연결 시도
      throw e;
    });
  }
  return clientPromise;
}

/** 명령 여러 개를 한 번에 보내고 결과 배열을 받음 (같은 연결로 묶여서 감) */
async function redis(commands) {
  const client = await getClient();
  return Promise.all(commands.map((c) => client.sendCommand(c.map(String))));
}

/** HGETALL 결과를 {선수: 숫자}로. 연결 방식에 따라 [필드, 값, ...] 배열, Map, 객체로 올 수 있음 */
function toCounts(reply) {
  let pairs = [];
  if (Array.isArray(reply)) {
    for (let i = 0; i + 1 < reply.length; i += 2) pairs.push([reply[i], reply[i + 1]]);
  } else if (reply instanceof Map) {
    pairs = [...reply.entries()];
  } else if (reply && typeof reply === "object") {
    pairs = Object.entries(reply);
  }
  return Object.fromEntries(pairs.map(([k, v]) => [String(k), Number(String(v)) || 0]));
}

async function getAll() {
  const [up, down] = await redis([["HGETALL", KEY.up], ["HGETALL", KEY.down]]);
  const u = toCounts(up);
  const d = toCounts(down);
  return Object.fromEntries(FIGHTERS.map((name) => [name, { up: u[name] ?? 0, down: d[name] ?? 0 }]));
}

/** Vercel은 접속한 사람 IP를 x-forwarded-for 맨 앞에 넣어 줌 */
function clientIp(req) {
  const fwd = req.headers.get("x-forwarded-for");
  return (fwd && fwd.split(",")[0].trim()) || req.headers.get("x-real-ip") || "unknown";
}

async function addVote(req) {
  let body;
  try {
    body = await req.json();
  } catch {
    return json({ error: "잘못된 요청" }, 400);
  }
  const { fighter, direction } = body ?? {};
  if (!FIGHTERS.includes(fighter) || !DIRECTIONS.includes(direction)) {
    return json({ error: "선수나 방향이 올바르지 않아요" }, 400);
  }

  const ip = clientIp(req);
  const rlKey = `rl:${ip}:${Math.floor(Date.now() / 60000)}`;
  const [hits] = await redis([["INCR", rlKey], ["EXPIRE", rlKey, "120"]]);
  if (hits > RATE_LIMIT_PER_MIN) return json({ error: "잠시 뒤 다시 눌러 주세요" }, 429);

  const other = direction === "up" ? "down" : "up";
  const [mine, theirs] = await redis([
    ["HINCRBY", KEY[direction], fighter, "1"],
    ["HGET", KEY[other], fighter],
  ]);
  return json({ fighter, [direction]: Number(mine), [other]: Number(theirs) || 0 });
}

async function guard(run) {
  try {
    return await run();
  } catch (e) {
    console.error(e);
    return json({ error: "투표 저장소에 연결하지 못했어요" }, 503);
  }
}

export function GET() {
  return guard(async () => json(await getAll()));
}

export function POST(req) {
  return guard(() => addVote(req));
}
