// 팬 투표 중간 프로그램 (Netlify Function)
// - GET  /api/votes                         → 선수별 ▲▼ 투표 수
// - POST /api/votes {fighter, direction}    → 한 표 더하고, 그 선수의 새 투표 수를 돌려줌
// 투표 수는 Upstash Redis에 저장. 비밀번호(토큰)는 Netlify 환경변수에만 둠:
//   UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN

export const config = { path: "/api/votes" };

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

/** Upstash REST 파이프라인: 명령 여러 개를 한 번에 보내고 결과 배열을 받음 */
async function redis(commands) {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error("Redis 연결 정보가 없습니다 (환경변수 확인)");
  const res = await fetch(`${url.replace(/\/$/, "")}/pipeline`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(commands),
  });
  if (!res.ok) throw new Error(`Redis 응답 오류 ${res.status}`);
  const rows = await res.json();
  const failed = rows.find((r) => r.error);
  if (failed) throw new Error(`Redis 명령 오류: ${failed.error}`);
  return rows.map((r) => r.result);
}

/** HGETALL 결과([필드, 값, 필드, 값...])를 {필드: 숫자}로 */
function toCounts(flat) {
  const out = {};
  for (let i = 0; i + 1 < (flat?.length ?? 0); i += 2) out[flat[i]] = Number(flat[i + 1]) || 0;
  return out;
}

async function getAll() {
  const [up, down] = await redis([["HGETALL", KEY.up], ["HGETALL", KEY.down]]);
  const u = toCounts(up);
  const d = toCounts(down);
  return Object.fromEntries(FIGHTERS.map((name) => [name, { up: u[name] ?? 0, down: d[name] ?? 0 }]));
}

async function addVote(req, context) {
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

  const ip = context?.ip ?? req.headers.get("x-nf-client-connection-ip") ?? "unknown";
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

export default async (req, context) => {
  try {
    if (req.method === "GET") return json(await getAll());
    if (req.method === "POST") return await addVote(req, context);
    return json({ error: "지원하지 않는 요청" }, 405);
  } catch (e) {
    console.error(e);
    return json({ error: "투표 저장소에 연결하지 못했어요" }, 503);
  }
};
