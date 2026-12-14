// middleware/ipAllow.js
//
// 사내 전용 API 를 접속 IP 로 제한한다.
//
// 랜딩 리드 목록(LeadList) 화면은 프론트에서 허용 IP 를 검사하지만, 그건 화면을 가릴 뿐
// API 는 주소만 알면 누구나 호출할 수 있었다. 같은 기준을 서버에서도 강제한다.
//
// 허용 IP 는 .env 의 INTERNAL_ALLOWED_IPS (쉼표 구분)로 바꾼다.
// 값이 없으면 프론트 화면에 이미 쓰던 두 개의 사무실 IP 를 기본으로 쓴다.
//
// [주의] req.ip 는 IIS(ARR)가 X-Forwarded-For 를 제대로 넘겨줘야 실제 접속자 IP 가 된다.
//        넘겨주지 않으면 모든 요청이 127.0.0.1 로 보여 전부 차단된다(안전한 쪽으로 실패).
//        배포 후 /api/_metrics/whoami 로 먼저 확인할 것.

const DEFAULT_IPS = ['121.66.237.141', '222.106.157.141'];

const normalize = (ip) => String(ip || '').trim().replace(/^::ffff:/, '');

const allowed = new Set(
  (process.env.INTERNAL_ALLOWED_IPS
    ? process.env.INTERNAL_ALLOWED_IPS.split(',')
    : DEFAULT_IPS
  ).map(normalize).filter(Boolean)
);

const internalOnly = (req, res, next) => {
  if (allowed.has(normalize(req.ip))) return next();
  console.warn(`⚠️ [internalOnly] 차단 ip=${normalize(req.ip)} path=${req.originalUrl}`);
  return res.status(403).json({
    RET_STAT: 'error',
    RET_DESC: '❌ 접근이 제한된 IP입니다.',
    RET_CODE: '0005',
  });
};

// E-매칭폼 인트라 링크(INTRA_LOGIN)용 사내 IP. 위 목록(본사)에 아래 지사 IP 를 더한다.
// 새 IP 는 .env 의 INTRA_ALLOWED_IPS(쉼표 구분)로도 추가할 수 있다. 폐기된 IP 는 여기서 지운다.
const BRANCH_IPS = [
  '125.186.108.186', // 충청지사 (2025-12-23)
  '119.204.76.116',  // 충청 이병현 (2026-01-27)
  '59.27.116.9',     // 충청 이병현 (2026-03-17)
  '116.46.159.244',  // 호남지사 (2026-03-19)
  '112.221.35.218',  // 호남지사 (2026-11-30)
  '115.93.46.238',   // 수원 (2026-06-02)
  '125.246.96.166',  // 부산 (2026-11-25)
  '112.216.89.226',  // 대구 (2026-12-08)
];
const intraAllowed = new Set([
  ...allowed,
  ...BRANCH_IPS,
  ...String(process.env.INTRA_ALLOWED_IPS || '').split(',').map(normalize).filter(Boolean),
]);
const isIntraIp = (ip) => intraAllowed.has(normalize(ip));

module.exports = { internalOnly, isIntraIp };
