/**
 * 홈페이지 접속 통계 — 수집(쓰기) 전용.
 *
 * 공개 사이트(www.baroyeon.net)의 src/utils/webStat.js 가 보내는 신호를 받아
 * WV2 DB 의 WEB_STAT_EVENT / WEB_STAT_VISITOR 에 쌓는다.
 * 읽기(집계·화면)는 CRM API 의 webStats.js 가 맡는다.
 *
 * ── 받는 신호 ────────────────────────────────────────────────────────────────
 *   enter  페이지 진입 → 행을 새로 만든다
 *   ping   머무는 중(60초마다) → 체류시간만 올린다
 *   leave  이탈 → 체류시간 확정 + 이탈시각 기록
 *
 * ── 거르는 것 ────────────────────────────────────────────────────────────────
 *   · 검색로봇·AI 크롤러·헤드리스 브라우저(프리렌더 포함) : User-Agent 로 판별
 *   · 사내 접속 : 사설 IP 대역 + 환경변수 WEB_STAT_EXCLUDE_IPS 에 적은 공인 IP
 *   걸러진 요청도 정상 응답(204)을 돌려준다. 브라우저에게 알릴 이유가 없고,
 *   오류를 돌려주면 콘솔만 지저분해진다.
 *
 * ── 본문 형식 ────────────────────────────────────────────────────────────────
 *   sendBeacon 이 CORS 사전요청을 못 하기 때문에 text/plain 으로 받는다.
 *   (application/json 으로 받으면 이탈 신호가 통째로 유실된다)
 *   그래서 req.body 가 문자열로 올 수 있고, 여기서 JSON 으로 푼다.
 *
 * ── 실패해도 되는 코드 ───────────────────────────────────────────────────────
 *   통계 수집이 사이트 이용을 막으면 안 되므로 어떤 오류도 사용자에게 올리지 않는다.
 *   기록에 실패하면 서버 로그만 남기고 204 로 끝낸다.
 */
const sql = require("mssql");
const { executeQuery } = require("../server/database");
const { logQueryError } = require("../utils/logError");
const { stripPort } = require("../middleware/clientIp");

/* ── 걸러낼 대상 ─────────────────────────────────────────────────────────── */

/* 검색로봇·AI 크롤러·자동화 브라우저. 프리렌더(puppeteer)는 HeadlessChrome 으로 잡힌다. */
const BOT_UA = /bot\b|crawler|spider|slurp|crawling|facebookexternalhit|bingpreview|headless|phantomjs|puppeteer|playwright|selenium|python-requests|axios\/|curl\/|wget|okhttp|java\/|go-http|libwww|scrapy|gptbot|oai-searchbot|chatgpt-user|claudebot|anthropic|perplexitybot|ccbot|bytespider|applebot|yeti|googleother/i;

/* 사설·루프백 대역. 인터넷에 열린 사이트라 이런 주소로 들어오면 사내 접속이다. */
const PRIVATE_IP = /^(::1|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/;

/**
 * 추가로 뺄 공인 IP. 환경변수에 쉼표로 적는다.
 *   WEB_STAT_EXCLUDE_IPS=203.0.113.7,203.0.113.8,211.45.67.
 * 점으로 끝나면 앞자리 일치(대역)로 본다.
 */
const EXCLUDE_IPS = String(process.env.WEB_STAT_EXCLUDE_IPS || "")
  .split(",")
  .map((v) => v.trim())
  .filter(Boolean);

const clientIp = (req) => {
  // trust proxy 설정에 따라 express 가 이미 실제 접속 IP를 골라 둔다.
  // IIS(ARR) 가 "121.78.104.108:57401" 처럼 포트를 붙여 넘긴다(2026-12-01 확인).
  // web.js 의 installClientIp 가 req.ip 에서 이미 떼지만, 사내 IP 제외가 걸리지 않으면 안 되므로 여기서도 한 번 더 뗀다.
  const ip = stripPort(String(req.ip || "")).replace(/^::ffff:/, "");
  return ip.slice(0, 45);
};

const isExcluded = (ip, ua) => {
  if (!ip) return false;
  if (BOT_UA.test(ua || "")) return true;
  if (PRIVATE_IP.test(ip)) return true;
  return EXCLUDE_IPS.some((rule) => (rule.endsWith(".") ? ip.startsWith(rule) : ip === rule));
};

/* ── 값 다듬기 ───────────────────────────────────────────────────────────── */

const str = (v, max) => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
};

const int = (v, min, max, def = 0) => {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(Math.max(n, min), max);
};

