// middleware/clientIp.js
//
// req.ip / req.ips 에서 포트를 뗀다.
//
// IIS(ARR) 가 X-Forwarded-For 에 "121.78.104.108:57401" 처럼 포트를 붙여 넘긴다(2026-12-01 홈페이지 통계에서 확인).
// 그대로 두면
//   · 요청 횟수 제한(rateLimit) : 접속마다 포트가 달라 같은 사람이 매번 다른 사람으로 세어진다(제한이 사실상 안 걸림)
//   · 사내 전용 API(ipAllow)    : 허용 IP 와 정확히 같지 않아 사내에서도 차단된다
//   · 홈페이지 통계 사내 IP 제외, 전자서명 동의 IP 기록 등도 포트가 섞인다
// 그래서 req.ip 자체를 고쳐 모든 곳에 한 번에 적용한다(express 가 trust proxy 로 고른 값에서 포트만 뗀다).

/** "1.2.3.4:5678" → "1.2.3.4", "[::1]:5678" → "::1". 포트가 없으면 그대로 */
const stripPort = (ip) => {
  if (typeof ip !== 'string') return ip;
  const v4 = ip.match(/^((?:::ffff:)?\d{1,3}(?:\.\d{1,3}){3}):\d+$/i);
  if (v4) return v4[1];
  const v6 = ip.match(/^\[([^\]]+)\]:\d+$/);
  if (v6) return v6[1];
  return ip;
};

/** app.request 의 ip / ips 게터를 감싸 포트를 뗀 값을 돌려주게 한다. express() 직후 한 번 부른다 */
const installClientIp = (app, express) => {
  const ipDesc = Object.getOwnPropertyDescriptor(express.request, 'ip');
  const ipsDesc = Object.getOwnPropertyDescriptor(express.request, 'ips');
  if (ipDesc?.get) {
    Object.defineProperty(app.request, 'ip', {
      configurable: true,
      enumerable: true,
      get() { return stripPort(ipDesc.get.call(this)); },
    });
  }
  if (ipsDesc?.get) {
    Object.defineProperty(app.request, 'ips', {
      configurable: true,
      enumerable: true,
      get() { return (ipsDesc.get.call(this) || []).map(stripPort); },
    });
  }
};

module.exports = { stripPort, installClientIp };