const KEY_RE = /^[A-Za-z0-9-]{8,36}$/;        // 브라우저가 만든 uuid 만 받는다
const CHANNELS = ["direct", "search", "sns", "ad", "referral"];
const DEVICES = ["pc", "mobile", "tablet"];

const oneOf = (v, list, def) => (list.includes(String(v)) ? String(v) : def);

/* 통계 경로에 남길 주소 값 - 경로별 허용 이름만(브라우저 src/utils/webStat.js 의 KEEP_QUERY_BY_PATH 와 같은 목록. 바꾸면 둘 다 고친다).
   러브 테스트 [시작하기] 버튼(?test=noble 등)을 구분해 보려는 것이다. 허용하지 않은 값·형식이 다른 값은 버린다 */
const KEEP_QUERY_BY_PATH = { "/events/lovetest": ["test", "step"] };   // step = 테스트 창 안의 단계
const QUERY_VALUE_OK = /^[A-Za-z0-9_-]{1,30}$/;

/** 통계 키로 쓸 경로. 브라우저에서도 맞추지만 서버에서 한 번 더 고정한다. */
const normPath = (v) => {
  const raw = String(v || "/");
  const [pathPart, queryPart = ""] = raw.split("#")[0].split(/\?(.*)/s);
  let p = String(pathPart || "/").toLowerCase();
  if (p[0] !== "/") p = `/${p}`;
  if (p.length > 1) p = p.replace(/\/+$/, "") || "/";
  const keep = KEEP_QUERY_BY_PATH[p];
  if (keep && queryPart) {
    const sp = new URLSearchParams(queryPart);
    const parts = keep
      .map((k) => [k, sp.get(k)])
      .filter(([, val]) => val && QUERY_VALUE_OK.test(val))
      .map(([k, val]) => `${k}=${val.toLowerCase()}`);
    if (parts.length) p = `${p}?${parts.join("&")}`;
  }
  return p.slice(0, 300);
};

/** 본문이 문자열(text/plain)로 와도 객체로 와도 같게 다룬다. */
const parseBody = (body) => {
  if (!body) return null;
  if (typeof body === "object") return body;
  try {
    return JSON.parse(String(body));
  } catch {
    return null;
  }
};

const ymdOf = (d) =>
  `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;

/* ── 처리 ────────────────────────────────────────────────────────────────── */

/** 페이지 진입 — 행을 새로 만들고 방문자 사전을 갱신한다. */
const handleEnter = async (b, ip) => {
  const now = new Date();
  const viewKey = str(b.vk, 36);
  const sessionKey = str(b.sk, 36);
  const visitorKey = str(b.uk, 36);

  if (!KEY_RE.test(viewKey || "") || !KEY_RE.test(sessionKey || "") || !KEY_RE.test(visitorKey || "")) return;

  const statYmd = ymdOf(now);
  const isNewSession = int(b.ns, 0, 1, 0);

  /* 같은 VIEW_KEY 가 두 번 오면(재시도 등) 조용히 넘어간다.
     VIEW_KEY 에 유니크 인덱스가 걸려 있어 그냥 INSERT 하면 키 중복으로 떨어진다. */
  const insertSql = `
    IF NOT EXISTS (SELECT 1 FROM dbo.WEB_STAT_EVENT WHERE VIEW_KEY = @vk)
    INSERT INTO dbo.WEB_STAT_EVENT
      (VIEW_KEY, SESSION_KEY, VISITOR_KEY, STAT_YMD, STAT_HOUR, PAGE_PATH, PAGE_TITLE,
       ENTER_AT, CHANNEL, REF_HOST, REFERRER, UTM_SOURCE, UTM_MEDIUM, UTM_CAMPAIGN,
       DEVICE, OS_NAME, BROWSER, SCREEN_W, IP)
    VALUES
      (@vk, @sk, @uk, @ymd, @hour, @path, @title,
       GETDATE(), @ch, @refh, @ref, @us, @um, @uc,
       @dev, @os, @br, @sw, @ip);
  `;

  const insertParams = [
    { name: "vk", type: sql.VarChar(36), value: viewKey },
    { name: "sk", type: sql.VarChar(36), value: sessionKey },
    { name: "uk", type: sql.VarChar(36), value: visitorKey },
    { name: "ymd", type: sql.Char(8), value: statYmd },
    { name: "hour", type: sql.TinyInt, value: now.getHours() },
    { name: "path", type: sql.NVarChar(300), value: normPath(b.path) },
    { name: "title", type: sql.NVarChar(200), value: str(b.title, 200) },
    { name: "ch", type: sql.VarChar(10), value: oneOf(b.ch, CHANNELS, "direct") },
    { name: "refh", type: sql.NVarChar(150), value: str(b.refh, 150) },
    { name: "ref", type: sql.NVarChar(500), value: str(b.ref, 500) },
    { name: "us", type: sql.NVarChar(100), value: str(b.us, 100) },
    { name: "um", type: sql.NVarChar(100), value: str(b.um, 100) },
    { name: "uc", type: sql.NVarChar(100), value: str(b.uc, 100) },
    { name: "dev", type: sql.VarChar(10), value: oneOf(b.dev, DEVICES, "pc") },
    { name: "os", type: sql.VarChar(20), value: str(b.os, 20) },
    { name: "br", type: sql.VarChar(20), value: str(b.br, 20) },
    { name: "sw", type: sql.SmallInt, value: int(b.sw, 0, 32767, 0) || null },
    { name: "ip", type: sql.VarChar(45), value: ip || null },
  ];

  await executeQuery(insertSql, insertParams);

  /* 방문자 사전 — 첫 방문일이 있어야 "신규 방문자"를 셀 수 있다.
     원본(WEB_STAT_EVENT)은 90일 뒤 지워지지만 이 표는 영구다.
     HOLDLOCK 은 같은 방문자의 동시 요청에서 중복 INSERT 가 나지 않게 한다. */
  const visitorSql = `
    MERGE dbo.WEB_STAT_VISITOR WITH (HOLDLOCK) AS T
    USING (SELECT @uk AS VISITOR_KEY) AS S
       ON T.VISITOR_KEY = S.VISITOR_KEY
    WHEN MATCHED THEN
      UPDATE SET LAST_YMD  = @ymd,
                 VISIT_CNT = T.VISIT_CNT + @ns,
                 PV_CNT    = T.PV_CNT + 1,
                 UPDATE_AT = GETDATE()
    WHEN NOT MATCHED THEN
      INSERT (VISITOR_KEY, FIRST_YMD, LAST_YMD, VISIT_CNT, PV_CNT)
      VALUES (@uk, @ymd, @ymd, 1, 1);
  `;

  await executeQuery(visitorSql, [
    { name: "uk", type: sql.VarChar(36), value: visitorKey },
    { name: "ymd", type: sql.Char(8), value: statYmd },
    { name: "ns", type: sql.Int, value: isNewSession },
  ]);
};

/**
 * 체류시간 갱신.
 * 신호가 순서를 바꿔 도착할 수 있으므로(ping 이 leave 보다 늦게 오는 등)
 * 항상 '더 큰 값'만 받아들여 시간이 거꾸로 줄어드는 일을 막는다.
 */
const handleStay = async (b, isFinal) => {
  const viewKey = str(b.vk, 36);
  if (!KEY_RE.test(viewKey || "")) return;

  const stay = int(b.stay, 0, 60 * 60, 0);   // 1시간 상한(브라우저와 같은 기준)

  const updateSql = `
    UPDATE dbo.WEB_STAT_EVENT
       SET STAY_SEC = CASE WHEN @stay > STAY_SEC THEN @stay ELSE STAY_SEC END,
           LEAVE_AT = CASE WHEN @final = 1 THEN GETDATE() ELSE LEAVE_AT END
     WHERE VIEW_KEY = @vk;
  `;

  await executeQuery(updateSql, [
    { name: "vk", type: sql.VarChar(36), value: viewKey },
    { name: "stay", type: sql.Int, value: stay },
    { name: "final", type: sql.Int, value: isFinal ? 1 : 0 },
  ]);
};

/* ── 진입점 ──────────────────────────────────────────────────────────────── */

const WEB_STAT = async (req, res) => {
  // 어떤 경우에도 본문 없이 204 로 끝낸다. 브라우저는 응답을 읽지 않는다.
  const done = () => {
    if (!res.headersSent) res.status(204).end();
  };

  try {
    const body = parseBody(req.body);
    if (!body) return done();

    const ip = clientIp(req);
    if (isExcluded(ip, req.headers["user-agent"])) return done();

    switch (String(body.t || "")) {
      case "enter":
        await handleEnter(body, ip);
        break;
      case "ping":
        await handleStay(body, false);
        break;
      case "leave":
        await handleStay(body, true);
        break;
      default:
        break;   // 모르는 신호는 무시
    }
  } catch (error) {
    // 사용자에게는 아무 일도 없었던 것처럼 넘긴다.
    logQueryError("WEB_STAT", error);
  }

  return done();
};

module.exports = { WEB_STAT };
