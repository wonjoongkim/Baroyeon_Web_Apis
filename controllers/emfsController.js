const sql = require("mssql");
const { executeQuery: runQuery } = require("../server/database");

/* 매칭폼 테이블에는 NULL 을 받지 않는 칸(기본값 0 또는 '')이 많다. 비워 둔 항목을 NULL 로 보내면 DB 오류 515 로
   저장 전체가 실패하므로, 그때만 비워 둔 값을 기본값(글자 '', 숫자 0)으로 바꿔 한 번 더 실행한다.
   정상으로 저장되던 요청은 달라지지 않는다. */
async function executeQuery(query, params = []) {
  try {
    return await runQuery(query, params);
  } catch (err) {
    if (err?.number !== 515) throw err;
    const filled = params.map((p) => {
      if (p.value !== null && p.value !== undefined) return p;
      const type = p.type?.type ?? p.type;
      return { ...p, value: type === sql.Int || type === sql.TinyInt || type === sql.SmallInt ? 0 : '' };
    });
    console.warn(`[EMFS] 빈 값을 기본값으로 바꿔 다시 저장합니다: ${err.message}`);
    return runQuery(query, filled);
  }
}

/* 지우고 다시 넣는 저장을 한 번에 처리한다. 하나라도 실패하면 전부 되돌려서 기존 내용이 남는다.
   행마다 매개변수 이름 뒤에 번호를 붙여 한 묶음의 SQL 로 만든다. */
async function replaceRows(deleteSql, deleteParams, insertSql, rows) {
  const params = [...deleteParams];
  const inserts = rows.map((row, i) => {
    let text = insertSql;
    row.forEach((p) => {
      text = text.replace(new RegExp(`@${p.name}\\b`, 'g'), `@${p.name}_${i}`);
      params.push({ ...p, name: `${p.name}_${i}` });
    });
    return text;
  });
  await executeQuery(`
    SET XACT_ABORT ON;
    BEGIN TRAN;
    ${deleteSql}
    ${inserts.join('\n')}
    COMMIT TRAN;
  `, params);
}
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const loginLock = require("../middleware/loginLock");
const { isIntraIp } = require("../middleware/ipAllow");
require("dotenv").config();
const { getJwtSecret, JWT_ALGORITHMS, normalizeAppId } = require("../middleware/authMiddleware");

// EMFS 토큰 발급 (typ 로 일반/관리자 토큰과 구분, 알고리즘 고정, 비밀키 기본값 없음)
// 로그인 유지 시간 기본 12시간 (화면 안내문과 같게). 이어서 쓰는 회원이 중간에 로그인 만료로 저장을 못 하는 일을 줄인다. .env 의 EMFS_TOKEN_EXPIRES 로 바꿀 수 있다.
const signEmfsToken = (appId, expiresIn = process.env.EMFS_TOKEN_EXPIRES || "12h") =>
  jwt.sign({ APPID: appId, typ: "emfs" }, getJwtSecret(), { algorithm: JWT_ALGORITHMS[0], expiresIn });

// APP7 에서 클라이언트가 보내는 사진 참조(SAVE_FILE_NAME / YYYYMM)가 "내가 업로드한 파일" 형식인지 확인
const isValidPhotoRef = (appId, saveFile, yyyymm) =>
  new RegExp("^" + appId + "_\\d{1,2}\\.(jpg|jpeg|png|gif|pdf)$", "i").test(saveFile) &&
  /^\/xApp\/photo\/\d{6}$/.test(yyyymm);

// 진행 단계 계산 (로그인 / EMFS_CHK_SEL 공용)
//  '0' 동의서1 미작성 / 'a2' 동의서2 미작성 / 'a3' 동의서3 미작성 / 't1'~'t7' 첫 미작성 탭 / 't8' 모두 작성
const computeSteps = (u) => {
  const hasAgree1 = u.U_AGREE1 == 1 || u.U_AGREE2 == 1 || u.U_AGREE3 == 1;
  const hasAgree2 = u.U_AGREE6 == 1 || u.U_AGREE7 == 1 || (u.M_DATE_ADD || '').length > 0 || (u.UNAMESIGN_ADD || '').length > 0;
  const hasAgree3 = u.U_AGREE5 == 1 || (u.U_AGREE5_DT || '').length > 0 || (u.INSERT_IP || '').length > 0 || (u.M_DATE || '').length > 0 || (u.UNAMESIGN || '').length > 0;

  if (!hasAgree1) return '0';
  if (hasAgree1 && !hasAgree2) return 'a2';
  if (hasAgree1 && hasAgree2 && !hasAgree3) return 'a3';

  const taps = [u.TAPMENU1, u.TAPMENU2, u.TAPMENU3, u.TAPMENU4, u.TAPMENU5, u.TAPMENU6, u.TAPMENU7];
  const firstZeroIdx = taps.findIndex(v => Number(v) === 0);
  if (firstZeroIdx >= 0) return `t${firstZeroIdx + 1}`;
  return 't8';
};

//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
//############################################################
//#####               비밀번호 해싱 함수 Start            #####
//############################################################
async function hashPassword(password) {
  const saltRounds = 10;
  return bcrypt.hash(password, saltRounds);
}
//############################################################
//#####                비밀번호 해싱 함수 End             #####
//############################################################
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓

//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
//#############################################################
//#############           Common Start          ###############
//#############################################################

//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
// 파일 업로드
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓

// YYYYMM 폴더명 생성 함수
const getYYYYMM = () => {
  const now = new Date();
  return `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}`;
};

// ── 파일 시그니처(매직바이트) 검사 ───────────────────────────────
// 확장자/Content-Type 은 클라이언트가 마음대로 쓸 수 있다. 실제 파일 앞부분으로 판별한다.
const sniffFileType = async (filePath) => {
  const fh = await fs.promises.open(filePath, "r");
  try {
    const buf = Buffer.alloc(12);
    await fh.read(buf, 0, 12, 0);
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
    if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
    if (buf.slice(0, 4).toString("latin1") === "GIF8") return "gif";
    if (buf.slice(0, 5).toString("latin1") === "%PDF-") return "pdf";
    return null;
  } finally {
    await fh.close();
  }
};

const EXT_ALLOWED = ["jpg", "jpeg", "png", "pdf", "gif"];
const EXT_GROUP = { jpg: "jpg", jpeg: "jpg", png: "png", gif: "gif", pdf: "pdf" };
const MAX_PHOTO_MB = Number(process.env.EMFS_PHOTO_MAX_MB || 40);

const safeUnlink = async (p) => {
  try { if (p) await fs.promises.unlink(p); } catch (_) { /* 이미 없으면 무시 */ }
};

// rename 이 드라이브가 다른 경우(EXDEV) 실패하므로 복사 후 삭제로 대체한다.
const moveFile = async (from, to) => {
  try {
    await fs.promises.rename(from, to);
  } catch (e) {
    if (e.code !== "EXDEV") throw e;
    await fs.promises.copyFile(from, to);
    await safeUnlink(from);
  }
};

// 본인 APPID 는 항상 토큰에서 가져온다 (본문 값은 신뢰하지 않는다).
const ownAppId = (req) => normalizeAppId(req.user && req.user.APPID);

const EMFS_FILEUPLOAD = async (req, res) => {
  const files = req.files || [];
  const tempPath = files[0] && files[0].path;
  const fail = async (status, code, desc) => {
    await safeUnlink(tempPath); // 거부된 파일이 임시폴더에 쌓이지 않게 지운다
    return res.status(status).json({ RET_DATA: null, RET_DESC: desc, RET_CODE: code });
  };

  try {
    const idx = Number(req.body.FileType);
    const appId = ownAppId(req);

    if (!Number.isInteger(idx) || idx < 0 || idx > 19) {
      return fail(400, "1005", "유효하지 않은 FileType 입니다.");
    }
    if (files.length === 0) {
      return fail(400, "1001", "업로드할 파일이 없습니다.");
    }

    const basePath = process.env.FILEUPLOAD_SAVE_PATH_MAPPINGAPP;
    if (!basePath) {
      console.error("FILEUPLOAD_SAVE_PATH_MAPPINGAPP 미설정");
      return fail(500, "1003", "서버 설정 오류");
    }

    const file = files[0];
    if (!file.path) return fail(500, "1004", "서버 설정 오류");

    // 1) 확장자 허용 목록
    const File_Ext = path.extname(file.originalname || "").slice(1).toLowerCase();
    if (!EXT_ALLOWED.includes(File_Ext)) {
      return fail(400, "1002", "허용되지 않은 파일 형식입니다.");
    }

    // 2) 용량
    if (file.size > MAX_PHOTO_MB * 1024 * 1024) {
      return fail(400, "1006", `파일 용량은 ${MAX_PHOTO_MB}MB 이하여야 합니다.`);
    }

    // 3) 실제 내용 검사 — 확장자와 파일 내용이 일치해야 한다 (위장 업로드 차단)
    const real = await sniffFileType(file.path);
    if (!real || real !== EXT_GROUP[File_Ext]) {
      return fail(400, "1007", "파일 내용이 확장자와 일치하지 않습니다.");
    }

    // 저장 위치: <루트>/<YYYYMM>/<APPID>_<idx>.<ext>  (파일명은 서버가 만든다)
    const yyyymm = getYYYYMM();
    const targetDir = path.join(basePath, yyyymm);
    await fs.promises.mkdir(targetDir, { recursive: true });

    const newFileName = `${appId}_${idx}.${File_Ext}`;
    const newFilePath = path.join(targetDir, newFileName);

    // 같은 슬롯에 확장자만 다른 이전 파일이 남지 않도록 정리
    for (const ext of EXT_ALLOWED) {
      if (ext !== File_Ext) await safeUnlink(path.join(targetDir, `${appId}_${idx}.${ext}`));
    }

    await moveFile(file.path, newFilePath);

    // 서버의 절대경로는 클라이언트에 내려주지 않는다.
    const insertedFiles = {};
    insertedFiles[idx] = {
      FILE_PATH: `${yyyymm}/${newFileName}`,
      FULL_FILE_URL: `${yyyymm}/${newFileName}`,
      ORG_FILE_NAME: path.basename(file.originalname || ""),
      SAVE_FILE_NAME: newFileName,
      YYYYMM: "/xApp/photo/" + yyyymm,
    };

    return res.status(200).json({
      RET_STAT: "success",
      RET_DESC: "✅ 파일 업로드 성공",
      RET_CODE: "0000",
      RET_DATA: insertedFiles,
    });
  } catch (err) {
    console.error("파일 저장 중 오류 발생:", err);
    await safeUnlink(tempPath);
    return res.status(500).json({
      RET_STAT: "error",
      RET_DESC: "❌ 서버 오류 발생",
      RET_CODE: "1000",
    });
  }
};

//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
// 파일 삭제
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
// 경로 조작(../) 방지: 클라이언트가 보낸 FilePath/FileName 을 그대로 쓰지 않고
//  - 파일명은 "<내APPID>_<숫자>.<허용확장자>" 형식만 허용
//  - 폴더는 FilePath 의 마지막 6자리 숫자(YYYYMM)만 취해 서버가 경로를 조립
//  - 최종 경로가 저장 루트 안인지 한 번 더 확인
const EMFS_FILEDELETE = async (req, res) => {
  try {
    const { FileName, FilePath, FileType } = req.body;
    const appId = ownAppId(req);

    if (!FilePath || !FileName) {
      return res.status(400).json({ RET_DATA: null, RET_DESC: "필수 값이 누락되었습니다.", RET_CODE: "1001" });
    }

    const typeNum = Number(FileType);
    if (!Number.isInteger(typeNum) || typeNum < 0 || typeNum > 19) {
      return res.status(400).json({ RET_DATA: null, RET_DESC: "유효하지 않은 FileType 입니다.", RET_CODE: "1005" });
    }

    const nameMatch = /^(\d{6})_(\d{1,2})\.(jpg|jpeg|png|gif|pdf)$/i.exec(String(FileName));
    if (!nameMatch || nameMatch[1] !== appId) {
      return res.status(403).json({ RET_DATA: null, RET_DESC: "삭제할 수 없는 파일입니다.", RET_CODE: "1008" });
    }

    const monthMatch = /(?:^|[\\/])(\d{6})$/.exec(String(FilePath).replace(/[\\/]+$/, ""));
    if (!monthMatch) {
      return res.status(400).json({ RET_DATA: null, RET_DESC: "유효하지 않은 경로입니다.", RET_CODE: "1009" });
    }

    const basePath = process.env.FILEUPLOAD_SAVE_PATH_MAPPINGAPP;
    if (!basePath) {
      console.error("FILEUPLOAD_SAVE_PATH_MAPPINGAPP 미설정");
      return res.status(500).json({ RET_DATA: null, RET_DESC: "서버 설정 오류", RET_CODE: "1003" });
    }
    const root = path.resolve(basePath);
    const deletePath = path.resolve(root, monthMatch[1], String(FileName));
    if (!deletePath.startsWith(root + path.sep)) {
      return res.status(403).json({ RET_DATA: null, RET_DESC: "삭제할 수 없는 파일입니다.", RET_CODE: "1008" });
    }

    // DB: 내 APPID 의 해당 슬롯만 삭제
    const Query = ` DELETE [baroyeon_crm].[dbo].APPMEMBERPROFILE5_PHOTO WHERE APPID = @EMFS_APPID AND P_TYPE = @P_TYPE `;
    await executeQuery(Query, [
      { name: "EMFS_APPID", type: sql.VarChar(20), value: appId },
      { name: "P_TYPE", type: sql.TinyInt, value: typeNum },
    ]);

    // 실제 파일 삭제
    try {
      await fs.promises.unlink(deletePath);
    } catch (err) {
      if (err.code !== "ENOENT") {
        console.error("❌ 파일 삭제 중 오류:", err);
        return res.status(500).json({ RET_DATA: null, RET_DESC: "❌ 파일 삭제 중 오류가 발생했습니다.", RET_CODE: "1002" });
      }
    }

    return res.status(200).json({ RET_DESC: "✅ 파일 삭제 완료", RET_CODE: "0000", RET_DATA: "" });
  } catch (err) {
    console.error("❌ 파일 삭제 중 예외 발생:", err);
    // 내부 오류 메시지는 클라이언트에 노출하지 않는다.
    return res.status(500).json({ RET_DATA: null, RET_DESC: "❌ 서버 오류 발생", RET_CODE: "1000" });
  }
};

//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
// 직업 코드
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
const EMFS_JOB = async (req, res) => {
  try {
    // 직업
    const query = ` SELECT CODEKEY, CODEVALUE FROM [baroyeon_crm].[dbo].XCODELIST WHERE DEPTH = '1' AND CODEGROUP = 'jcd' AND LIVEDATE IS NULL ORDER BY CODEKEY ASC`
    const JobInfo = await executeQuery(query);

    return res.status(200).json({
        RET_DESC: "✅ 정보 조회 성공",
        RET_CODE: "0000",
        RET_DATA: JobInfo,
      });
  } catch (err) {   
    console.error("❌ EMFS_JOB 오류:", err);
    // 에러 처리
    res.status(500).json({
      RET_DATA: null,
      RET_DESC: "❌ 서버 오류 발생",
      RET_CODE: "1000",
    });
  }
}

//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
// 직업 상세 코드
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
const EMFS_JOBDETAIL = async (req, res) => {
  const { JOBCODE } = req.body;
  try {
    // 직업 상세
    const query = `SELECT CODEKEY, CODEVALUE, DEPTH FROM [baroyeon_crm].[dbo].XCODELIST WHERE DEPTH <> '1' AND CODEGROUP = 'jcd' AND LEFT(CODEKEY, 2) = LEFT(@JOBCODE, 2) AND LIVEDATE IS NULL ORDER BY SORT ASC`
    const params = [{ name: "JOBCODE", type: sql.VarChar, value: JOBCODE }];
    const JobDetail = await executeQuery(query, params);

    if (!JobDetail) {
      return res.status(404).json({
        RET_DESC: "❌ 직업 정보를 찾을 수 없습니다.",
        RET_CODE: "4003",
        RET_DATA: null,
      });
    }

    return res.status(200).json({
      RET_DESC: "✅ 정보 조회 성공",
      RET_CODE: "0000",
      RET_DATA: JobDetail,
    });
  } catch (err) {
    res.status(500).json({
      RET_DATA: null,
      RET_DESC: "❌ 서버 오류 발생",
      RET_CODE: "1000",
    });
  }
}

//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
// 최종학력
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
const EMFS_SCHOOL = async (req, res) => {
  try {
    const query = ` SELECT CODEKEY, CODEVALUE FROM [baroyeon_crm].[dbo].XCODELIST WHERE CODEGROUP = 'school' AND DEPTH = '1' AND LIVEDATE IS NULL; `;
    const SchoolInfo = await executeQuery(query);

    return res.status(200).json({
        RET_DESC: "✅ 정보 조회 성공",
        RET_CODE: "0000",
        RET_DATA: SchoolInfo,
      });
  } catch (err) {
    res.status(500).json({
      RET_DATA: null,
      RET_DESC: "❌ 서버 오류 발생",
      RET_CODE: "1000",
    });
  }
}

//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
// 희망상대 - 코드검색
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
// 코드 목록(직업·종교·학력…)은 회원과 무관하고 거의 바뀌지 않는데, 회원이 희망상대 화면을 열 때마다 7번씩 DB 를 조회했다.
// 그리고 항목마다 회원의 선택값을 찾는 하위 조회(CODEKEY_DATA)까지 붙어 있었지만 화면은 그 값을 쓰지 않는다(선택값은 EMFS_APP5_SEL 이 준다).
// → 하위 조회를 없애고, 코드 그룹별 결과를 10분간 서버 메모리에 보관한다. (코드가 바뀌면 최대 10분 뒤 반영된다)
const codesCache = new Map(); // CodeGroup -> { at, rows }
const CODES_TTL_MS = 10 * 60 * 1000;
const CODES_CACHE_MAX = 50; // 임의의 CodeGroup 값으로 메모리가 늘지 않게 상한을 둔다

const EMFS_CODES = async (req, res) => {
  try {
    const { CodeGroup } = req.body;

    const query = ` SELECT CODEKEY, CODEVALUE, DEPTH
              FROM [baroyeon_crm].[dbo].XCODELIST WHERE DEPTH = '1' AND CODEGROUP =  @CODEGROUP AND LIVEDATE IS NULL ORDER BY SORT `
    const CodeParams = [
      { name: 'CODEGROUP', type: sql.VarChar, value: CodeGroup },
    ];
    const cacheKey = String(CodeGroup ?? '');
    const hit = codesCache.get(cacheKey);
    let CodeInfo;
    if (hit && Date.now() - hit.at < CODES_TTL_MS) {
      CodeInfo = hit.rows;
    } else {
      const t0 = Date.now();
      CodeInfo = await executeQuery(query, CodeParams);
      const ms = Date.now() - t0;
      if (ms > 1000) console.warn(`[EMFS_CODES] 조회가 느립니다 group=${cacheKey} ${ms}ms`);
      if (Array.isArray(CodeInfo) && CodeInfo.length > 0) {
        if (codesCache.size >= CODES_CACHE_MAX) codesCache.clear();
        codesCache.set(cacheKey, { at: Date.now(), rows: CodeInfo });
      }
    }
    
    return res.status(200).json({
          RET_DESC: "✅ 정보 조회 성공",
          RET_CODE: "0000",
          RET_DATA: CodeInfo,
    });
  } catch (err) {
    res.status(500).json({
      RET_DATA: null,
      RET_DESC: "❌ 서버 오류 발생",
      RET_CODE: "1000",
    });
  }
}

//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
// 희망상대 - 중요순위 코드
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
const EMFS_IMPORTANT = async (req, res) => {
  try {
    // query = ` SELECT CODEKEY, CODEVALUE FROM [baroyeon_crm].[dbo].xCodeList WHERE CODEGROUP = 'important' AND DEPTH = '1' AND LIVEDATE IS NULL ORDER BY SORT `
    const query = ` SELECT CODEKEY, CODEVALUE FROM [baroyeon_crm].[dbo].xCodeList WHERE CODEGROUP = 'important' AND CODEKEY IN ('1','2','4','6','10','11') ORDER BY SORT `
    const CodeInfo = await executeQuery(query);
    
    return res.status(200).json({
          RET_DESC: "✅ 정보 조회 성공",
          RET_CODE: "0000",
          RET_DATA: CodeInfo,
    });
  } catch (err) {
    res.status(500).json({
      RET_DATA: null,
      RET_DESC: "❌ 서버 오류 발생",
      RET_CODE: "1000",
    });
  }
}

//#############################################################
//#############           Common End            ###############
//#############################################################
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓


//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
//#############################################################
//#####           E-매칭폼 회원정보 체크 Start            ######
//#############################################################
const EMFS_CHK = async (req, res) => {
try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({
        RET_DESC: "❌ 토큰이 없습니다.",
        RET_CODE: "4001",
        RET_DATA: null,
      });
    }

    const token = authHeader.split(" ")[1];

    let decoded;
    try {
      decoded = jwt.verify(token, getJwtSecret(), { algorithms: JWT_ALGORITHMS });
    } catch (err) {
      if (err.name === "TokenExpiredError") {
        return res.status(401).json({
          RET_DESC: "❌ 토큰이 만료되었습니다.",
          RET_CODE: "3001",
          RET_DATA: null,
        });
      } else {
        return res.status(403).json({
          RET_DESC: "❌ 유효하지 않은 토큰입니다.",
          RET_CODE: "4004",
          RET_DATA: null,
        });
      }
    }

    const APPID = decoded.APPID;

    if (!APPID) {
      return res.status(400).json({
        RET_DESC: "❌ APPID 정보가 없습니다.",
        RET_CODE: "4002",
        RET_DATA: null,
      });
    }

    const query = `SELECT APPID FROM [baroyeon_crm].[dbo].APPMEMBER WHERE APPID = @APPID`;
    const params = [{ name: "APPID", type: sql.VarChar, value: APPID }];
    const [userInfo] = await executeQuery(query, params);

    if (!userInfo) {
      return res.status(404).json({
        RET_DESC: "❌ 사용자 정보를 찾을 수 없습니다.",
        RET_CODE: "4003",
        RET_DATA: null,
      });
    }

    return res.status(200).json({
      RET_DESC: "✅ 정보 조회 성공",
      RET_CODE: "0000",
      RET_DATA: userInfo,
    });
  } catch (err) {
   
    res.status(500).json({
      RET_DATA: null,
      RET_DESC: "❌ 서버 오류 발생",
      RET_CODE: "1000",
    });
  }
}
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
//#############################################################
//#####           E-매칭폼 회원정보 체크 End               ######
//#############################################################



//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
//#############################################################
//#####           E-매칭폼 준회원 체크 Start              ######
//#############################################################
const EMFS_LOGIN = async (req, res) => {
  try {
    const {
      Emfs_Name,        // 이름
      Emfs_IdNumberF,   // 주민번호 앞자리
      Emfs_IdNumberB,   // 주민번호 뒷자리
      Emfs_HandPhone,   // 휴대폰 번호 (예: 010-1234-5678)
      Emfs_Nationality  // 국가
    } = req.body;

    // ─────────────────────────────────────────
    // 1) 유효성 검사
    // ─────────────────────────────────────────
    if (!Emfs_Name || !Emfs_IdNumberF || !Emfs_IdNumberB || !Emfs_HandPhone || !Emfs_Nationality) {
      return res.status(200).json({
        RET_DATA: null,
        RET_DESC: "❌ 이름, 주민번호, 휴대폰번호, 국가선택은 필수입니다.",
        RET_CODE: "1001"
      });
    }

    // 국가명 → 코드 매핑 (미정의 국가 가드)
    const nationalityMap = { "대한민국": 0, "시민권자": 1, "영주권자": 2 };
    const nationalityInt = nationalityMap[Emfs_Nationality];
    if (nationalityInt == null) {
      return res.status(200).json({
        RET_DATA: null,
        RET_DESC: "❌ 지원하지 않는 국가입니다.",
        RET_CODE: "1003"
      });
    }

    // 전화번호 형식 검증
    const phoneRaw = String(Emfs_HandPhone || '').trim();
    if (!/^\d{2,3}-\d{3,4}-\d{4}$/.test(phoneRaw)) {
      return res.status(200).json({
        RET_DATA: null,
        RET_DESC: "❌ 유효하지 않은 전화번호 형식입니다. 예) 010-1234-5678",
        RET_CODE: "1002"
      });
    }
    const [Phone1] = phoneRaw.split('-');

    // ─────────────────────────────────────────
    // 2) 메인 쿼리: 전화번호+이름으로 회원 조회
    // ─────────────────────────────────────────
    // 생년월일(앞 6자리) / 성별자리(뒷 첫자리) 형식 확인
    const birthStr = String(Emfs_IdNumberF).trim();
    const backFirst = String(Emfs_IdNumberB).trim().charAt(0);
    if (!/^\d{6}$/.test(birthStr) || !/^\d$/.test(backFirst)) {
      return res.status(200).json({
        RET_DATA: null,
        RET_DESC: "❌ 주민번호 형식이 올바르지 않습니다.",
        RET_CODE: "1001"
      });
    }

    // 이름은 공백을 모두 제거해 비교한다 ("김 철수" / "김철수" 차이 흡수)
    const nameNorm = String(Emfs_Name).replace(/\s+/g, '');

    // 같은 이름+전화번호로 연속 실패하면 잠시 잠근다 (IP를 바꿔가며 하는 대입 공격 방어)
    // 이름·번호를 바꿔 가며 대입하는 것도 막는다: 한 IP 의 실패가 많으면 잠시 제한 (통신사 공용 IP 를 고려해 넉넉히)
    const ipKey = `ip:${req.ip}`;
    const lockLeft = loginLock.lockedFor(nameNorm, phoneRaw) || loginLock.lockedFor(ipKey, '');
    if (lockLeft > 0) {
      return res.status(200).json({
        RET_DATA: null,
        RET_DESC: `❌ 로그인 시도가 여러 번 실패하여 잠시 제한되었습니다. ${Math.ceil(lockLeft / 60000)}분 후 다시 시도해 주세요. 계속 어려우시면 담당 상담사에게 문의해 주세요.`,
        RET_CODE: "2003"
      });
    }

    const params = [
      { name: 'Phone1Input', type: sql.VarChar, value: Phone1 },
      { name: 'RawPhoneInput', type: sql.VarChar, value: phoneRaw },
      { name: 'NameNorm', type: sql.VarChar, value: nameNorm },
    ];

    const PHONE_DECL = `
      DECLARE @Phone2 VARCHAR(10), @Phone3 VARCHAR(10), @FullPhone VARCHAR(20);
      SET @Phone2 = [baroyeon_crm].[dbo].UFN_GetHopeMaxLicense('2', '2', @RawPhoneInput);
      SET @Phone3 = [baroyeon_crm].[dbo].UFN_GetHopeMaxLicense('2', '3', @RawPhoneInput);
      SET @FullPhone = @Phone1Input + '-' + @Phone2 + '-' + @Phone3;
    `;
    const PHONE_COLS = ['b.tel_hand','b.tel_home','b.tel_etc_a','b.tel_etc_b','b.tel_etc_c',
                        'b.cust_tel_hand','b.cust_tel_home','b.cust_tel_etc_a','b.cust_tel_etc_b','b.cust_tel_etc_c'];
    const PHONE_MATCH = `LEN(@FullPhone) > 8 AND (${PHONE_COLS.map(c => `${c} = @FullPhone`).join(' OR ')})`;
    const NAME_MATCH = `REPLACE(a.uname, ' ', '') = @NameNorm`;
    const selectBase = (top) => `
      SELECT TOP ${top} a.idx, b.aid, a.last_counsel, a.state, a.c_manager AS counselor, a.network,
             a.cust_idx, a.uname, a.jumin1, a.jumin2, a.sex, a.married
      FROM [baroyeon_crm].[dbo].Asso_mem a
      INNER JOIN [baroyeon_crm].[dbo].baro_a001 b WITH (NOLOCK) ON a.idx = b.aid`;

    // 가입회원 매칭: 이름 + 전화번호만 확인한다. (이름은 공백 차이만 무시)
    // 대부분 본인 휴대폰(tel_hand / cust_tel_hand)으로 등록돼 있어 이 두 칸만 먼저 찾는다.
    // 10개 칸을 OR 로 훑는 조회는 느려서, 동시 접속이 몰리면 DB 연결이 부족해 간헐 오류가 날 수 있다.
    // 못 찾으면 예전처럼 10개 칸 전부로 다시 찾는다(찾는 범위는 예전과 같다).
    const t0 = Date.now();
    const PHONE_MATCH_FAST = `LEN(@FullPhone) > 8 AND (b.tel_hand = @FullPhone OR b.cust_tel_hand = @FullPhone)`;
    let rows = await executeQuery(
      PHONE_DECL + selectBase(1) + ` WHERE ${PHONE_MATCH_FAST} AND ${NAME_MATCH};`,
      params
    );
    if (!rows || rows.length === 0) {
      rows = await executeQuery(
        PHONE_DECL + selectBase(1) + ` WHERE ${PHONE_MATCH} AND ${NAME_MATCH};`,
        params
      );
    }
    const lookupMs = Date.now() - t0;
    if (lookupMs > 1500) console.warn(`[EMFS_LOGIN] 회원 조회가 느립니다: ${lookupMs}ms`);
    const user = rows && rows[0];

    if (!user) {
      loginLock.recordFail(nameNorm, phoneRaw);
      loginLock.recordFail(ipKey, '', Number(process.env.EMFS_LOGIN_IP_MAX_FAILS || 50));
      return res.status(200).json({
        RET_DATA: null,
        RET_DESC: "❌ 입력하신 정보와 일치하는 가입회원이 없습니다. 상담 시 등록된 이름·전화번호와 다를 수 있으니 확인 후 다시 시도하시거나, 담당 상담사에게 문의해 주세요.",
        RET_CODE: "2000"
      });
    }

    // ─────────────────────────────────────────
// 3) 이름+주민번호로 APPMEMBER 조회
// ─────────────────────────────────────────
const Query_S = PHONE_DECL + `
SELECT TOP 1 APPID, TAPMENU1, TAPMENU2, TAPMENU3, TAPMENU4, TAPMENU5, TAPMENU6, TAPMENU7, STEP,
       U_AGREE1, U_AGREE2, U_AGREE3, U_AGREE4,
       U_AGREE6, U_AGREE7, M_DATE_ADD, UNAMESIGN_ADD,
       U_AGREE5, U_AGREE5_DT, INSERT_IP, M_DATE, UNAMESIGN
FROM [baroyeon_crm].[dbo].APPMEMBER
WHERE (
        ASSO_IDX = @AssoIdx
        -- 상담번호가 비어 있는 옛 신청서, 또는 같은 전화번호로 다시 상담 등록된 본인의 신청서만 이름으로 잇는다.
        -- (이름+생년월일만으로 찾으면 동명이인의 신청서가 열린다)
        OR (UNAME = @Uname AND (ISNULL(ASSO_IDX, 0) = 0 OR ASSO_IDX IN (
              SELECT b.aid FROM [baroyeon_crm].[dbo].baro_a001 b WITH (NOLOCK)
              WHERE b.tel_hand = @FullPhone OR b.cust_tel_hand = @FullPhone)))
      ) AND RIGHT('000000' + LTRIM(RTRIM(REPLACE(JUMIN1, '-', ''))), 6) = @Jumin1
ORDER BY APPID DESC
`;

const juminParams = [
...params,
{ name: 'Uname', type: sql.VarChar, value: user.uname },
{ name: 'AssoIdx', type: sql.Int, value: user.idx },
{ name: 'Jumin1', type: sql.VarChar, value: birthStr }, // 문자열 비교 - 옛 데이터에 '9109+8' 같은 숫자 아닌 값이 있어 int 비교는 변환 오류가 난다
];

const [user_chk] = await executeQuery(Query_S, juminParams);

// 완료/미완료 판단 : TAPMENU1~7 + STEP 이 모두 '1' 이면 직전 매칭폼을 다 작성한 것으로 본다.
const allOnes = !!user_chk && [1,2,3,4,5,6,7].every(i => Number(user_chk[`TAPMENU${i}`] ?? 0) === 1);
const stepIsOne = !!user_chk && Number(user_chk.STEP ?? 0) === 1;
const isCompleted = allOnes && stepIsOne;

// 새 APPID 생성 + INSERT
// 예전에는 MAX+1 조회와 INSERT 가 따로 실행되어, 동시에 두 명이 로그인하면 같은 APPID 가
// 발급되고 두 사람의 매칭폼 데이터가 하나로 섞일 수 있었다. 한 배치 안에서 잠금을 잡고 처리한다.
const insertNewAppMember = async () => {
// 뒷자리는 UI 정책상 첫 자리만 의미 → '첫자리 + 000000'로 저장
const jumin2Composed = backFirst + '000000';
const Query_I = `
  SET XACT_ABORT ON;
  BEGIN TRAN;
  DECLARE @NewAppId VARCHAR(6);
  SELECT @NewAppId = RIGHT('000000' + CAST(ISNULL(MAX(APPID), 0) + 1 AS VARCHAR), 6)
    FROM [baroyeon_crm].[dbo].APPMEMBER WITH (UPDLOCK, HOLDLOCK);
  INSERT INTO [baroyeon_crm].[dbo].APPMEMBER
  (APPID, ASSO_IDX, FORMTYPE, UNAME, JUMIN1, JUMIN2, SEX, FOREIGN_TYPE, FOREIGN_COUNTRY, STEP, REGDATE, REGTIME)
  VALUES
  (
    @NewAppId, @ASSO_IDX, 'C', @UNAME, @JUMIN1, @JUMIN2,
    LEFT(@JUMIN2, 1),
    @FOREIGN_TYPE, @FOREIGN_COUNTRY, '0',
    CONVERT(VARCHAR(8), GETDATE(), 112),
    REPLACE(CONVERT(VARCHAR(8), GETDATE(), 114), ':', '')
  );
  COMMIT TRAN;
  SELECT @NewAppId AS APPID;
`;
const insertParams = [
  { name: 'ASSO_IDX', type: sql.Int, value: user.idx },
  { name: 'UNAME', type: sql.VarChar, value: user.uname },
  // 문자열 그대로 저장한다. Int 로 넣으면 '050101' 같은 0 으로 시작하는 생년월일이 '50101' 이 되어 앞자리가 사라진다.
  { name: 'JUMIN1', type: sql.VarChar, value: birthStr },
  { name: 'JUMIN2', type: sql.VarChar, value: jumin2Composed },
  { name: 'FOREIGN_TYPE', type: sql.Int, value: nationalityInt },
  { name: 'FOREIGN_COUNTRY', type: sql.VarChar, value: Emfs_Nationality },
];
const [created] = await executeQuery(Query_I, insertParams);
return created.APPID;
};

let APPID = '';
let STEPS = '0';

if (!user_chk || isCompleted) {
  // ▶ 레코드 없음 또는 모두 1(작성완료) → 새 APPID 생성
  APPID = await insertNewAppMember();
  STEPS = '0'; // 새 신청서 시작
} else {
  // ▶ 작성 중인 e-매칭폼이 있으면 → 기존 APPID 사용
  APPID = user_chk.APPID;

  STEPS = computeSteps(user_chk);
}
    // ─────────────────────────────────────────
    // 4) JWT 발급
    // ─────────────────────────────────────────
    loginLock.clear(nameNorm, phoneRaw);
    const AccessToken = signEmfsToken(APPID);

    // ─────────────────────────────────────────
    // 5) 성공 응답
    // ─────────────────────────────────────────
    return res.status(200).json({
      RET_DATA: {
        AccessToken,
        LOGIN_IDX: user.idx,
        LOGIN_CUST_IDX: user.cust_idx,
        LOGIN_NAME: user.uname,
        LOGIN_JUMIN1: String(Emfs_IdNumberF),
        LOGIN_GENDER:  String(Emfs_IdNumberB).charAt(0),
        APPID: APPID,
        STEPS: STEPS,
        COUNTRY_TYPE: nationalityInt,
        COUNTRY: Emfs_Nationality
      },
      RET_DESC: "✅ Login Success",
      RET_CODE: "0000"
    });

  } catch (err) {
    console.error("❌ 로그인 처리 중 오류:", err);
    return res.status(500).json({
      RET_DATA: null,
      RET_DESC: "❌ 서버 오류 발생",
      RET_CODE: "1000"
    });
  }
};
//############################################################
//#####           E-매칭폼 준회원 체크 End                #####
//############################################################
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓


//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
//#############################################################
//#####        E-매칭폼 인트라 로그인 체크 Start           ######
//#############################################################
/*
 * 인트라 → E-매칭폼 진입.
 * 예전에는 EMFS_APPID 와 INTRA_MUID 문자열만 있으면 누구에게나 토큰을 발급했다.
 * 즉 URL 의 APPID 만 바꾸면 다른 회원의 매칭폼을 열 수 있었다.
 *
 * INTRA_SHARED_SECRET 을 .env 에 설정하면 인트라가 만든 링크만 통과시킨다.
 *   INTRA_TS  : 링크 생성 시각 (Unix 초 또는 밀리초)
 *   INTRA_SIG : HMAC-SHA256(hex) = HMAC(INTRA_SHARED_SECRET, `${APPID}|${MUID}|${INTRA_TS}`)
 * 시각은 INTRA_LINK_TTL_SEC(기본 600초) 안에서만 유효하다.
 */
// 인트라가 만든 서명 링크인지 확인 (INTRA_SHARED_SECRET 이 없으면 항상 false)
const isSignedIntraLink = (appId, muid, rawTs, sig) => {
  const secret = process.env.INTRA_SHARED_SECRET;
  if (!secret) return false;
  let ts = Number(rawTs);
  if (!Number.isFinite(ts)) return false;
  if (ts < 1e12) ts *= 1000; // 초 단위면 밀리초로
  if (Math.abs(Date.now() - ts) > Number(process.env.INTRA_LINK_TTL_SEC || 600) * 1000) return false;
  const exp = Buffer.from(crypto.createHmac('sha256', secret).update(`${appId}|${muid}|${rawTs}`).digest('hex'), 'utf8');
  const given = Buffer.from(String(sig ?? ''), 'utf8');
  return given.length === exp.length && crypto.timingSafeEqual(given, exp);
};

const INTRA_LOGIN = async (req, res) => {
  try {
    const { EMFS_APPID, INTRA_MUID, INTRA_TS, INTRA_SIG } = req.body || {};
    const rawAppId = String(EMFS_APPID ?? '').trim();
    const rawMuid = String(INTRA_MUID ?? '').trim();

    if (!rawAppId || !rawMuid || !/^\d{1,10}$/.test(rawAppId) || rawMuid.length > 50) {
      return res.status(200).json({ RET_DATA: null, RET_DESC: "❌ 잘못된 접근이니다.", RET_CODE: "1001" });
    }

    // 토큰은 "서명이 맞는 링크" 또는 "사내 IP" 중 하나일 때만 발급한다. 둘 다 아니면 거절(기본 차단).
    // 사내에서 쓰는 기존 인트라 링크는 그대로 열린다. 지사 IP 는 .env 의 INTRA_ALLOWED_IPS 에 추가한다.
    if (!isIntraIp(req.ip) && !isSignedIntraLink(rawAppId, rawMuid, INTRA_TS, INTRA_SIG)) {
      console.warn(`⚠️ [INTRA_LOGIN] 차단 appid=${rawAppId} ip=${req.ip}`);
      return res.status(200).json({ RET_DATA: null, RET_DESC: "❌ 사내에서만 열 수 있는 링크입니다. 전산팀에 문의해 주세요.", RET_CODE: "4013" });
    }

    // 존재하는 매칭폼인지 확인 (없는 APPID 로 토큰이 발급되지 않게)
    const appId = normalizeAppId(rawAppId);
    const found = await executeQuery(
      `SELECT TOP 1 APPID FROM [baroyeon_crm].[dbo].APPMEMBER WHERE APPID = @APPID`,
      [{ name: 'APPID', type: sql.VarChar, value: appId }]
    );
    if (!found || found.length === 0) {
      return res.status(200).json({ RET_DATA: null, RET_DESC: "❌ 해당 매칭폼을 찾을 수 없습니다.", RET_CODE: "2000" });
    }

    const AccessToken = signEmfsToken(found[0].APPID, process.env.EMFS_INTRA_TOKEN_EXPIRES || "4h");
    console.log(`ℹ️ [INTRA_LOGIN] 발급 appid=${found[0].APPID} muid=${rawMuid} ip=${req.ip}`);

    return res.status(200).json({
      RET_DATA: { AccessToken, APPID: found[0].APPID, STEPS: '1' },
      RET_DESC: "✅ Login Success",
      RET_CODE: "0000"
    });

  } catch (err) {
    console.error("❌ 로그인 처리 중 오류:", err);
    return res.status(500).json({ RET_DATA: null, RET_DESC: "❌ 서버 오류 발생", RET_CODE: "1000" });
  }
};
//############################################################
//#####        E-매칭폼 인트라 로그인 체크 End             #####
//############################################################
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓

//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
//############################################################
//#####               동의서 등록 Start                   #####
//############################################################

function parseCheckVl(input) {
  if (!input) return new Set();
  if (Array.isArray(input)) return new Set(input.map(String));
  if (typeof input === 'string') {
    return new Set(
      input
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
    );
  }
  return new Set();
}

const EMFS_AGREE = async (req, res) => {
  try {
    const { APPID, ERFS_NAME, AGREE_TYPE, M_DATE_ADD, M_DATE, CHECKVL, ITEMSCONTAINER } = req.body;
    
    if (!APPID || !AGREE_TYPE) {
      return res.status(400).json({
        RET_DESC: '❌ 잘못된 요청입니다. (필수값 누락)',
        RET_CODE: '1001',
        RET_DATA: null,
      });
    }

    // X-Forwarded-For 를 직접 읽으면 클라이언트가 값을 써넣을 수 있다(동의 증빙 IP 위조). trust proxy 가 해석한 req.ip 사용.
    const USER_IP = req.ip || '';

    let Query = "";
    let params = [
      { name: "APPID", type: sql.VarChar, value: APPID }
    ];

    if (AGREE_TYPE === '1') {
      // 개인정보 수집 동의서: CHECKVL에 따라 개별 컬럼 설정
      // A→U_AGREE1, B→U_AGREE2, C→U_AGREE3, D→U_AGREE4
      const checked = parseCheckVl(CHECKVL);

      const U_AGREE1 = checked.has('A') ? '1' : '0';
      const U_AGREE2 = checked.has('B') ? '1' : '0';
      const U_AGREE3 = checked.has('C') ? '1' : '0';
      const U_AGREE4 = checked.has('D') ? '1' : '0';

      Query = ` 
        UPDATE [baroyeon_crm].[dbo].APPMEMBER
        SET 
          U_AGREE1 = @U_AGREE1,
          U_AGREE2 = @U_AGREE2,
          U_AGREE3 = @U_AGREE3,
          U_AGREE4 = @U_AGREE4 
        WHERE APPID = @APPID
      `;
      
      params.push(
        { name: 'U_AGREE1', type: sql.Char, value: U_AGREE1 },
        { name: 'U_AGREE2', type: sql.Char, value: U_AGREE2 },
        { name: 'U_AGREE3', type: sql.Char, value: U_AGREE3 },
        { name: 'U_AGREE4', type: sql.Char, value: U_AGREE4 },
      );

    } else if (AGREE_TYPE === '2') {
      Query = `
        UPDATE [baroyeon_crm].[dbo].APPMEMBER 
        SET U_AGREE6 = '1', U_AGREE7 = '1', M_DATE_ADD = @M_DATE_ADD, UNAMESIGN_ADD = @ERFS_NAME 
        WHERE APPID = @APPID
      `;
      params.push(
        { name: "M_DATE_ADD", type: sql.VarChar, value: M_DATE_ADD },
        { name: "ERFS_NAME", type: sql.VarChar, value: ERFS_NAME }
      );
    } else if (AGREE_TYPE === '3') {
      const { AgentSign, RelationShip, Birth, AgentTel1, AgentTel2, AgentTel3 } = ITEMSCONTAINER || {};
      Query = `
        UPDATE [baroyeon_crm].[dbo].APPMEMBER 
        SET U_AGREE5 = '1', M_DATE = @M_DATE, UNAMESIGN = @ERFS_NAME, INSERT_IP = @INSERT_IP, 
        AGENTSIGN = @AGENTSIGN, RELATIONSHIP = @RELATIONSHIP, BIRTH = @BIRTH, AGENTTEL1 = @AGENTTEL1, AGENTTEL2 = @AGENTTEL2, AGENTTEL3 = @AGENTTEL3,        
        U_AGREE5_DT = getdate()
        WHERE APPID = @APPID
      `;
      params.push(
        { name: "M_DATE", type: sql.VarChar, value: M_DATE },
        { name: "ERFS_NAME", type: sql.VarChar, value: ERFS_NAME },
        { name: "INSERT_IP", type: sql.VarChar, value: USER_IP },
        { name: "AGENTSIGN", type: sql.VarChar, value: AgentSign },
        { name: "RELATIONSHIP", type: sql.VarChar, value: RelationShip },
        { name: "BIRTH", type: sql.VarChar, value: Birth },
        { name: "AGENTTEL1", type: sql.VarChar, value: AgentTel1 },
        { name: "AGENTTEL2", type: sql.VarChar, value: AgentTel2 },
        { name: "AGENTTEL3", type: sql.VarChar, value: AgentTel3 }
      );
    } else {
      return res.status(400).json({
        RET_DESC: "❌ AGREE_TYPE 값이 올바르지 않습니다.",
        RET_CODE: "4001",
        RET_DATA: null,
      });
    }

    await executeQuery(Query, params);

    return res.status(200).json({
      RET_DESC: "✅ 동의 정보 업데이트 성공",
      RET_CODE: "0000",
      RET_DATA: "success",
    });

  } catch (err) {
    console.error("❌ EMFS_AGREE 처리 중 오류 발생:", err);
    return res.status(500).json({
      RET_DESC: "❌ 서버 오류 발생",
      RET_CODE: "1000",
      RET_DATA: null,
    });
  }
};
//############################################################
//#####                동의서 등록 End                    #####
//############################################################
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
const EMFS_AGREE_SEL = async (req, res) => {
  try {
    const { APPID, AGREE_TYPE } = req.body;
    
    if (!APPID || !AGREE_TYPE) {
      return res.status(400).json({
        RET_DESC: '❌ 잘못된 요청입니다. (필수값 누락)',
        RET_CODE: '1001',
        RET_DATA: null,
      });
    }

    let Query = "";
    if (AGREE_TYPE === '1') {
      Query = ` SELECT U_AGREE1, U_AGREE2, U_AGREE3, U_AGREE4 FROM [baroyeon_crm].[dbo].APPMEMBER WHERE APPID = @APPID `;
    } else if (AGREE_TYPE === '2') {
      Query = ` SELECT U_AGREE6, U_AGREE7, M_DATE_ADD, UNAMESIGN_ADD FROM [baroyeon_crm].[dbo].APPMEMBER WHERE APPID = @APPID `;
    } else if (AGREE_TYPE === '3') {
      Query = ` SELECT U_AGREE5, M_DATE, UNAMESIGN, AGENTSIGN, RELATIONSHIP, BIRTH, AGENTTEL1, AGENTTEL2, AGENTTEL3, U_AGREE5_DT FROM [baroyeon_crm].[dbo].APPMEMBER WHERE APPID = @APPID `;
    } else {
      return res.status(400).json({
        RET_DESC: "❌ AGREE_TYPE 값이 올바르지 않습니다.",
        RET_CODE: "4001",
        RET_DATA: null,
      });
    }
    const Params = [ 
      { name: "APPID", type: sql.VarChar, value: APPID } 
    ];
    const Result = await executeQuery(Query, Params);

    return res.status(200).json({
      RET_DESC: "✅ 조회 성공",
      RET_CODE: "0000",
      RET_DATA: Result,
    });

  } catch (err) {
    console.error("❌ 조회중 오류 발생:", err);
    return res.status(500).json({
      RET_DESC: "❌ 서버 오류 발생",
      RET_CODE: "1000",
      RET_DATA: null,
    });
  }
};
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
//############################################################
//#####               동의서 조회 Start                   #####
//############################################################

//############################################################
//#####               동의서 조회 Start                   #####
//############################################################
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓

// ############################################################
// #####               작성 완료 체크 Start                #####
// ############################################################
const EMFS_APP = async (req, res) => {
  try {
    const { EMFS_APPID } = req.body || {};

    if (!EMFS_APPID) {
      return res.status(400).json({
        RET_DESC: '❌ 잘못된 요청입니다. (필수값 누락)',
        RET_CODE: '1001',
      });
    }
    const Query = ` SELECT TapMenu1, TapMenu2,TapMenu3, TapMenu4, TapMenu5, TapMenu6, TapMenu7, Step FROM [baroyeon_crm].[dbo].[APPMEMBER] WHERE appID = @EMFS_APPID; `;
    const Params = [
      { name: 'EMFS_APPID', type: sql.VarChar, value: EMFS_APPID },
    ]
    const Result = await executeQuery(Query, Params);

    return res.status(200).json({
      RET_STAT: 'Success',
      RET_DESC: '✅ 등록 완료',
      RET_CODE: '0000',
      RET_DATA: Result
    });
  } catch (err) {
    console.error('본인소개 등록 중 오류 발생:', err);
    return res.status(500).json({
      RET_DATA: null,
      RET_DESC: '❌ 서버 오류 발생',
      RET_CODE: '1000',
    });
  }
}
// ############################################################
// #####                작성 완료 체크 End                 #####
// ############################################################

// ############################################################
// #####              본인소개 등록 Start                  #####
// ############################################################
const EMFS_APP1 = async (req, res) => {
  
  // 지역명 → 코드 매핑
  const CITY_MAP = {
    '서울': '01', '부산': '02', '대구': '03', '광주': '04', '인천': '05',
    '대전': '06', '울산': '07', '경기': '08', '강원': '09', '충북': '10',
    '충남': '11', '경북': '12', '경남': '13', '전북': '14', '전남': '15',
    '제주': '16', '해외': '17', '수원': '18', '세종': '19',
  };

  function mapCityCode(label) {
    if (!label) return null;
    const key = String(label).trim().substring(0, 2); // 앞 2글자
    return CITY_MAP[key] || null;
  }

  // 2자리/4자리 패딩
  const pad2 = (n) => String(n ?? '').padStart(2, '0');
  const pad4 = (n) => String(n ?? '').padStart(4, '0');

  // 생일 문자열(YYYY-MM-DD) 생성
  function buildBirthday(y, m, d) {
    if (!y || !m || !d) return null;
    const yyyy = pad4(y);
    const mm   = pad2(m);
    const dd   = pad2(d);
    return `${yyyy}${mm}${dd}`;
  }

  // 이메일 합성 (커스텀 도메인 고려)
  function buildEmail(local, domain, etcDomain) {
    if (!local) return null;
    const finalDomain = domain && domain !== 'etc' ? domain : (etcDomain || '');
    if (!finalDomain) return null;
    return `${local}@${finalDomain}`;
  }

  // 전화번호 합성 (빈 파트 제거)
  function buildPhone(a, b, c) {
    const parts = [a, b, c].map(v => (v || '').trim()).filter(Boolean);
    return parts.length ? parts.join('-') : null;
  }

  let step = '준비'; // 어느 저장에서 실패했는지 (오류 안내에 함께 보여 준다)

  try {
    const { EMFS_APPID, EMFS_ITEMSCONTAINER } = req.body || {};

    if (!EMFS_APPID || !EMFS_ITEMSCONTAINER) {
      return res.status(400).json({
        RET_DESC: '❌ 잘못된 요청입니다. (필수값 누락)',
        RET_CODE: '1001',
      });
    }

    // 안전한 구조분해
    const {
      Addr_Domicile_1, Addr_Domicile_2, Addr_Domicile_3, Addr_Home_1, Addr_Home_2, Addr_Home_3, Addr_Office_1, Addr_Office_2, Addr_Office_3, Ancestral, Army, Army_Etc, 
      BirthDay, BirthMonth, BirthType, BirthYear, Blood, Blood_Etc, Drinking, Email_1, Email_2, Glasses, Height_Txt, Live_Together,
      Gender, Married, Country,
      Problem_Chk, Religion, Religion_Str, Smoking, Tel_Etc_A1, Tel_Etc_A2, Tel_Etc_A3, Tel_Etc_B1, Tel_Etc_B2, Tel_Etc_B3,
      Tel_Self, Tel_Hope1, Tel_Hope2, Tel_Hope3, Tel_Hope_Mem, Tel_Hope_Mem_Etc, Weight_Txt
    } = EMFS_ITEMSCONTAINER;

    // 지역코드 매핑 (올바른 소스 사용)
    const Addr_Domicile = mapCityCode(Addr_Domicile_2);
    const Addr_Home = mapCityCode(Addr_Home_2);
    const Addr_Office = mapCityCode(Addr_Office_2);   // 직장주소 지역코드
    
    // 파생값 합성
    const birthday = buildBirthday(BirthYear, BirthMonth, BirthDay);
    const email = buildEmail(Email_1, Email_2);
    const telEtcA  = buildPhone(Tel_Etc_A1, Tel_Etc_A2, Tel_Etc_A3);
    const telEtcB  = buildPhone(Tel_Etc_B1, Tel_Etc_B2, Tel_Etc_B3);
    const telHope  = buildPhone(Tel_Hope1, Tel_Hope2, Tel_Hope3);

    // 존재 여부 확인
    step = '기본정보';
    const QueryChk = ` SELECT 1 FROM [baroyeon_crm].[dbo].[APPMEMBERPROFILE1] WHERE appID = @EMFS_APPID `;
    const Params_Chk = { name: 'EMFS_APPID', type: sql.VarChar, value: EMFS_APPID };
    const Chk_Result = await executeQuery(QueryChk, [Params_Chk]);

    // recordset 기반 존재 여부 판단
    const exists = Array.isArray(Chk_Result?.recordset) 
    ? Chk_Result.recordset.length > 0
    : Array.isArray(Chk_Result)
      ? Chk_Result.length > 0
      : !!Chk_Result;

    // 쿼리 문자열 준비 (UPDATE/INSERT 재사용)
    const UpdateSql = `
      UPDATE [baroyeon_crm].[dbo].[APPMEMBERPROFILE1]
        SET 
            addr_domicile     = @Addr_Domicile,
            post_domicile     = @Post_Domicile,
            addr_domicile1    = @Addr_Domicile1,
            addr_domicile2    = @Addr_Domicile2,
            addr_home         = @Addr_Home,
            post_home         = @Post_Home,
            addr_home1        = @Addr_Home_1,
            addr_home2        = @Addr_Home_2,
            addr_office       = @Addr_Office,
            post_office       = @Post_Office,
            addr_office1      = @Addr_Office1,
            addr_office2      = @Addr_Office2,
            ancestral         = @Ancestral,
            army              = @Army,
            army_Etc          = @Army_Etc,
            birthday          = @Birthday,
            birth_type        = @BirthType,
            blood             = @Blood,
            blood_Etc         = @Blood_Etc,
            Drinking          = @Drinking,
            email             = @Email,
            glasses           = @Glasses,
            height_txt        = @Height_Txt,
            live_together     = @Live_Together,
            problem_chk       = @Problem_Chk,
            religion          = @Religion,
            religion_str      = @Religion_Str,
            smoking           = @Smoking,
            tel_etc_a         = @Tel_Etc_A,
            tel_etc_b         = @Tel_Etc_B,
            tel_hand          = @Tel_Self,
            tel_etc_c         = @Tel_Hope,
            tel_hope_mem      = @Tel_Hope_Mem,
            tel_hope_mem_etc  = @Tel_Hope_Mem_Etc,
            weight_txt        = @Weight_Txt
      WHERE appID = @EMFS_APPID;
    `;

    const InsertSql = `
      INSERT INTO [baroyeon_crm].[dbo].[APPMEMBERPROFILE1] (
        appID,
        addr_domicile, post_domicile, addr_domicile1, addr_domicile2,
        addr_home, post_home, addr_home1, addr_home2,
        addr_office, post_office, addr_office1, addr_office2,
        ancestral,
        army, army_Etc,
        birthday, birth_type, blood, blood_Etc,
        Drinking, email, glasses, height_txt,
        live_together, problem_chk, religion, religion_str, smoking,
        tel_etc_a, tel_etc_b, tel_hand, tel_etc_c, tel_hope_mem, tel_hope_mem_etc,
        weight_txt
      )
      VALUES (
        @EMFS_APPID,
        @Addr_Domicile, @Post_Domicile, @Addr_Domicile1, @Addr_Domicile2,
        @Addr_Home, @Post_Home, @Addr_Home_1, @Addr_Home_2,
        @Addr_Office, @Post_Office, @Addr_Office1, @Addr_Office2,
        @Ancestral,
        @Army, @Army_Etc,
        @Birthday, @BirthType, @Blood, @Blood_Etc,
        @Drinking, @Email, @Glasses, @Height_Txt,
        @Live_Together, @Problem_Chk, @Religion, @Religion_Str, @Smoking,
        @Tel_Etc_A, @Tel_Etc_B, @Tel_Self, @Tel_Hope, @Tel_Hope_Mem, @Tel_Hope_Mem_Etc,
        @Weight_Txt
      );
    `;

    // 분기된 쿼리 선택
    let QueryApp = exists ? UpdateSql : InsertSql;

    const params = [
      { name: 'EMFS_APPID',         type: sql.VarChar,  value: EMFS_APPID },
      { name: 'Addr_Domicile',      type: sql.VarChar,  value: Addr_Domicile ?? null },
      { name: 'Post_Domicile',      type: sql.VarChar,  value: Addr_Domicile_1 ?? null },
      { name: 'Addr_Domicile1',     type: sql.VarChar,  value: Addr_Domicile_2 ?? null },
      { name: 'Addr_Domicile2',     type: sql.VarChar,  value: Addr_Domicile_3 ?? null },
      { name: 'Addr_Home',          type: sql.VarChar,  value: Addr_Home ?? null },
      { name: 'Post_Home',          type: sql.VarChar,  value: Addr_Home_1 ?? null },
      { name: 'Addr_Home_1',        type: sql.VarChar,  value: Addr_Home_2 ?? null },
      { name: 'Addr_Home_2',        type: sql.VarChar,  value: Addr_Home_3 ?? null },
      { name: 'Addr_Office',        type: sql.VarChar,  value: Addr_Office ?? null },
      { name: 'Post_Office',        type: sql.VarChar,  value: Addr_Office_1 ?? null },
      { name: 'Addr_Office1',       type: sql.VarChar,  value: Addr_Office_2 ?? null },
      { name: 'Addr_Office2',       type: sql.VarChar,  value: Addr_Office_3 ?? null },
      { name: 'Ancestral',          type: sql.VarChar,  value: Ancestral ?? null },
      { name: 'Army',               type: sql.VarChar,  value: Army ?? null },
      { name: 'Army_Etc',           type: sql.VarChar,  value: Army_Etc ?? null },
      { name: 'Birthday',           type: sql.Int,      value: birthday ?? null },
      { name: 'BirthType',          type: sql.Int,      value: BirthType ?? null },
      { name: 'Blood',              type: sql.VarChar,  value: Blood ?? null },
      { name: 'Blood_Etc',          type: sql.VarChar,  value: Blood_Etc ?? null },
      { name: 'Drinking',           type: sql.VarChar,  value: Drinking ?? null },
      { name: 'Email',              type: sql.VarChar,  value: email ?? null },
      { name: 'Glasses',            type: sql.VarChar,  value: Glasses ?? null },
      { name: 'Height_Txt',         type: sql.VarChar,  value: Height_Txt ?? null },
      { name: 'Live_Together',      type: sql.VarChar,  value: Live_Together ?? null },
      { name: 'Problem_Chk',        type: sql.VarChar,  value: Problem_Chk ?? null },
      { name: 'Religion',           type: sql.VarChar,  value: Religion ?? null },
      { name: 'Religion_Str',       type: sql.VarChar,  value: Religion_Str ?? null },
      { name: 'Smoking',            type: sql.VarChar,  value: Smoking ?? null },
      { name: 'Tel_Etc_A',          type: sql.VarChar,  value: telEtcA ?? null },
      { name: 'Tel_Etc_B',          type: sql.VarChar,  value: telEtcB ?? null },
      { name: 'Tel_Self',           type: sql.VarChar,  value: Tel_Self ?? null },
      { name: 'Tel_Hope',           type: sql.VarChar,  value: telHope ?? null },
      { name: 'Tel_Hope_Mem',       type: sql.Int,      value: Tel_Hope_Mem ?? null },
      { name: 'Tel_Hope_Mem_Etc',   type: sql.VarChar,  value: Tel_Hope_Mem_Etc ?? null },
      { name: 'Weight_Txt',         type: sql.VarChar,  value: Weight_Txt ?? null },
    ];

    /* 비워 둔 글자 항목(본적·직장주소, 부모 연락처 등)은 NULL 이 아니라 빈 문자열로 저장한다.
       NULL 을 받지 않는 칸이 있어, 처음 작성하는 신청서가 DB 오류 515 로 저장되지 않았다. */
    params.forEach((p) => { if (p.type === sql.VarChar && p.value === null) p.value = ''; });

    try {
      await executeQuery(QueryApp, params);
    } catch (e) {
      // 동시요청 등으로 INSERT 중 PK 충돌(2627) 시 UPDATE로 폴백
      if (e?.number === 2627) {
        await executeQuery(UpdateSql, params);
      } else {
        throw e;
      }
    }

    step = '셀프인터뷰';
    /* 셀프인터뷰(나의 매력·취미) - 본인소개에서 입력한다. 값이 넘어온 경우에만 저장한다. */
    if (EMFS_ITEMSCONTAINER.My_Str1 !== undefined || EMFS_ITEMSCONTAINER.My_Str3 !== undefined) {
      await executeQuery(`
        IF NOT EXISTS (SELECT 1 FROM [baroyeon_crm].[dbo].[APPMEMBERPROFILE3] WHERE appID = @EMFS_APPID)
          INSERT INTO [baroyeon_crm].[dbo].[APPMEMBERPROFILE3] (appID) VALUES (@EMFS_APPID);
        UPDATE [baroyeon_crm].[dbo].[APPMEMBERPROFILE3]
          SET my_Str1 = ISNULL(@My_Str1, my_Str1), my_Str3 = ISNULL(@My_Str3, my_Str3)
        WHERE appID = @EMFS_APPID;
      `, [
        { name: 'EMFS_APPID', type: sql.VarChar, value: EMFS_APPID },
        { name: 'My_Str1', type: sql.VarChar, value: EMFS_ITEMSCONTAINER.My_Str1 ?? null },
        { name: 'My_Str3', type: sql.VarChar, value: EMFS_ITEMSCONTAINER.My_Str3 ?? null },
      ]);
    }

    step = '하시는일';
    /* 하시는일 - 경제력/직업과 같은 APPMEMBERPROFILE2.job_name 에 둔다(정회원 화면이 이 값을 끌어간다).
       값이 넘어온 경우에만 저장하고, 빈 값 때문에 새 행을 만들지는 않는다. */
    if (EMFS_ITEMSCONTAINER.Job_Name !== undefined) {
      await executeQuery(`
        IF EXISTS (SELECT 1 FROM [baroyeon_crm].[dbo].[APPMEMBERPROFILE2] WHERE appID = @EMFS_APPID)
          UPDATE [baroyeon_crm].[dbo].[APPMEMBERPROFILE2] SET job_name = @Job_Name WHERE appID = @EMFS_APPID;
        ELSE IF @Job_Name <> ''
          INSERT INTO [baroyeon_crm].[dbo].[APPMEMBERPROFILE2] (appID, job_name) VALUES (@EMFS_APPID, @Job_Name);
      `, [
        { name: 'EMFS_APPID', type: sql.VarChar, value: EMFS_APPID },
        { name: 'Job_Name', type: sql.VarChar(50), value: String(EMFS_ITEMSCONTAINER.Job_Name ?? '').trim().slice(0, 25) },
      ]);
    }

    step = '회원상태';
    const MemUpdateChk = `
      UPDATE [baroyeon_crm].[dbo].[APPMEMBER] 
        SET sex = @Gender, married = @Married, foreign_country = @Country, TAPMENU1 = '1'
      WHERE APPID = @EMFS_APPID;
    `;
    await executeQuery(MemUpdateChk, 
      [
        { name: 'EMFS_APPID',   type: sql.VarChar, value: EMFS_APPID },
        { name: 'Gender',       type: sql.Int, value: Gender },
        { name: 'Married',      type: sql.Int, value: Married },
        { name: 'Country',      type: sql.VarChar, value: Country }
      ]
    );

    return res.status(200).json({
      RET_STAT: 'Success',
      RET_DESC: '✅ 등록 완료',
      RET_CODE: '0000',
    });
  } catch (err) {
    console.error(`본인소개 등록 중 오류 발생 [${step}]:`, err);
    return res.status(500).json({
      RET_DATA: null,
      // 저장 위치와 DB 오류 번호만 알려 준다 (오류 문장은 서버 로그에만 남긴다)
      RET_DESC: `❌ 서버 오류 발생 [${step}${err?.number ? ` / DB ${err.number}` : ''}]`,
      RET_CODE: '1000',
    });
  }
};
// ############################################################
// #####                 본인소개 등록 End                 #####
// ############################################################

// ############################################################
// #####              본인소개 조회 Start                  #####
// ############################################################
const EMFS_APP1_SEL = async (req, res) => {
  try {
    const EMFS_APPID = (req.body?.EMFS_APPID ?? req.query?.EMFS_APPID ?? '').toString().trim();
    if (!EMFS_APPID) {
      return res.status(400).json({
        RET_DESC: '❌ 잘못된 요청입니다. (EMFS_APPID 누락)',
        RET_CODE: '1001',
      });
    }

    const Query = `
      SELECT
        A.Addr_Domicile, A.Post_Domicile, A.Addr_Domicile1, A.Addr_Domicile2, A.Addr_Home, A.Post_Home, A.Addr_Home1, A.Addr_Home2, A.Post_Office, A.Addr_Office1, A.Addr_Office2,
        A.Ancestral, A.Army, A.Army_Etc, A.Birthday, A.Birth_type, B.Jumin1, A.Blood, A.Blood_Etc, A.Drinking, A.Email, A.Glasses, 
        A.Height_Txt, A.Live_Together, A.Problem_Chk, A.Religion, A.Religion_Str, A.Smoking, 
        A.Tel_Etc_A, A.Tel_Etc_B, A.Tel_Hand, A.Tel_Etc_C, A.Tel_Hope_Mem, A.Tel_Hope_Mem_Etc, A.Weight_Txt,
        B.Uname, B.Sex, B.Married, B.Foreign_Type, B.Foreign_Country,
        P3.my_Str1 AS My_Str1, P3.my_Str3 AS My_Str3,
        P2.job_name AS Job_Name
      FROM [baroyeon_crm].[dbo].[APPMEMBERPROFILE1] AS A LEFT JOIN [baroyeon_crm].[dbo].[APPMEMBER] AS B ON A.APPID = B.APPID
      LEFT JOIN [baroyeon_crm].[dbo].[APPMEMBERPROFILE3] AS P3 ON P3.appID = A.APPID
      LEFT JOIN [baroyeon_crm].[dbo].[APPMEMBERPROFILE2] AS P2 ON P2.appID = A.APPID
      WHERE A.APPID = @EMFS_APPID
    `;

    const params = [{ name: 'EMFS_APPID', type: sql.VarChar(64), value: EMFS_APPID }];
    const result = await executeQuery(Query, params);

    const rows = Array.isArray(result?.recordset) ? result.recordset
               : Array.isArray(result) ? result
               : [];

    if (!rows || rows.length === 0) {
      return res.status(404).json({
        RET_DESC: '🔎 조회 결과가 없습니다.',
        RET_CODE: '0404',
        RET_DATA: null,
      });
    }

    const data = rows[0];

    return res.status(200).json({
      RET_STAT: 'Success',
      RET_DESC: '✅ 조회 성공',
      RET_CODE: '0000',
      RET_DATA: data,
    });
  } catch (err) {
    console.error('본인소개 조회 중 오류 발생:', err);
    return res.status(500).json({
      RET_DATA: null,
      RET_DESC: '❌ 서버 오류가 발생했습니다.',
      RET_CODE: '1000',
    });
  }
};
// ############################################################
// #####                 본인소개 조회 End                 #####
// ############################################################

//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
//#############################################################
//#######             경제력/직업 등록 Start             #######
//#############################################################
const EMFS_APP2 = async (req, res) => {
  try{
    const { EMFS_APPID, EMFS_ASSETS } = req.body;
    
    if (!EMFS_APPID) {
      return res.status(400).json({
        RET_DESC: '❌ 잘못된 요청입니다. (필수값 누락)',
        RET_CODE: '1001',
      });
    }

    // 안전 유틸 (문자열로 온 경우도 처리)
    const normalizeMulti = (v) => {
      if (Array.isArray(v)) return v;
      try {
        const p = JSON.parse(v);
        if (Array.isArray(p)) return p;
      } catch {}
      return String(v ?? '').split(','); // "2,6"도 처리
    };
    const toCSV = (v) =>
      normalizeMulti(v).map(s => String(s).trim()).filter(Boolean).join(',') || null;

    // 컨트롤러에서
    const csvAssets2  = toCSV(EMFS_ASSETS.Assets2);  // "2,6"
    const csvPassets2 = toCSV(EMFS_ASSETS.Passets2); // "2,6"

    // 안전한 구조분해
    const {
      Assets, Assets2_Etc, Assets3, Assets4, Car, Car_Name, Com_Type, Com_Etc, Home_Pyeong, Home_Type, Home_Etc, 
      Income1, Income1_Desc, Income2, Income2_Desc, Income_Type1, Income_Type2, Job_Chk1, Job_Chk2, Job_Code1, Job_Code2, 
      Job_Dept1, Job_Dept2, Job_Desc, Job_Emp1, Job_Emp2, Job_Join1, Job_Join2, Job_Location1, Job_Location2, 
      Job_Name1, Job_Name2, Job_Part1, Job_Part2, Job_Position1, Job_Position2, Job_Term1, Job_Term2, Job_Type1, Job_Type2, 
      Live2, Live2_Etc, Nlive_Type, Nlive_Etc, Passets, Passets2_Etc, Passets3, Passets4
    } = EMFS_ASSETS;


    // 존재 여부 확인
    const QueryChk = ` SELECT 1 FROM [baroyeon_crm].[dbo].[APPMEMBERPROFILE2] WHERE appID = @EMFS_APPID `;
    const Params_Chk = { name: 'EMFS_APPID', type: sql.VarChar, value: EMFS_APPID };
    const Chk_Result = await executeQuery(QueryChk, [Params_Chk]);

    // recordset 기반 존재 여부 판단
    const exists = Array.isArray(Chk_Result?.recordset) 
    ? Chk_Result.recordset.length > 0
    : Array.isArray(Chk_Result)
      ? Chk_Result.length > 0
      : !!Chk_Result;

    // 쿼리 문자열 준비 (UPDATE/INSERT 재사용)
    const UpdateSql = `
      UPDATE [baroyeon_crm].[dbo].[APPMEMBERPROFILE2]
        SET
          assets        = @Assets,
          assets2       = @Assets2,
          assets2_etc   = @Assets2_Etc,
          assets3       = @Assets3,
          assets4       = @Assets4,
          car           = @Car,
          car_name      = @Car_Name,
          com_type      = @Com_Type,
          com_etc       = @Com_Etc,
          home_pyeong   = @Home_Pyeong,
          home_type     = @Home_Type,
          home_etc      = @Home_Etc,
          income1       = @Income1,
          income1_desc  = @Income1_Desc,
          income2       = @Income2,
          income2_desc  = @Income2_Desc,
          income_type1  = @Income_Type1,
          income_type2  = @Income_Type2,
          job_chk1      = @Job_Chk1,
          job_chk2      = @Job_Chk2,
          job_code1     = @Job_Code1,
          job_code2     = @Job_Code2,
          job_dept1     = @Job_Dept1,
          job_dept2     = @Job_Dept2,
          job_desc      = @Job_Desc,
          job_emp1      = @Job_Emp1,
          job_emp2      = @Job_Emp2,
          job_join1     = @Job_Join1,
          job_join2     = @Job_Join2,
          job_location1 = @Job_Location1,
          job_location2 = @Job_Location2,
          job_name1     = @Job_Name1,
          job_name2     = @Job_Name2,
          job_part1     = @Job_Part1,
          job_part2     = @Job_Part2,
          job_position1 = @Job_Position1,
          job_position2 = @Job_Position2,
          job_term1     = @Job_Term1,
          job_term2     = @Job_Term2,
          job_type1     = @Job_Type1,
          job_type2     = @Job_Type2,
          live2         = @Live2,
          live2_etc     = @Live2_Etc,
          nlive_type    = @Nlive_Type,
          nlive_etc     = @Nlive_Etc,
          passets       = @Passets,
          passets2      = @Passets2,
          passets2_etc  = @Passets2_Etc,
          passets3      = @Passets3,
          passets4      = @Passets4
      WHERE appID = @EMFS_APPID;
    `;

    const InsertSql = `
      INSERT INTO [baroyeon_crm].[dbo].[APPMEMBERPROFILE2] (
        appID,
        assets, assets2, assets2_etc, assets3, assets4,
        car, car_name,
        com_type, com_etc,
        home_pyeong, home_type, home_etc,
        income1, income1_desc, income2, income2_desc,
        income_type1, income_type2,
        job_chk1, job_chk2,
        job_code1, job_code2,
        job_dept1, job_dept2,
        job_desc,
        job_emp1, job_emp2,
        job_join1, job_join2,
        job_location1, job_location2,
        job_name1, job_name2,
        job_part1, job_part2,
        job_position1, job_position2,
        job_term1, job_term2,
        job_type1, job_type2,
        live2, live2_etc,
        nlive_type, nlive_etc,
        passets, passets2, passets2_etc, passets3, passets4
      )
      VALUES (
        @EMFS_APPID,
        @Assets, @Assets2, @Assets2_Etc, @Assets3, @Assets4,
        @Car, @Car_Name,
        @Com_Type, @Com_Etc,
        @Home_Pyeong, @Home_Type, @Home_Etc,
        @Income1, @Income1_Desc, @Income2, @Income2_Desc,
        @Income_Type1, @Income_Type2,
        @Job_Chk1, @Job_Chk2,
        @Job_Code1, @Job_Code2,
        @Job_Dept1, @Job_Dept2,
        @Job_Desc,
        @Job_Emp1, @Job_Emp2,
        @Job_Join1, @Job_Join2,
        @Job_Location1, @Job_Location2,
        @Job_Name1, @Job_Name2,
        @Job_Part1, @Job_Part2,
        @Job_Position1, @Job_Position2,
        @Job_Term1, @Job_Term2,
        @Job_Type1, @Job_Type2,
        @Live2, @Live2_Etc,
        @Nlive_Type, @Nlive_Etc,
        @Passets, @Passets2, @Passets2_Etc, @Passets3, @Passets4
      );
    `;

    // 분기된 쿼리 선택
    let QueryApp = exists ? UpdateSql : InsertSql;

    const params = [
      { name: 'EMFS_APPID',    type: sql.VarChar, value: EMFS_APPID },
      { name: 'Assets',        type: sql.Int, value: Assets ?? null },
      { name: 'Assets2',       type: sql.VarChar, value: csvAssets2 ?? null },
      { name: 'Assets2_Etc',   type: sql.VarChar, value: Assets2_Etc ?? null },
      { name: 'Assets3',       type: sql.VarChar, value: Assets3 ?? null },
      { name: 'Assets4',       type: sql.VarChar, value: Assets4 ?? null },
      { name: 'Car',           type: sql.Int, value: Car ?? null },
      { name: 'Car_Name',      type: sql.VarChar, value: Car_Name ?? null },
      { name: 'Com_Type',      type: sql.Int, value: Com_Type ?? null },
      { name: 'Com_Etc',       type: sql.VarChar, value: Com_Etc ?? null },
      { name: 'Home_Pyeong',   type: sql.VarChar, value: Home_Pyeong ?? null },
      { name: 'Home_Type',     type: sql.Int, value: Home_Type ?? null },
      { name: 'Home_Etc',      type: sql.VarChar, value: Home_Etc ?? null },
      { name: 'Income1',       type: sql.VarChar, value: Income1 ?? null },
      { name: 'Income1_Desc',  type: sql.VarChar, value: Income1_Desc ?? null },
      { name: 'Income2',       type: sql.Int, value: Income2 ?? null },
      { name: 'Income2_Desc',  type: sql.VarChar, value: Income2_Desc ?? null },
      { name: 'Income_Type1',  type: sql.Int, value: Income_Type1 ?? null },
      { name: 'Income_Type2',  type: sql.Int, value: Income_Type2 ?? null },
      { name: 'Job_Chk1',      type: sql.Int, value: Job_Chk1 ?? null },
      { name: 'Job_Chk2',      type: sql.Int, value: Job_Chk2 ?? null },
      { name: 'Job_Code1',     type: sql.VarChar, value: Job_Code1 ?? null },
      { name: 'Job_Code2',     type: sql.VarChar, value: Job_Code2 ?? null },
      { name: 'Job_Dept1',     type: sql.VarChar, value: Job_Dept1 ?? null },
      { name: 'Job_Dept2',     type: sql.VarChar, value: Job_Dept2 ?? null },
      { name: 'Job_Desc',      type: sql.NVarChar, value: Job_Desc ?? null },
      { name: 'Job_Emp1',      type: sql.VarChar, value: Job_Emp1 ?? null },
      { name: 'Job_Emp2',      type: sql.VarChar, value: Job_Emp2 ?? null },
      { name: 'Job_Join1',     type: sql.VarChar, value: Job_Join1 ?? null },
      { name: 'Job_Join2',     type: sql.VarChar, value: Job_Join2 ?? null },
      { name: 'Job_Location1', type: sql.VarChar, value: Job_Location1 ?? null },
      { name: 'Job_Location2', type: sql.VarChar, value: Job_Location2 ?? null },
      { name: 'Job_Name1',     type: sql.VarChar, value: Job_Name1 ?? null },
      { name: 'Job_Name2',     type: sql.VarChar, value: Job_Name2 ?? null },
      { name: 'Job_Part1',     type: sql.VarChar, value: Job_Part1 ?? null },
      { name: 'Job_Part2',     type: sql.VarChar, value: Job_Part2 ?? null },
      { name: 'Job_Position1', type: sql.VarChar, value: Job_Position1 ?? null },
      { name: 'Job_Position2', type: sql.VarChar, value: Job_Position2 ?? null },
      { name: 'Job_Term1',     type: sql.VarChar, value: Job_Term1 ?? null },
      { name: 'Job_Term2',     type: sql.VarChar, value: Job_Term2 ?? null },
      { name: 'Job_Type1',     type: sql.VarChar, value: Job_Type1 ?? null },
      { name: 'Job_Type2',     type: sql.VarChar, value: Job_Type2 ?? null },
      { name: 'Live2',         type: sql.VarChar, value: Live2 ?? null },
      { name: 'Live2_Etc',     type: sql.VarChar, value: Live2_Etc ?? null },
      { name: 'Nlive_Type',    type: sql.Int, value: Nlive_Type ?? null },
      { name: 'Nlive_Etc',     type: sql.VarChar, value: Nlive_Etc ?? null },
      { name: 'Passets',       type: sql.Int, value: Passets ?? null },
      { name: 'Passets2',      type: sql.VarChar, value: csvPassets2 ?? null },
      { name: 'Passets2_Etc',  type: sql.VarChar, value: Passets2_Etc ?? null },
      { name: 'Passets3',      type: sql.VarChar, value: Passets3 ?? null },
      { name: 'Passets4',      type: sql.VarChar, value: Passets4 ?? null },
    ];

    try {
      await executeQuery(QueryApp, params);
    } catch (e) {
      // 동시요청 등으로 INSERT 중 PK 충돌(2627) 시 UPDATE로 폴백
      if (e?.number === 2627) {
        await executeQuery(UpdateSql, params);
      } else {
        throw e;
      }
    }

    const MemUpdateChk = `
      UPDATE [baroyeon_crm].[dbo].[APPMEMBER]
        SET TAPMENU2 = '1'
      WHERE appID = @EMFS_APPID;
    `;
    await executeQuery(MemUpdateChk, [{ name: 'EMFS_APPID', type: sql.VarChar, value: EMFS_APPID }]);

    return res.status(200).json({
      RET_STAT: 'Success',
      RET_DESC: '✅ 등록 완료',
      RET_CODE: '0000',
    });
  } catch (err) {
    console.error(`[EMFS_APP2] 저장 실패 appid=${req.body?.EMFS_APPID} 오류번호=${err?.number ?? '-'} 메시지=${err?.message}`);
    console.error('경제력/직업 등록 중 오류 발생:', err);
    return res.status(500).json({
      RET_DATA: null,
      RET_DESC: '❌ 서버 오류 발생',
      RET_CODE: '1000',
    });
  }
};
//#############################################################
//########             경제력/직업 등록 End             ########
//#############################################################
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓

// ############################################################
// #####            경제력/직업 조회 Start                 #####
// ############################################################
const EMFS_APP2_SEL = async (req, res) => {
  try {
    const EMFS_APPID = req.body?.EMFS_APPID;
    if (!EMFS_APPID) {
      return res.status(400).json({
        RET_DESC: '❌ 잘못된 요청입니다. (EMFS_APPID 누락)',
        RET_CODE: '1001',
      });
    }

    const Query = `
      SELECT
        appID, assets, assets2, assets2_etc, assets3, assets4, car, car_name, com_type, com_etc, home_pyeong, home_type, home_etc,
        income1, income1_desc, income2, income2_desc, income_type1, income_type2, job_chk1, job_chk2, job_code1, job_code2,
        job_dept1, job_dept2, job_desc, job_emp1, job_emp2, job_join1, job_join2, job_location1, job_location2, job_name1, job_name2,
        job_part1, job_part2, job_position1, job_position2, job_term1, job_term2, job_type1, job_type2, live2, live2_etc,
        nlive_type, nlive_etc, passets, passets2, passets2_etc, passets3, passets4
      FROM [baroyeon_crm].[dbo].[APPMEMBERPROFILE2] 
      WHERE APPID = @EMFS_APPID
        -- 2번 탭 항목이 하나도 없는 행(하시는일·학력 저장으로 먼저 생긴 행)만 제외한다. DB 기본값이 미리 선택돼 보이지 않게 하려는 것.
        -- 항목이 하나라도 있으면 내려준다(빈 화면에서 다시 저장하면 기존 내용이 덮어써진다).
        AND (COALESCE(NULLIF(job_code1, ''), NULLIF(job_code2, ''), NULLIF(job_dept1, ''), NULLIF(job_dept2, ''),
                      NULLIF(job_desc, ''), NULLIF(job_emp1, ''), NULLIF(job_emp2, ''), NULLIF(job_join1, ''),
                      NULLIF(job_join2, ''), NULLIF(job_location1, ''), NULLIF(job_location2, ''), NULLIF(job_name1, ''),
                      NULLIF(job_name2, ''), NULLIF(job_part1, ''), NULLIF(job_part2, ''), NULLIF(job_position1, ''),
                      NULLIF(job_position2, ''), NULLIF(job_term1, ''), NULLIF(job_term2, ''), NULLIF(job_type1, ''),
                      NULLIF(job_type2, ''), NULLIF(income1, ''), NULLIF(income1_desc, ''), NULLIF(income2_desc, ''),
                      NULLIF(assets2_etc, ''), NULLIF(assets3, ''), NULLIF(assets4, ''), NULLIF(passets2_etc, ''),
                      NULLIF(passets3, ''), NULLIF(passets4, ''), NULLIF(car_name, ''), NULLIF(com_etc, ''),
                      NULLIF(home_etc, ''), NULLIF(live2, ''), NULLIF(live2_etc, ''), NULLIF(nlive_etc, ''),
                      NULLIF(NULLIF(assets2, ''), '0'), NULLIF(NULLIF(passets2, ''), '0'), NULLIF(NULLIF(home_pyeong, ''), '0')) IS NOT NULL
             OR ISNULL(job_chk1, 0) <> 0 OR ISNULL(job_chk2, 0) <> 0 OR ISNULL(income2, 0) <> 0 OR ISNULL(income_type1, 0) <> 0
             OR ISNULL(income_type2, 0) <> 0 OR ISNULL(assets, 0) <> 0 OR ISNULL(passets, 0) <> 0 OR ISNULL(car, 0) <> 0
             OR ISNULL(com_type, 0) <> 0 OR ISNULL(home_type, 0) <> 0 OR ISNULL(nlive_type, 0) <> 0)
    `;

    const params = [{ name: 'EMFS_APPID', type: sql.VarChar(64), value: EMFS_APPID }];
    const result = await executeQuery(Query, params);

    const rows = Array.isArray(result?.recordset) ? result.recordset
               : Array.isArray(result) ? result
               : [];

    if (!rows || rows.length === 0) {
      return res.status(404).json({
        RET_DESC: '🔎 조회 결과가 없습니다.',
        RET_CODE: '0404',
        RET_DATA: null,
      });
    }

    const data = rows[0];

    return res.status(200).json({
      RET_STAT: 'Success',
      RET_DESC: '✅ 조회 성공',
      RET_CODE: '0000',
      RET_DATA: data,
    });
  } catch (err) {
    console.error('경제력/직업 조회 중 오류 발생:', err);
    return res.status(500).json({
      RET_DATA: null,
      RET_DESC: '❌ 서버 오류가 발생했습니다.',
      RET_CODE: '1000',
    });
  }
};
// ############################################################
// #####               경제력/직업 조회 End                #####
// ############################################################

//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
//#############################################################
//######                  학력 등록 Start                 ######
//#############################################################
const EMFS_APP3 = async (req, res) => {
  try{
    const { EMFS_APPID, EMFS_ITEMSCONTAINER } = req.body;
    
    if (!EMFS_APPID || !EMFS_ITEMSCONTAINER) {
      return res.status(400).json({
        RET_DESC: '❌ 잘못된 요청입니다. (필수값 누락)',
        RET_CODE: '1001',
      });
    }    

    const {
      Abroad, Abroad_Etc, Abroad_Specialty, Abroad_Mon, Abroad_Name, Abroad_Nation, Abroad_Type, Abroad_Year, 
      Sch_Desc2, Sch_Grade, Study, Study_Etc, Study_Mon, Study_Name, Study_Nation, Study_Year, Study_Year1, Study_Year2,
      Educations = []
    } = EMFS_ITEMSCONTAINER;

       // 존재 여부 확인
       const QueryChk = ` SELECT 1 FROM [baroyeon_crm].[dbo].[APPMEMBERPROFILE2] WHERE appID = @EMFS_APPID `;
       const Params_Chk = { name: 'EMFS_APPID', type: sql.VarChar, value: EMFS_APPID };
       const Chk_Result = await executeQuery(QueryChk, [Params_Chk]);
   
       // recordset 기반 존재 여부 판단
       const exists = Array.isArray(Chk_Result?.recordset) 
       ? Chk_Result.recordset.length > 0
       : Array.isArray(Chk_Result)
         ? Chk_Result.length > 0
         : !!Chk_Result;
   
       // 쿼리 문자열 준비 (UPDATE/INSERT 재사용)
       const UpdateSql = `
        UPDATE [baroyeon_crm].[dbo].[APPMEMBERPROFILE2]
        SET
          sch_grade     = @Sch_Grade,
          abroad        = @Abroad,
          abroad_nation = @Abroad_Nation,
          abroad_name   = @Abroad_Name,
          abroad_major  = @Abroad_Specialty,
          abroad_type   = @Abroad_Type,
          abroad_year   = @Abroad_Year,
          abroad_mon    = @Abroad_Mon,
          abroad_etc    = @Abroad_Etc,
          sch_desc2     = @Sch_Desc2,
          study         = @Study,
          study_nation  = @Study_Nation,
          study_name    = @Study_Name,
          study_year1   = @Study_Year1,
          study_year2   = @Study_Year2,
          study_year    = @Study_Year,
          study_mon     = @Study_Mon,
          study_etc     = @Study_Etc
        WHERE appID = @EMFS_APPID;
       `;
   
       const InsertSql = `
        INSERT INTO [baroyeon_crm].[dbo].[APPMEMBERPROFILE2] (
          appID,
          sch_grade,
          abroad,
          abroad_nation, abroad_name, abroad_major, abroad_type, abroad_year, abroad_mon, abroad_etc,
          sch_desc2,
          study,
          study_nation, study_name, study_year1, study_year2, study_year, study_mon, study_etc
        )
        VALUES (
          @EMFS_APPID,
          @Sch_Grade,
          @Abroad,
          @Abroad_Nation, @Abroad_Name, @Abroad_Specialty, @Abroad_Type, @Abroad_Year, @Abroad_Mon, @Abroad_Etc,
          @Sch_Desc2,
          @Study,
          @Study_Nation, @Study_Name, @Study_Year1, @Study_Year2, @Study_Year, @Study_Mon, @Study_Etc
        );
       `;
   
      // 분기된 쿼리 선택
      let QueryApp = exists ? UpdateSql : InsertSql;
       
      const params = [
        { name: 'EMFS_APPID',     type: sql.VarChar, value: EMFS_APPID },
        { name: 'Sch_Grade',      type: sql.VarChar, value: Sch_Grade },
        { name: 'Abroad',         type: sql.Int, value: Abroad },
        { name: 'Abroad_Nation',  type: sql.VarChar, value: Abroad_Nation },
        { name: 'Abroad_Name',    type: sql.VarChar, value: Abroad_Name },
        { name: 'Abroad_Specialty',   type: sql.VarChar, value: Abroad_Specialty },
        { name: 'Abroad_Type',    type: sql.Int, value: Abroad_Type },
        { name: 'Abroad_Year',    type: sql.VarChar, value: Abroad_Year },
        { name: 'Abroad_Mon',     type: sql.VarChar, value: Abroad_Mon },
        { name: 'Abroad_Etc',     type: sql.VarChar, value: Abroad_Etc },
        { name: 'Sch_Desc2',      type: sql.VarChar, value: Sch_Desc2 },
        { name: 'Study',          type: sql.Int, value: Study },
        { name: 'Study_Nation',   type: sql.VarChar, value: Study_Nation },
        { name: 'Study_Name',     type: sql.VarChar, value: Study_Name },
        { name: 'Study_Year1',    type: sql.VarChar, value: Study_Year1 },
        { name: 'Study_Year2',    type: sql.VarChar, value: Study_Year2 },
        { name: 'Study_Year',     type: sql.Int, value: Study_Year },
        { name: 'Study_Mon',      type: sql.Int, value: Study_Mon },
        { name: 'Study_Etc',      type: sql.VarChar, value: Study_Etc },
      ];
      await executeQuery(QueryApp, params);

      // 학력 삭제와 등록을 한 번에 처리한다 (중간에 실패하면 기존 학력이 그대로 남는다)
      const SQuery = ` INSERT INTO [baroyeon_crm].[dbo].[APPMEMBERPROFILE2_SCHOOL] (
        appID, uid, sch_code, sch_eYear, sch_etc, sch_grad, sch_location, sch_major, sch_name, sch_sYear
      ) VALUES (
        @EMFS_APPID, 0, @Sch_Code, @Sch_EYear, @Sch_Etc, @Sch_Grad, @Sch_Location, @Sch_Specialty, @Sch_Name, @Sch_SYear
      ); `;

      await replaceRows(
        `DELETE FROM [baroyeon_crm].[dbo].[APPMEMBERPROFILE2_SCHOOL] WHERE appID = @EMFS_APPID;`,
        [{ name: 'EMFS_APPID', type: sql.VarChar, value: EMFS_APPID }],
        SQuery,
        (Educations || []).map((edu) => [
          { name: 'Sch_Code',     type: sql.VarChar, value: edu?.Sch_Code },
          { name: 'Sch_EYear',    type: sql.VarChar, value: edu?.Sch_EYear },
          { name: 'Sch_Etc',      type: sql.VarChar, value: edu?.Sch_Etc },
          { name: 'Sch_Grad',     type: sql.Int, value: edu?.Sch_Grad },
          { name: 'Sch_Location', type: sql.VarChar, value: edu?.Sch_Location },
          { name: 'Sch_Specialty',    type: sql.VarChar, value: edu?.Sch_Specialty },
          { name: 'Sch_Name',     type: sql.VarChar, value: edu?.Sch_Name },
          { name: 'Sch_SYear',    type: sql.VarChar, value: edu?.Sch_SYear },
        ]),
      );

    const MemUpdateChk = `
      UPDATE [baroyeon_crm].[dbo].[APPMEMBER]
        SET TAPMENU3 = '1'
      WHERE appID = @EMFS_APPID;
    `;
    await executeQuery(MemUpdateChk, [{ name: 'EMFS_APPID', type: sql.VarChar, value: EMFS_APPID }]);

    res.status(200).json({
      RET_STAT: "success",
      RET_DESC: "✅ 등록 성공",
      RET_CODE: "0000",
      
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({
      RET_STAT: "error",
      RET_DESC: "❌ 서버 오류 발생",
      RET_CODE: "1000",
    });
  }
}
//#############################################################
//#######                학력 등록 End                   #######
//#############################################################
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓

// ############################################################
// #####                학력 조회 Start                    #####
// ############################################################
const EMFS_APP3_SEL = async (req, res) => {
  try {
    const EMFS_APPID = req.body?.EMFS_APPID;
    if (!EMFS_APPID) {
      return res.status(400).json({
        RET_DESC: '❌ 잘못된 요청입니다. (EMFS_APPID 누락)',
        RET_CODE: '1001',
      });
    }

    const DQuery = ` SELECT
        Sch_Grade, Abroad, Abroad_Nation, Abroad_Name, Abroad_Major as Abroad_Specialty, Abroad_Type, Abroad_Year, Abroad_Mon, Abroad_Etc, 
        Sch_Desc2, Study, Study_Nation, Study_Name, Study_Year1, Study_Year2, Study_Year, Study_Mon, Study_Etc
      FROM [baroyeon_crm].[dbo].[APPMEMBERPROFILE2] 
      WHERE APPID = @EMFS_APPID
    `;

    const SQuery = ` SELECT
      Sch_Code, Sch_EYear, Sch_Etc, Sch_Grad, Sch_Location, Sch_Major as Sch_Specialty, Sch_Name, Sch_SYear
    FROM [baroyeon_crm].[dbo].[APPMEMBERPROFILE2_SCHOOL] 
    WHERE APPID = @EMFS_APPID  ORDER BY Sch_Code ASC, Sch_Idx ASC   -- 같은 구분(대학교를 두 곳 다닌 경우)은 입력한 순서대로
  `;

    const params = [{ name: 'EMFS_APPID', type: sql.VarChar, value: EMFS_APPID }];
    const resultD = await executeQuery(DQuery, params);
    const resultS = await executeQuery(SQuery, params);

    const dRows = Array.isArray(resultD?.recordset) ? resultD.recordset : (Array.isArray(resultD) ? resultD : []);
    const sRows = Array.isArray(resultS?.recordset) ? resultS.recordset : (Array.isArray(resultS) ? resultS : []);

    // 메인 프로필이 없으면 404
    if (!dRows || dRows.length === 0) {
      return res.status(404).json({
        RET_DESC: '🔎 조회 결과가 없습니다.',
        RET_CODE: '0404',
        RET_DATA: null,
      });
    }

    return res.status(200).json({
      RET_STAT: 'Success',
      RET_DESC: '✅ 조회 성공',
      RET_CODE: '0000',
      RET_DATA: dRows[0], sRows,
    });
  } catch (err) {
    console.error('학력 조회 중 오류 발생:', err);
    return res.status(500).json({
      RET_DATA: null,
      RET_DESC: '❌ 서버 오류가 발생했습니다.',
      RET_CODE: '1000',
    });
  }
};
// ############################################################
// #####                   학력 조회 End                   #####
// ############################################################

//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
//#############################################################
//#####                   가족 등록 Start                  #####
//#############################################################
// EMFS_APP4: 가족 정보 등록 (PROFILE1 + PROFILE1_FAMILY 업서트, APPMEMBER.TAPMENU4=1)
const EMFS_APP4 = async (req, res) => {
  try {
    const { EMFS_APPID, EMFS4_ITEMSCONTAINER } = req.body;
    if (!EMFS_APPID || !EMFS4_ITEMSCONTAINER) {
      return res.status(400).json({ RET_DESC: '❌ 잘못된 요청입니다. (필수값 누락)', RET_CODE: '1001' });
    }

    // payload 구조
    const {
      F01_Age, F01_Job_Aft, F01_Job_Bef, F01_Live_With, F01_Etc, F01_Local, F01_Name, F01_School_Code, F01_School_Name, // 부
      F02_Age, F02_Job_Aft, F02_Job_Bef, F02_Live_With, F02_Etc, F02_Local, F02_Name, F02_School_Code, F02_School_Name, // 모
      Brother_M, Brother_W, Brother_Th, Family_Etc, // 형제/자매 수 & 가족소개
      // 재혼/자녀 요약
      Marry_Child_M, Marry_Child_W, Marry_Custody,
      Marry_Etc1, Marry_Etc2, Marry_Kind, Marry_Mon, Marry_Sau, Marry_Year1, Marry_Year2, Marry_Year3,
      Familycations = [],
      Childcations  = [],
    } = EMFS4_ITEMSCONTAINER;

    // 배열 슬라이싱 & 유틸
    const sibs = (Familycations || []).slice(0, 3);
    const kids = (Childcations  || []).slice(0, 3);
    const S = (i, k, d = null) => (sibs[i] && sibs[i][k] != null ? sibs[i][k] : d);
    const C = (i, k, d = null) => (kids[i] && kids[i][k] != null ? kids[i][k] : d);

    // ──────────────────────────────────────────────────────────────
    // PROFILE1 존재여부 확인
    // ──────────────────────────────────────────────────────────────
    const QueryChk1 = ` SELECT 1 FROM [baroyeon_crm].[dbo].[APPMEMBERPROFILE1] WHERE appID = @EMFS_APPID; `;
    const chk1 = await executeQuery(QueryChk1, [
      { name: 'EMFS_APPID', type: sql.VarChar, value: EMFS_APPID },
    ]);
    const exists1 =
      Array.isArray(chk1?.recordset) ? chk1.recordset.length > 0 :
      Array.isArray(chk1) ? chk1.length > 0 : !!chk1;

    // PROFILE1 UPSERT (형제수/가족소개 + 재혼/자녀 요약)
    const UpdateSql1 = `
      UPDATE [baroyeon_crm].[dbo].[APPMEMBERPROFILE1]
      SET
        brother_m      = COALESCE(NULLIF(@Brother_M, ''), brother_m),
        brother_w      = COALESCE(NULLIF(@Brother_W, ''), brother_w),
        brother_th     = COALESCE(NULLIF(@Brother_Th, ''), brother_th),
        family_etc     = COALESCE(@Family_Etc, family_etc),

        marry_child_M  = COALESCE(NULLIF(@Marry_Child_M, ''), marry_child_M),
        marry_child_W  = COALESCE(NULLIF(@Marry_Child_W, ''), marry_child_W),
        marry_custody  = COALESCE(@Marry_Custody, marry_custody),
        marry_etc1     = COALESCE(@Marry_Etc1, marry_etc1),
        marry_etc2     = COALESCE(@Marry_Etc2, marry_etc2),
        marry_kind     = COALESCE(@Marry_Kind, marry_kind),
        marry_mon      = COALESCE(@Marry_Mon, marry_mon),
        marry_sau      = COALESCE(@Marry_Sau, marry_sau),
        marry_year1    = COALESCE(@Marry_Year1, marry_year1),
        marry_year2    = COALESCE(@Marry_Year2, marry_year2),
        marry_year3    = COALESCE(@Marry_Year3, marry_year3)
      WHERE appID = @EMFS_APPID;
      `;
    const InsertSql1 = `
      INSERT INTO [baroyeon_crm].[dbo].[APPMEMBERPROFILE1] (
        appID, brother_m, brother_w, brother_th, family_etc,
        marry_child_M, marry_child_W, marry_custody,
        marry_etc1, marry_etc2, marry_kind, marry_mon, marry_sau, marry_year1, marry_year2, marry_year3
      ) VALUES (
        @EMFS_APPID,
        COALESCE(NULLIF(@Brother_M, ''), 0),
        COALESCE(NULLIF(@Brother_W, ''), 0),
        COALESCE(NULLIF(@Brother_Th, ''), 0),
        @Family_Etc,

        COALESCE(NULLIF(@Marry_Child_M, ''), 0),
        COALESCE(NULLIF(@Marry_Child_W, ''), 0),
        @Marry_Custody,
        @Marry_Etc1, @Marry_Etc2, @Marry_Kind,
        COALESCE(@Marry_Mon, 0),
        @Marry_Sau, @Marry_Year1, @Marry_Year2, COALESCE(@Marry_Year3, 0)
      );
    `;
    const Params1 = [
      { name: 'EMFS_APPID',    type: sql.VarChar, value: EMFS_APPID },
      { name: 'Brother_M',     type: sql.Int, value: Brother_M ?? null },
      { name: 'Brother_W',     type: sql.Int, value: Brother_W ?? null },
      { name: 'Brother_Th',    type: sql.Int, value: Brother_Th ?? null },
      { name: 'Family_Etc',    type: sql.VarChar, value: Family_Etc ?? null },
      { name: 'Marry_Child_M', type: sql.Int, value: Marry_Child_M ?? null },
      { name: 'Marry_Child_W', type: sql.Int, value: Marry_Child_W ?? null },
      { name: 'Marry_Custody', type: sql.Int, value: Marry_Custody ?? null },
      { name: 'Marry_Etc1',    type: sql.VarChar, value: Marry_Etc1 ?? null },
      { name: 'Marry_Etc2',    type: sql.VarChar, value: Marry_Etc2 ?? null },
      { name: 'Marry_Kind',    type: sql.VarChar, value: Marry_Kind ?? null },
      { name: 'Marry_Mon',     type: sql.Int,     value: Marry_Mon ?? null },   // 개월 수
      { name: 'Marry_Sau',     type: sql.VarChar, value: Marry_Sau ?? null },
      { name: 'Marry_Year1',   type: sql.VarChar, value: Marry_Year1 ?? null }, // 'YYYY-MM'
      { name: 'Marry_Year2',   type: sql.VarChar, value: Marry_Year2 ?? null }, // 'YYYY-MM'
      { name: 'Marry_Year3',   type: sql.Int,     value: Marry_Year3 ?? null }, // 년 수
    ];
    await executeQuery(exists1 ? UpdateSql1 : InsertSql1, Params1);

    // ──────────────────────────────────────────────────────────────
    // PROFILE1_FAMILY 존재여부 확인
    // ──────────────────────────────────────────────────────────────
    const QueryChk2 = `
      SELECT 1
      FROM [baroyeon_crm].[dbo].[APPMEMBERPROFILE1_FAMILY]
      WHERE appID = @EMFS_APPID;
    `;
    const chk2 = await executeQuery(QueryChk2, [
      { name: 'EMFS_APPID', type: sql.VarChar, value: EMFS_APPID },
    ]);
    const exists2 =
      Array.isArray(chk2?.recordset) ? chk2.recordset.length > 0 :
      Array.isArray(chk2)            ? chk2.length > 0 : !!chk2;

    // PROFILE1_FAMILY UPSERT (부/모 + 형제 3 + 자녀 3)
    const UpdateSql2 = `
      UPDATE [baroyeon_crm].[dbo].[APPMEMBERPROFILE1_FAMILY]
      SET
        -- 부
        f01_age=@F01_Age, f01_job_after=@F01_Job_Aft, f01_job_before=@F01_Job_Bef, f01_live_with=@F01_Live_With,
        f01_etc=@F01_Etc, f01_local=@F01_Local, f01_name=@F01_Name, f01_school_code=@F01_School_Code, f01_school_name=@F01_School_Name,
        -- 모
        f02_age=@F02_Age, f02_job_after=@F02_Job_Aft, f02_job_before=@F02_Job_Bef, f02_live_with=@F02_Live_With,
        f02_etc=@F02_Etc, f02_local=@F02_Local, f02_name=@F02_Name, f02_school_code=@F02_School_Code, f02_school_name=@F02_School_Name,
        -- 형제 f03~f05
        f03_age=@F03_Age, f03_job=@F03_Job, f03_live_with=@F03_Live_With, f03_local=@F03_Local, f03_married=@F03_Married,
        f03_name=@F03_Name, f03_relation=@F03_Relation, f03_school_code=@F03_School_Code, f03_school_name=@F03_School_Name,
        f04_age=@F04_Age, f04_job=@F04_Job, f04_live_with=@F04_Live_With, f04_local=@F04_Local, f04_married=@F04_Married,
        f04_name=@F04_Name, f04_relation=@F04_Relation, f04_school_code=@F04_School_Code, f04_school_name=@F04_School_Name,
        f05_age=@F05_Age, f05_job=@F05_Job, f05_live_with=@F05_Live_With, f05_local=@F05_Local, f05_married=@F05_Married,
        f05_name=@F05_Name, f05_relation=@F05_Relation, f05_school_code=@F05_School_Code, f05_school_name=@F05_School_Name,
        -- 자녀 c01~c03
        c01_age=@C01_Age, c01_job=@C01_Job, c01_live_with=@C01_Live_With, c01_married=@C01_Married,
        c01_name=@C01_Name, c01_school_code=@C01_School_Code, c01_school_name=@C01_School_Name,
        c01_sex=@C01_Sex, c01_type1=@C01_Type1, c01_type2=@C01_Type2, c01_type3=@C01_Type3,
        c02_age=@C02_Age, c02_job=@C02_Job, c02_live_with=@C02_Live_With, c02_married=@C02_Married,
        c02_name=@C02_Name, c02_school_code=@C02_School_Code, c02_school_name=@C02_School_Name,
        c02_sex=@C02_Sex, c02_type1=@C02_Type1, c02_type2=@C02_Type2, c02_type3=@C02_Type3,
        c03_age=@C03_Age, c03_job=@C03_Job, c03_live_with=@C03_Live_With, c03_married=@C03_Married,
        c03_name=@C03_Name, c03_school_code=@C03_School_Code, c03_school_name=@C03_School_Name,
        c03_sex=@C03_Sex, c03_type1=@C03_Type1, c03_type2=@C03_Type2, c03_type3=@C03_Type3
      WHERE appID=@EMFS_APPID;
    `;
    const InsertSql2 = `
      INSERT INTO [baroyeon_crm].[dbo].[APPMEMBERPROFILE1_FAMILY] (
        appID,
        -- 부
        f01_age, f01_Job_after, f01_job_before, f01_live_with, f01_etc, f01_local, f01_name, f01_school_code, f01_school_name,
        -- 모
        f02_age, f02_job_after, f02_job_before, f02_live_with, f02_etc, f02_local, f02_name, f02_school_code, f02_school_name,
        -- 형제
        f03_age, f03_job, f03_live_with, f03_local, f03_married, f03_name, f03_relation, f03_school_code, f03_school_name,
        f04_age, f04_job, f04_live_with, f04_local, f04_married, f04_name, f04_relation, f04_school_code, f04_school_name,
        f05_age, f05_job, f05_live_with, f05_local, f05_married, f05_name, f05_relation, f05_school_code, f05_school_name,
        -- 자녀
        c01_age, c01_job, c01_live_with, c01_married, c01_name, c01_school_code, c01_school_name, c01_sex, c01_type1, c01_type2, c01_type3,
        c02_age, c02_job, c02_live_with, c02_married, c02_name, c02_school_code, c02_school_name, c02_sex, c02_type1, c02_type2, c02_type3,
        c03_age, c03_job, c03_live_with, c03_married, c03_name, c03_school_code, c03_school_name, c03_sex, c03_type1, c03_type2, c03_type3
      ) VALUES (
        @EMFS_APPID,
        -- 부
        @F01_Age, @F01_Job_Aft, @F01_Job_Bef, @F01_Live_With, @F01_Etc, @F01_Local, @F01_Name, @F01_School_Code, @F01_School_Name,
        -- 모
        @F02_Age, @F02_Job_Aft, @F02_Job_Bef, @F02_Live_With, @F02_Etc, @F02_Local, @F02_Name, @F02_School_Code, @F02_School_Name,
        -- 형제
        @F03_Age, @F03_Job, @F03_Live_With, @F03_Local, @F03_Married, @F03_Name, @F03_Relation, @F03_School_Code, @F03_School_Name,
        @F04_Age, @F04_Job, @F04_Live_With, @F04_Local, @F04_Married, @F04_Name, @F04_Relation, @F04_School_Code, @F04_School_Name,
        @F05_Age, @F05_Job, @F05_Live_With, @F05_Local, @F05_Married, @F05_Name, @F05_Relation, @F05_School_Code, @F05_School_Name,
        -- 자녀
        @C01_Age, @C01_Job, @C01_Live_With, @C01_Married, @C01_Name, @C01_School_Code, @C01_School_Name, @C01_Sex, @C01_Type1, @C01_Type2, @C01_Type3,
        @C02_Age, @C02_Job, @C02_Live_With, @C02_Married, @C02_Name, @C02_School_Code, @C02_School_Name, @C02_Sex, @C02_Type1, @C02_Type2, @C02_Type3,
        @C03_Age, @C03_Job, @C03_Live_With, @C03_Married, @C03_Name, @C03_School_Code, @C03_School_Name, @C03_Sex, @C03_Type1, @C03_Type2, @C03_Type3
      );
    `;

    // Params2 (루프로 생성)
    const Params2 = [
      { name: 'EMFS_APPID', type: sql.VarChar, value: EMFS_APPID },

      // 부
      { name: 'F01_Age',         type: sql.VarChar, value: F01_Age ?? null },
      { name: 'F01_Job_Aft',     type: sql.VarChar, value: F01_Job_Aft ?? null },
      { name: 'F01_Job_Bef',     type: sql.VarChar, value: F01_Job_Bef ?? null },
      { name: 'F01_Live_With',   type: sql.VarChar, value: F01_Live_With ?? null },
      { name: 'F01_Etc',         type: sql.VarChar, value: F01_Etc ?? null },
      { name: 'F01_Local',       type: sql.VarChar, value: F01_Local ?? null },
      { name: 'F01_Name',        type: sql.VarChar, value: F01_Name ?? null },
      { name: 'F01_School_Code', type: sql.VarChar, value: F01_School_Code ?? null },
      { name: 'F01_School_Name', type: sql.VarChar, value: F01_School_Name ?? null },

      // 모
      { name: 'F02_Age',         type: sql.VarChar, value: F02_Age ?? null },
      { name: 'F02_Job_Aft',     type: sql.VarChar, value: F02_Job_Aft ?? null },
      { name: 'F02_Job_Bef',     type: sql.VarChar, value: F02_Job_Bef ?? null },
      { name: 'F02_Live_With',   type: sql.VarChar, value: F02_Live_With ?? null },
      { name: 'F02_Etc',         type: sql.VarChar, value: F02_Etc ?? null },
      { name: 'F02_Local',       type: sql.VarChar, value: F02_Local ?? null },
      { name: 'F02_Name',        type: sql.VarChar, value: F02_Name ?? null },
      { name: 'F02_School_Code', type: sql.VarChar, value: F02_School_Code ?? null },
      { name: 'F02_School_Name', type: sql.VarChar, value: F02_School_Name ?? null },
    ];


    const joinSchoolCode = (cRaw, gRaw) => {
      const c = String(cRaw ?? '').trim();
      const g = String(gRaw ?? '').trim();
    
      // 앞코드가 없거나 '0'이면 저장하지 않음
      if (!c || c === '0') return null;
    
      // 미취학(8), 기타(10): G가 '0'이어도 유효
      if (c === '8' || c === '10') {
        return Number(`${c}${g || '0'}`); // '8'+'0' → 80, '10'+'0' → 100
      }
    
      // 그 외: G도 반드시 유효
      if (!g || g === '0') return null;
      return Number(`${c}${g}`); // 예: '5'+'1' → 51, '10'+'5' → 105
    }

    // 형제/자매 f03~f05
    [['F03',0],['F04',1],['F05',2]].forEach(([prefix, i]) => {
      Params2.push(
        { name: `${prefix}_Age`,         type: sql.VarChar, value: S(i, 'F_Age') ?? null },
        { name: `${prefix}_Job`,         type: sql.VarChar, value: S(i, 'F_Job') ?? null },
        { name: `${prefix}_Live_With`,   type: sql.VarChar, value: S(i, 'F_Live_With') ?? null },
        { name: `${prefix}_Local`,       type: sql.VarChar, value: S(i, 'F_Local') ?? null },
        { name: `${prefix}_Married`,     type: sql.VarChar, value: S(i, 'F_Married') ?? null },
        { name: `${prefix}_Name`,        type: sql.VarChar, value: S(i, 'F_Name') ?? null },
        { name: `${prefix}_Relation`,    type: sql.Int, value: S(i, 'F_Relation') ?? null },
        { name: `${prefix}_School_Code`, type: sql.Int, value: (() => joinSchoolCode(S(i,'F_School_Code'), S(i,'F_School_CodeG')))() },
        { name: `${prefix}_School_Name`, type: sql.VarChar, value: S(i, 'F_School_Name') ?? null },
      );
    });

    // 자녀 c01~c03
    [['C01',0],['C02',1],['C03',2]].forEach(([prefix, i]) => {
      Params2.push(
        { name: `${prefix}_Age`,         type: sql.VarChar, value: C(i, 'C_Age') ?? null },
        { name: `${prefix}_Job`,         type: sql.VarChar, value: C(i, 'C_Job') ?? null },
        { name: `${prefix}_Live_With`,   type: sql.VarChar, value: C(i, 'C_Live_With') ?? null },
        { name: `${prefix}_Married`,     type: sql.VarChar, value: C(i, 'C_Married') ?? null },
        { name: `${prefix}_Name`,        type: sql.VarChar, value: C(i, 'C_Name') ?? C(i, 'C_Type') ?? null },
        { name: `${prefix}_School_Code`, type: sql.Int, value: (() => joinSchoolCode(C(i,'C_School_Code'), C(i,'C_School_CodeG')))() },
        { name: `${prefix}_School_Name`, type: sql.VarChar, value: C(i, 'C_School_Name') ?? null },
        { name: `${prefix}_Sex`,         type: sql.Int, value: C(i, 'C_Sex') ?? null },
        { name: `${prefix}_Type1`,       type: sql.VarChar, value: C(i, 'C_Type1') ?? null },
        { name: `${prefix}_Type2`,       type: sql.VarChar, value: C(i, 'C_Type2') ?? null },
        { name: `${prefix}_Type3`,       type: sql.VarChar, value: C(i, 'C_Type3') ?? null },
      );
    });

    await executeQuery(exists2 ? UpdateSql2 : InsertSql2, Params2);

    // ──────────────────────────────────────────────────────────────
    // 진행상태 플래그
    // ──────────────────────────────────────────────────────────────
    const MemUpdate = ` UPDATE [baroyeon_crm].[dbo].[APPMEMBER] SET TAPMENU4 = '1' WHERE appID = @EMFS_APPID; `;
    await executeQuery(MemUpdate, [{ name: 'EMFS_APPID', type: sql.VarChar, value: EMFS_APPID }]);

    return res.status(200).json({
      RET_STAT: 'success',
      RET_DESC: '✅ 등록 성공',
      RET_CODE: '0000',
    });

  } catch (err) {
    console.error('가족 등록 오류 [EMFS_APP4] Error:', err);
    return res.status(500).json({
      RET_STAT: 'error',
      RET_DESC: '❌ 서버 오류 발생',
      RET_CODE: '1000',
    });
  }
};
//#############################################################
//#####                    가족 등록 End                   #####
//#############################################################
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓

// ############################################################
// #####                가족 조회 Start                    #####
// ############################################################
const EMFS_APP4_SEL = async (req, res) => {
  try {
    const EMFS_APPID = req.body?.EMFS_APPID;
    if (!EMFS_APPID) {
      return res.status(400).json({
        RET_DESC: '❌ 잘못된 요청입니다. (EMFS_APPID 누락)',
        RET_CODE: '1001',
      });
    }
    
    const compact = (obj) =>
      Object.fromEntries(
        Object.entries(obj).filter(([_, v]) =>
          !(v === null || v === undefined || (typeof v === 'string' && v.trim() === ''))
        )
      );
    
    // const isEmpty = (obj) => Object.keys(obj).length === 0;
    function isEmpty(obj) {
      if (!obj) return true;
      if (Array.isArray(obj)) return obj.length === 0;
      if (typeof obj === 'object') return Object.keys(obj).length === 0;
      return false;
    }


    // 1) 요약(프로필1)
    const P1_QUERY = `
      SELECT
        brother_m, brother_w, brother_th, family_etc, marry_child_m, marry_child_w, marry_custody,
        marry_etc1, marry_etc2, marry_kind, marry_mon, marry_sau, marry_year1, marry_year2, marry_year3
      FROM [baroyeon_crm].[dbo].[APPMEMBERPROFILE1]
      WHERE appID = @EMFS_APPID;
    `;

    // 2) 가족/자녀(한 번에 읽고 아래에서 배열로 변환)
    const FAM_QUERY = `
      SELECT
        -- F01(부)
        f01_age,
        f01_job_after,
        f01_job_before,
        f01_live_with,
        f01_etc,
        f01_local,
        f01_name,
        f01_school_code,
        f01_school_name,

        -- F02(모)
        f02_age,
        f02_job_after,
        f02_job_before,
        f02_live_with,
        f02_etc,
        f02_local,
        f02_name,
        f02_school_code,
        f02_school_name,

        -- F03/F04/F05(형제)
        f03_age, f03_job, f03_live_with, f03_local, f03_married, f03_name, f03_relation, f03_school_code, f03_school_name,
        f04_age, f04_job, f04_live_with, f04_local, f04_married, f04_name, f04_relation, f04_school_code, f04_school_name,
        f05_age, f05_job, f05_live_with, f05_local, f05_married, f05_name, f05_relation, f05_school_code, f05_school_name,

        -- C01/C02/C03(자녀)
        c01_age, c01_job, c01_live_with, c01_married, c01_name, c01_school_code, c01_school_name, c01_sex, c01_type1, c01_type2, c01_type3,
        c02_age, c02_job, c02_live_with, c02_married, c02_name, c02_school_code, c02_school_name, c02_sex, c02_type1, c02_type2, c02_type3,
        c03_age, c03_job, c03_live_with, c03_married, c03_name, c03_school_code, c03_school_name, c03_sex, c03_type1, c03_type2, c03_type3
      FROM [baroyeon_crm].[dbo].[APPMEMBERPROFILE1_FAMILY]
      WHERE appID = @EMFS_APPID;
    `;

    const params = [{ name: 'EMFS_APPID', type: sql.VarChar, value: EMFS_APPID }];

    const [p1Res, famRes] = await Promise.all([
      executeQuery(P1_QUERY, params),
      executeQuery(FAM_QUERY, params),
    ]);

    // 안전 분리 유틸(공용)
    const splitSchoolCode = (raw) => {
      const s = String(raw ?? '').trim();
      if (!s) return { code: null, codeG: null };
      if (s.startsWith('10')) {
        return { code: '10', codeG: s.charAt(2) || null };
      }
      return { code: s.charAt(0) || null, codeG: s.charAt(1) || null };
    }

    const P1 = Array.isArray(p1Res?.recordset) ? p1Res.recordset[0] : (Array.isArray(p1Res) ? p1Res[0] : null);
    const famRow = Array.isArray(famRes?.recordset) ? famRes.recordset[0] : (Array.isArray(famRes) ? famRes[0] : null);

    // famRow가 없으면 빈 배열
    const Familycations = [];
    const Childcations = [];

    // famRow에서 부모 객체 만들기 (빈 값 제거)
    const f01 = famRow ? compact({
      f01_age:         famRow.f01_age,
      f01_job_after:   famRow.f01_job_after,  // ← SELECT에서 alias로 맞춘 컬럼
      f01_job_before:  famRow.f01_job_before,
      f01_live_with:   famRow.f01_live_with,
      f01_etc:         famRow.f01_etc,
      f01_local:       famRow.f01_local,
      f01_name:        famRow.f01_name,
      f01_school_code: famRow.f01_school_code,
      f01_school_name: famRow.f01_school_name,
    }) : null;

    const f02 = famRow ? compact({
      f02_age:         famRow.f02_age,
      f02_job_after:   famRow.f02_job_after,
      f02_job_before:  famRow.f02_job_before,
      f02_live_with:   famRow.f02_live_with,
      f02_etc:         famRow.f02_etc,
      f02_local:       famRow.f02_local,
      f02_name:        famRow.f02_name,
      f02_school_code: famRow.f02_school_code,
      f02_school_name: famRow.f02_school_name,
    }) : null;

    // P1에 주입(비어있으면 키 자체를 안 넣음)
    if (!isEmpty(f01)) P1.F01 = f01;
    if (!isEmpty(f02)) P1.F02 = f02;

    if (famRow) {
      // F03
      const { code: f03code, codeG: f03codeG } = splitSchoolCode(famRow?.f03_school_code);
      const f03 = compact({
        F_Age:          famRow.f03_age,
        F_Job:          famRow.f03_job,
        F_Live_With:    famRow.f03_live_with,
        F_Local:        famRow.f03_local,
        F_Married:      famRow.f03_married,
        F_Name:         famRow.f03_name,
        F_Relation:     famRow.f03_relation,
        F_School_Code:  f03code,
        F_School_CodeG:  f03codeG,
        F_School_Name:  famRow.f03_school_name,
      });
      if (!isEmpty(f03)) Familycations.push(f03);

      // F04
      const { code: f04code, codeG: f04codeG } = splitSchoolCode(famRow?.f04_school_code);
      const f04 = compact({
        F_Age:          famRow.f04_age,
        F_Job:          famRow.f04_job,
        F_Live_With:    famRow.f04_live_with,
        F_Local:        famRow.f04_local,
        F_Married:      famRow.f04_married,
        F_Name:         famRow.f04_name,
        F_Relation:     famRow.f04_relation,
        F_School_Code:  f04code,
        F_School_CodeG:  f04codeG,
        F_School_Name:  famRow.f04_school_name,
      });
      if (!isEmpty(f04)) Familycations.push(f04);

      // F05
      const { code: f05code, codeG: f05codeG } = splitSchoolCode(famRow?.f05_school_code);
      const f05 = compact({
        F_Age:          famRow.f05_age,
        F_Job:          famRow.f05_job,
        F_Live_With:    famRow.f05_live_with,
        F_Local:        famRow.f05_local,
        F_Married:      famRow.f05_married,
        F_Name:         famRow.f05_name,
        F_Relation:     famRow.f05_relation,
        F_School_Code:  f05code,
        F_School_CodeG:  f05codeG,
        F_School_Name:  famRow.f05_school_name,
      });
      if (!isEmpty(f05)) Familycations.push(f05);

      // C01
      const { code: code01, codeG: codeG01 } = splitSchoolCode(famRow?.c01_school_code);
      const c01 = compact({
        C_Age:          famRow.c01_age,
        C_Job:          famRow.c01_job,
        C_Live_With:    famRow.c01_live_with,
        C_Married:      famRow.c01_married,
        C_Name:         famRow.c01_name,
        C_School_Code:  code01,
        C_School_CodeG: codeG01,
        C_School_Name:  famRow.c01_school_name,
        C_Sex:          famRow.c01_sex,
        C_Type1:        famRow.c01_type1,
        C_Type2:        famRow.c01_type2,
        C_Type3:        famRow.c01_type3,
      });
      if (!isEmpty(c01)) Childcations.push(c01);

      // C02
      const { code: code02, codeG: codeG02 } = splitSchoolCode(famRow?.c02_school_code);
      const c02 = compact({
        C_Age:          famRow.c02_age,
        C_Job:          famRow.c02_job,
        C_Live_With:    famRow.c02_live_with,
        C_Married:      famRow.c02_married,
        C_Name:         famRow.c02_name,
        C_School_Code:  code02,
        C_School_CodeG: codeG02,
        C_School_Name:  famRow.c02_school_name,
        C_Sex:          famRow.c02_sex,
        C_Type1:        famRow.c02_type1,
        C_Type2:        famRow.c02_type2,
        C_Type3:        famRow.c02_type3,
      });
      if (!isEmpty(c02)) Childcations.push(c02);

      // C03
      const { code: code03, codeG: codeG03 } = splitSchoolCode(famRow?.c03_school_code);
      const c03 = compact({
        C_Age:          famRow.c03_age,
        C_Job:          famRow.c03_job,
        C_Live_With:    famRow.c03_live_with,
        C_Married:      famRow.c03_married,
        C_Name:         famRow.c03_name,
        C_School_Code:  code03,
        C_School_CodeG: codeG03,
        C_School_Name:  famRow.c03_school_name,
        C_Sex:          famRow.c03_sex,
        C_Type1:        famRow.c03_type1,
        C_Type2:        famRow.c03_type2,
        C_Type3:        famRow.c03_type3,
      });
      if (!isEmpty(c03)) Childcations.push(c03);
    }

    return res.status(200).json({
      RET_STAT: 'Success',
      RET_DESC: '✅ 조회 성공',
      RET_CODE: '0000',
      RET_DATA: P1 || null,          // 프로필1(요약)
      Familycations,                  // [ {f01_*}, {f02_*}, {f03_*}, {f04_*}, {f05_*} ]
      Childcations                    // [ {c01_*}, {c02_*}, {c03_*} ]
    });
  } catch (err) {
    console.error('가족 조회 중 오류 발생:', err);
    return res.status(500).json({
      RET_DATA: null,
      RET_DESC: '❌ 서버 오류가 발생했습니다.',
      RET_CODE: '1000',
    });
  }
};

// ############################################################
// #####                   가족 조회 End                   #####
// ############################################################

//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
//#############################################################
//####                  희망상대 등록 Start                 ####
//#############################################################
const EMFS_APP5 = async (req, res) => {
  try {
    const { EMFS_APPID, EMFS_ITEMSCONTAINER } = req.body;

    if (!EMFS_APPID || !EMFS_ITEMSCONTAINER) {
      return res.status(400).json({
        RET_DESC: '❌ 잘못된 요청입니다. (EMFS_APPID 누락)',
        RET_CODE: '1001',
      });
    }

    const {
      Age, Child, Height, Jobs, Married, Religion, School, 
      Importorder1, Importorder2, Importorder3, Matchpoint1, Matchpoint2, Matchpoint3, 
    } = EMFS_ITEMSCONTAINER;

    // "value|hopematch" → { detcode, hopematch }
    const parsePipe = (v) => {
      if (typeof v !== 'string') return null;
      const [code, hm] = v.split('|');
      if (!code) return null;
      const hopematch = String(Number(hm || '0')); // '0' | '2' | '3' 등
      return { detcode: String(code), hopematch };
    };

    // divcode별 rows 생성 (+ 기본행 1건 포함)
    // ✅ 변경점: hopematch 값이 0이어도 모두 INSERT
    const buildRows = (divcode, mapObj) => {
      const rows = [
        { divcode, detcode: '00000000', hopematch: '0' }, // 기본행
      ];
      if (mapObj && typeof mapObj === 'object') {
        for (const k of Object.keys(mapObj)) {
          const p = parsePipe(mapObj[k]);
          if (!p) continue;
          rows.push({ divcode, detcode: p.detcode, hopematch: p.hopematch });
        }
      }
      return rows;
    };

    const rows = [
      ...buildRows('job',      Jobs),
      ...buildRows('religion', Religion),
      ...buildRows('school',   School),
      ...buildRows('age',      Age),
      ...buildRows('height',   Height),
      ...buildRows('married',  Married),
      ...buildRows('child',    Child),
    ];

    // 다중 VALUES 파라미터 구성
    const params = [
      { name: 'EMFS_APPID', type: sql.VarChar, value: EMFS_APPID },
      { name: 'COPYDIV',    type: sql.Char(1), value: '0' },
      { name: 'MATCHPOINT1',  type: sql.NVarChar, value: Matchpoint1 ?? null },
      { name: 'MATCHPOINT2',  type: sql.NVarChar, value: Matchpoint2 ?? null },
      { name: 'MATCHPOINT3',  type: sql.NVarChar, value: Matchpoint3 ?? null },
      { name: 'IMPORTORDER1', type: sql.Int,      value: Importorder1 != null ? Number(Importorder1) : null },
      { name: 'IMPORTORDER2', type: sql.Int,      value: Importorder2 != null ? Number(Importorder2) : null },
      { name: 'IMPORTORDER3', type: sql.Int,      value: Importorder3 != null ? Number(Importorder3) : null },
    ];

    const valuesSql = rows.map((r, i) => {
      params.push(
        { name: `DIVCODE_${i}`,   type: sql.VarChar, value: r.divcode },    // varchar(10)
        { name: `DETCODE_${i}`,   type: sql.VarChar, value: r.detcode },    // varchar(8)
        { name: `HOPEMATCH_${i}`, type: sql.Char(1), value: r.hopematch }   // char(1)
      );
      return `(@EMFS_APPID, @COPYDIV, @DIVCODE_${i}, @DETCODE_${i}, @HOPEMATCH_${i})`;
    }).join(',\n');

    const batch = `
      SET XACT_ABORT ON;
      SET NOCOUNT ON;

      BEGIN TRAN;

      DELETE FROM [baroyeon_crm].[dbo].[APPMEMBERPROFILE4] WHERE appID = @EMFS_APPID AND copydiv = @COPYDIV;

      INSERT INTO [baroyeon_crm].[dbo].[APPMEMBERPROFILE4] (appID, copydiv, divcode, detcode, hopematch) VALUES ${valuesSql};

      IF EXISTS (SELECT 1 FROM [baroyeon_crm].[dbo].[APPMEMBERPROFILE3] WHERE appID = @EMFS_APPID)
      BEGIN
          UPDATE [baroyeon_crm].[dbo].[APPMEMBERPROFILE3]
          SET 
            MATCHPOINT1  = @MATCHPOINT1,
            MATCHPOINT2  = @MATCHPOINT2,
            MATCHPOINT3  = @MATCHPOINT3,
            IMPORTORDER1 = @IMPORTORDER1,
            IMPORTORDER2 = @IMPORTORDER2,
            IMPORTORDER3 = @IMPORTORDER3
          WHERE appID = @EMFS_APPID;
      END
      ELSE
      BEGIN
          INSERT INTO [baroyeon_crm].[dbo].[APPMEMBERPROFILE3]
            (appID, MATCHPOINT1, MATCHPOINT2, MATCHPOINT3, IMPORTORDER1, IMPORTORDER2, IMPORTORDER3)
          VALUES
            (@EMFS_APPID, @MATCHPOINT1, @MATCHPOINT2, @MATCHPOINT3, @IMPORTORDER1, @IMPORTORDER2, @IMPORTORDER3);
      END

      UPDATE [baroyeon_crm].[dbo].[APPMEMBER] SET TAPMENU5 = '1' WHERE appID = @EMFS_APPID;

      COMMIT TRAN;
    `;

    await executeQuery(batch, params);

    return res.status(200).json({
      RET_STAT: 'success',
      RET_DESC: '✅ 등록 성공',
      RET_CODE: '0000',
    });

  } catch (err) {
    console.error('희망상대 등록 오류 [EMFS_APP5] Error:', err);
    return res.status(500).json({
      RET_STAT: 'error',
      RET_DESC: '❌ 서버 오류 발생',
      RET_CODE: '1000',
    });
  }
};
//#############################################################
//####                  희망상대 등록 End                   ####
//#############################################################
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓

//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
//#############################################################
//####                  희망상대 조회 Start                 ####
//#############################################################
const EMFS_APP5_SEL = async (req, res) => {
  try {
    const { EMFS_APPID } = req.body;
    if (!EMFS_APPID) {
      return res.status(400).json({
        RET_DESC: '❌ 잘못된 요청입니다. (EMFS_APPID 누락)',
        RET_CODE: '1001',
      });
    }

    // PROFILE4 조회
    const sqlProfile4 = `
      SELECT divcode, detcode, hopematch FROM [baroyeon_crm].[dbo].[APPMEMBERPROFILE4]
      WHERE appID = @EMFS_APPID ORDER BY divcode, detcode
    `;
    const rows4 = await executeQuery(sqlProfile4, [
      { name: 'EMFS_APPID', type: sql.VarChar, value: EMFS_APPID },
    ]);

    // PROFILE3 조회
    const sqlProfile3 = `
      SELECT Matchpoint1, Matchpoint2, Matchpoint3, Importorder1, Importorder2, Importorder3
      FROM [baroyeon_crm].[dbo].[APPMEMBERPROFILE3]
      WHERE appID = @EMFS_APPID
    `;
    const rows3 = await executeQuery(sqlProfile3, [
      { name: 'EMFS_APPID', type: sql.VarChar, value: EMFS_APPID },
    ]);

    // ------------------------------------------------------
    // 가공: divcode 별로 묶어서 프론트와 동일한 구조로 반환
    // ------------------------------------------------------
    const grouped = {
      Age: {}, Child: {}, Height: {}, Jobs: {}, Married: {}, Religion: {}, School: {}
    };

    const rs4 = rows4?.recordset ?? rows4; // executeQuery 구현 호환
    if (Array.isArray(rs4)) {
      rs4.forEach(({ divcode, detcode, hopematch }) => {
        const key = String(divcode || '').toLowerCase();   // ✅ 소문자 기준
        const val = `${detcode}|${hopematch}`;
        switch (key) {
          case 'age':      grouped.Age[detcode]      = val; break;
          case 'child':    grouped.Child[detcode]    = val; break;
          case 'height':   grouped.Height[detcode]   = val; break;
          case 'job':      grouped.Jobs[detcode]     = val; break;
          case 'married':  grouped.Married[detcode]  = val; break;
          case 'religion': grouped.Religion[detcode] = val; break;
          case 'school':   grouped.School[detcode]   = val; break;
          default: break;
        }
      });
    }

    const profile3 = (rows3?.recordset ?? rows3)?.[0] || {};

    return res.status(200).json({
      RET_STAT: 'success',
      RET_DESC: '✅ 조회 성공',
      RET_CODE: '0000',
      RET_DATA: {
        ...grouped,
        Importorder1: profile3.Importorder1 ?? null,
        Importorder2: profile3.Importorder2 ?? null,
        Importorder3: profile3.Importorder3 ?? null,
        Matchpoint1: profile3.Matchpoint1 ?? null,
        Matchpoint2: profile3.Matchpoint2 ?? null,
        Matchpoint3: profile3.Matchpoint3 ?? null,
      },
    });

  } catch (err) {
    console.error('[EMFS_APP5_SE] Error:', err);
    return res.status(500).json({
      RET_STAT: 'error',
      RET_DESC: '❌ 서버 오류 발생',
      RET_CODE: '1000',
    });
  }
};
//#############################################################
//####                  희망상대 조회 End                   ####
//#############################################################
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓

//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
//#############################################################
//####                    추가정보 등록 Start               ####
//#############################################################
const EMFS_APP6 = async (req, res) => {
  try{
    const { EMFS_APPID, EMFS_ITEMSCONTAINER } = req.body;
    
    if (!EMFS_APPID || !EMFS_ITEMSCONTAINER) {
      return res.status(400).json({
        RET_DESC: '❌ 잘못된 요청입니다. (필수값 누락)',
        RET_CODE: '1001',
      });
    }

    const {
      My_Str1, My_Str2, My_Str3, My_Str4, My_Str5,
      My_Interest1, My_Interest2, My_Interest4, My_Interest5,
      My_Interest5_Etc, My_Interest7_Etc, My_Interest8_Etc, My_Interest9_Etc
    } = EMFS_ITEMSCONTAINER;
    
    // ✅ 멀티셀렉트 → CSV 직렬화 (숫자/숫자문자만 허용, 공백/중복 제거, 길이 제한)
    const toCsv = (val, { maxLen = 200 } = {}) => {
      if (!val) return null;
      const arr = Array.isArray(val) ? val : [val];
      const cleaned = Array.from(
        new Set(
          arr
            .map(String)
            .map(s => s.trim())
            .filter(s => s.length > 0 && /^[0-9]+$/.test(s)) // 숫자 코드만 허용
        )
      );
      if (cleaned.length === 0) return null;
      const csv = cleaned.join(',');
      return csv.length > maxLen ? csv.slice(0, maxLen) : csv;
    };

    // 존재 여부 확인
    const QueryChk = ` SELECT 1 FROM [baroyeon_crm].[dbo].[APPMEMBERPROFILE3] WHERE appID = @EMFS_APPID `;
    const Params_Chk = { name: 'EMFS_APPID', type: sql.VarChar, value: EMFS_APPID };
    const Chk_Result = await executeQuery(QueryChk, [Params_Chk]);

    // recordset 기반 존재 여부 판단
    const exists = Array.isArray(Chk_Result?.recordset) 
    ? Chk_Result.recordset.length > 0
    : Array.isArray(Chk_Result)
      ? Chk_Result.length > 0
      : !!Chk_Result;

    // 쿼리 문자열 준비 (UPDATE/INSERT 재사용)
    const UpdateSql = `
      UPDATE [baroyeon_crm].[dbo].[APPMEMBERPROFILE3]
        SET
          my_Str1 = ISNULL(@My_Str1, my_Str1),
          my_Str2				    = @My_Str2,
          my_Str3 = ISNULL(@My_Str3, my_Str3),
          my_Str4				    = @My_Str4,			
          my_Str5				    = @My_Str5,
          my_interest1		  = @My_Interest1,
          my_interest2		  = @My_Interest2,
          my_interest5		  = @My_Interest5,
          my_interest5_etc	= @My_Interest5_Etc,
          my_interest7_etc	= @My_Interest7_Etc,
          my_interest8_etc	= @My_Interest8_Etc,
          my_interest9_etc	= @My_Interest9_Etc
      WHERE appID = @EMFS_APPID;
    `;

    const InsertSql = `
      INSERT INTO [baroyeon_crm].[dbo].[APPMEMBERPROFILE3] (
        appID,
        my_Str1, my_Str2, my_Str3, my_Str4, my_Str5,
        my_interest1, my_interest2, my_interest4, my_interest5,
        my_interest5_etc, my_interest7_etc, my_interest8_etc, my_interest9_etc
      ) VALUES  (
        @EMFS_APPID,
        @My_Str1, @My_Str2, @My_Str3, @My_Str4, @My_Str5,
        @My_Interest1, @My_Interest2, NULL, @My_Interest5,
        @My_Interest5_Etc, @My_Interest7_Etc, @My_Interest8_Etc, @My_Interest9_Etc
      );
    `;

    // 분기된 쿼리 선택
    let QueryApp = exists ? UpdateSql : InsertSql;

    const params = [
      { name: 'EMFS_APPID',         type: sql.VarChar, value: EMFS_APPID },
      { name: 'My_Str1',            type: sql.VarChar, value: My_Str1 ?? null },
      { name: 'My_Str2',            type: sql.VarChar, value: My_Str2 ?? null },
      { name: 'My_Str3',            type: sql.VarChar, value: My_Str3 ?? null },
      { name: 'My_Str4',            type: sql.VarChar, value: My_Str4 ?? null },
      { name: 'My_Str5',            type: sql.VarChar, value: My_Str5 ?? null },
      { name: 'My_Interest1',       type: sql.Int, value: My_Interest1 ?? null },
      { name: 'My_Interest2',       type: sql.Int, value: My_Interest2 ?? null },
      { name: 'My_Interest4',       type: sql.Int, value: My_Interest4 ?? null },
      { name: 'My_Interest5',       type: sql.VarChar, value: toCsv(My_Interest5) ?? null },
      { name: 'My_Interest5_Etc',   type: sql.VarChar, value: My_Interest5_Etc ?? null },
      { name: 'My_Interest7_Etc',   type: sql.VarChar, value: My_Interest7_Etc ?? null },
      { name: 'My_Interest8_Etc',   type: sql.VarChar, value: My_Interest8_Etc ?? null },
      { name: 'My_Interest9_Etc',   type: sql.VarChar, value: My_Interest9_Etc ?? null },
    ];

    try {
      await executeQuery(QueryApp, params);
    } catch (e) {
      // 동시요청 등으로 INSERT 중 PK 충돌(2627) 시 UPDATE로 폴백
      if (e?.number === 2627) {
        await executeQuery(UpdateSql, params);
      } else {
        throw e;
      }
    }

    const MemUpdateChk = ` UPDATE [baroyeon_crm].[dbo].[APPMEMBER] SET TAPMENU6 = '1' WHERE appID = @EMFS_APPID; `;
    await executeQuery(MemUpdateChk, [{ name: 'EMFS_APPID', type: sql.VarChar, value: EMFS_APPID }]);
    
    // 모든 삭제 완료 후 응답
    res.status(200).json({
      RET_STAT: "success",
      RET_DESC: "✅ 등록 성공",
      RET_CODE: "0000",
      RET_DATA: ""
    });

  } catch (err) {
    console.error(`추가정보 등록 오류 [EMFS_APP6] Error:`, err);
    res.status(500).json({
      RET_STAT: "error",
      RET_DESC: "❌ 서버 오류 발생",
      RET_CODE: "1000",
    });
  }
};
//#############################################################
//####                    추가정보 등록 End                 ####
//#############################################################
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓

//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
//#############################################################
//####                  추가정보 조회 Start                 ####
//#############################################################
const EMFS_APP6_SEL = async (req, res) => {
  try {
    const { EMFS_APPID } = req.body;
    if (!EMFS_APPID) {
      return res.status(400).json({
        RET_DESC: '❌ 잘못된 요청입니다. (EMFS_APPID 누락)',
        RET_CODE: '1001',
      });
    }

    const sqlProfile = `
      SELECT 
        My_Str1, My_Str2, My_Str3, My_Str4, My_Str5,
        My_Interest1, My_Interest2, My_Interest3, My_Interest4, My_Interest5,
        My_Interest5_Etc, My_Interest6, My_Interest6_Etc, My_Interest7_Etc, My_Interest8_Etc, My_Interest9_Etc
      FROM [baroyeon_crm].[dbo].[APPMEMBERPROFILE3]
      WHERE appID = @EMFS_APPID
    `;
    const rows = await executeQuery(sqlProfile, [
      { name: 'EMFS_APPID', type: sql.VarChar, value: EMFS_APPID },
    ]);

    return res.status(200).json({
      RET_STAT: 'success',
      RET_DESC: '✅ 조회 성공',
      RET_CODE: '0000',
      RET_DATA: rows
    });

  } catch (err) {
    console.error('[EMFS_APP5_SE] Error:', err);
    return res.status(500).json({
      RET_STAT: 'error',
      RET_DESC: '❌ 서버 오류 발생',
      RET_CODE: '1000',
    });
  }
};
//#############################################################
//####                  추가정보 조회 End                   ####
//#############################################################
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓

//#############################################################
//####                  사진등록 등록 Start                 ####
//#############################################################
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓

// 사진 공개 동의("더 나은 매칭을 위해 매칭 대상자에게 사진 공개를 동의한다 / 동의하지 않는다").
// 레거시(appForm06.asp)가 쓰던 APPMEMBERPROFILE3.my_interest4 (1 = 동의한다 / 2 = 동의하지 않는다)를 그대로 쓴다.
// 정회원은 cust_mem_profile3.my_interest4 에도 같이 저장한다. (화면 값: 'Y' = 1, 'N' = 2)
const normPhotoAgree = (v) => { const s = String(v ?? '').trim().toUpperCase(); return s === 'Y' || s === '1' ? 'Y' : (s === 'N' || s === '2' ? 'N' : null); };
const savePhotoAgree = async (appId, v, custUId) => {
  const val = normPhotoAgree(v);
  if (!val) return;
  const code = val === 'Y' ? 1 : 2;
  if (appId && String(appId) !== '0') {
    try {
      await executeQuery(
        `UPDATE [baroyeon_crm].[dbo].[APPMEMBERPROFILE3] SET my_interest4 = @V WHERE appID = @EMFS_APPID;`,
        [{ name: 'V', type: sql.Int, value: code }, { name: 'EMFS_APPID', type: sql.VarChar, value: String(appId) }]
      );
    } catch (e) { console.warn('[PHOTO_AGREE] 준회원 저장 실패:', e?.message); }
  }
  const cu = parseInt(custUId, 10);
  if (cu) {
    try {
      await executeQuery(
        `UPDATE [baroyeon_crm].[dbo].[cust_mem_profile3] SET my_interest4 = @V WHERE uid = @Cust_UId;`,
        [{ name: 'V', type: sql.Int, value: code }, { name: 'Cust_UId', type: sql.Int, value: cu }]
      );
    } catch (e) { console.warn('[PHOTO_AGREE] 정회원 저장 실패:', e?.message); }
  }
};
const readPhotoAgree = async (appId, custUId) => {
  const pick = (r) => { const rows = Array.isArray(r?.recordset) ? r.recordset : (Array.isArray(r) ? r : []); return normPhotoAgree(rows[0]?.my_interest4) || ''; };
  const cu = parseInt(custUId, 10);
  if (cu) {
    try {
      const v = pick(await executeQuery(`SELECT my_interest4 FROM [baroyeon_crm].[dbo].[cust_mem_profile3] WHERE uid = @Cust_UId;`, [{ name: 'Cust_UId', type: sql.Int, value: cu }]));
      if (v) return v;
    } catch (e) { console.warn('[PHOTO_AGREE] 정회원 조회 실패:', e?.message); }
  }
  try {
    return pick(await executeQuery(`SELECT my_interest4 FROM [baroyeon_crm].[dbo].[APPMEMBERPROFILE3] WHERE appID = @EMFS_APPID;`, [{ name: 'EMFS_APPID', type: sql.VarChar, value: String(appId) }]));
  } catch (e) { console.warn('[PHOTO_AGREE] 준회원 조회 실패:', e?.message); return ''; }
};

const EMFS_APP7 = async (req, res) => {
  try {
    let { EMFS_APPID, EMFS_FILE, EMFS_ITEMSCONTAINER } = req.body;

    if (!EMFS_APPID) {
      return res.status(400).json({ 
        RET_DESC: '❌ EMFS_APPID 누락', 
        RET_CODE: '1001' 
      });
    }

    const filesArr  = Array.isArray(EMFS_FILE) ? EMFS_FILE : (EMFS_FILE ? [EMFS_FILE] : []);
    const photosArr = Array.isArray(EMFS_ITEMSCONTAINER?.photos) ? EMFS_ITEMSCONTAINER.photos : (EMFS_ITEMSCONTAINER?.photos ? [EMFS_ITEMSCONTAINER.photos] : []);

    if (!filesArr.length || !photosArr.length) {
      return res.status(400).json({ 
        RET_DESC: '❌ 파일/사진 정보가 없습니다.', 
        RET_CODE: '1001' 
      });
    }

    // 삭제 쿼리
    const DeleteSql = ` DELETE FROM [baroyeon_crm].[dbo].[APPMEMBERPROFILE5_PHOTO] WHERE appID = @EMFS_APPID; `;

    // 등록 쿼리
    const InsertSql = `
      INSERT INTO [baroyeon_crm].[dbo].[APPMEMBERPROFILE5_PHOTO] (
        appID, no, p_type, p_main, p_file, fileDir, p_width, p_height, p_desc1, p_desc2, wDate, del_yn, cust_chk
      ) VALUES (
        @EMFS_APPID, @No, @P_Type, @P_Main, @P_File, @FileDir, @P_Width, @P_Height, @P_Desc1, @P_Desc2, @WDate, @Del_Yn, @Cust_Chk
      );
    `;

    try {
      await executeQuery(DeleteSql, [ 
        { name: 'EMFS_APPID', type: sql.VarChar, value: EMFS_APPID },
      ]);

      const n = Math.min(filesArr.length, photosArr.length);
      for (let i = 0; i < n; i++) {
        const f = filesArr[i] || {};
        const p = photosArr[i] || {};

        const saveFile = (f?.SAVE_FILE_NAME ?? '').trim();
        const yyyymm   = (f?.YYYYMM ?? '').trim();
        if (!saveFile || !yyyymm || !isValidPhotoRef(normalizeAppId(EMFS_APPID), saveFile, yyyymm)) {
          console.warn('[EMFS_APP7] skip: fileinfo missing', { idx: i, saveFile, yyyymm });
          continue;
        }

        // Typeidx(1-base 없으면 i+1로)
        const typeIdx  = Number.isFinite(+p?.Typeidx) ? parseInt(p.Typeidx, 10) : (i + 1);
        const isMain   = typeIdx === 1; // 필요 시 규칙 변경
        // width/height는 varchar(4)로 저장
        const widthStr  = (p?.width  ?? '').toString().slice(0, 4) || null;
        const heightStr = (p?.height ?? '').toString().slice(0, 4) || null;

        // fileDir은 현재 yyyymm만 저장(원하시면 `/xApp/photo/${yyyymm}`로 변경)
        const fileDir = `${yyyymm}`;

        const params = [
          { name: 'EMFS_APPID', type: sql.VarChar,     value: EMFS_APPID },
          { name: 'No',         type: sql.SmallInt,    value: typeIdx },
          { name: 'P_Type',     type: sql.TinyInt,     value: typeIdx },
          { name: 'P_Main',     type: sql.Char(1),     value: isMain ? 'Y' : 'N' },
          { name: 'P_File',     type: sql.VarChar(50), value: saveFile || null },
          { name: 'FileDir',    type: sql.VarChar(100),value: fileDir || null },
          { name: 'P_Width',    type: sql.VarChar(4),  value: widthStr },
          { name: 'P_Height',   type: sql.VarChar(4),  value: heightStr },
          { name: 'P_Desc1',    type: sql.VarChar(50), value: p?.year ?? null },
          { name: 'P_Desc2',    type: sql.VarChar(100),value: p?.desc ?? null },
          { name: 'WDate',      type: sql.SmallDateTime, value: new Date() },
          { name: 'Del_Yn',     type: sql.Char(1),     value: 'N' },
          { name: 'Cust_Chk',   type: sql.TinyInt,     value: 0 },
        ];

        const r = await executeQuery(InsertSql, params);
      }

    } catch (inner) {
      throw inner;
    }

    // 사진 공개 동의
    await savePhotoAgree(EMFS_APPID, EMFS_ITEMSCONTAINER?.Photo_Agree);

    // 완료 플래그
    await executeQuery(
      `UPDATE [baroyeon_crm].[dbo].[APPMEMBER] SET TAPMENU7 = '1' WHERE appID = @EMFS_APPID;`,
      [{ name: 'EMFS_APPID', type: sql.VarChar, value: EMFS_APPID }]
    );

    return res.status(200).json({
      RET_STAT: 'success',
      RET_DESC: '✅ 등록 성공',
      RET_CODE: '0000',
      RET_DATA: ''
    });

  } catch (err) {
    console.error('사진등록 등록 오류 [EMFS_APP7] Error:', err);
    return res.status(500).json({
      RET_STAT: 'error',
      RET_DESC: '❌ 서버 오류 발생',
      RET_CODE: '1000'
    });
  }
};
//#############################################################
//####                  사진등록 등록 End                   ####
//#############################################################
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓

//#############################################################
//####                  사진등록 조회 Start                 ####
//#############################################################
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
const EMFS_APP7_SEL = async (req, res) => {
  try {
    let { EMFS_APPID } = req.body;
    if (!EMFS_APPID) {
      return res.status(400).json({ RET_DESC: '❌ EMFS_APPID 누락', RET_CODE: '1001' });
    }

    const Query = `SELECT P_Type, P_File, P_Main, P_Width, P_Height, P_Desc1, P_Desc2, WDate, Del_Yn, FileDir, Cust_chk FROM [baroyeon_crm].[dbo].[APPMEMBERPROFILE5_PHOTO]
                  WHERE appID = @EMFS_APPID ORDER BY P_Type; `;
    const Params = [{ name: 'EMFS_APPID', type: sql.VarChar, value: EMFS_APPID }];
    const Result = await executeQuery(Query, Params);
    const PHOTO_AGREE = await readPhotoAgree(EMFS_APPID);
    return res.status(200).json({
      RET_STAT: 'success', 
      RET_DESC: '✅ 등록 성공', 
      RET_CODE: '0000', 
      RET_DATA: Result,
      PHOTO_AGREE
    });
  } catch (err) {
      console.error(err);
      res.status(500).json({
      RET_STAT: "error",
      RET_DESC: "❌ 서버 오류 발생",
      RET_CODE: "1000",
      });
  }
};
//#############################################################
//####                  사진등록 조회 End                   ####
//#############################################################
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓


//#############################################################
//####                  작성완료 조회 Start                 ####
//#############################################################
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
const EMFS_APP8 = async (req, res) => {
  try {
    let { EMFS_APPID } = req.body;
    if (!EMFS_APPID) {
      return res.status(400).json({ RET_DESC: '❌ EMFS_APPID 누락', RET_CODE: '1001' });
    }

    const Query = `UPDATE [baroyeon_crm].[dbo].[APPMEMBER] SET STEP = @STEP, STEP1DATE = @STEP1DATE WHERE APPID = @EMFS_APPID; `;
    const Params = [
      { name: 'EMFS_APPID', type: sql.VarChar, value: EMFS_APPID },
      { name: 'STEP', type: sql.VarChar, value: '1' },
      { name: 'STEP1DATE', type: sql.SmallDateTime, value: new Date() }
    ];

    await executeQuery(Query, Params);
    return res.status(200).json({
      RET_STAT: 'success', 
      RET_DESC: '✅ 등록 성공', 
      RET_CODE: '0000', 
    });
  } catch (err) {
      console.error(err);
      res.status(500).json({
      RET_STAT: "error",
      RET_DESC: "❌ 서버 오류 발생",
      RET_CODE: "1000",
      });
  }
};
//#############################################################
//####                  작성완료 조회 End                   ####
//#############################################################
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓

//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
// 회원 기본정보 조회 (본인)
//  - 토큰의 APPID 로만 조회. 주민번호 뒷자리(JUMIN2)는 반환하지 않는다.
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
const EMFS_APPMEM = async (req, res) => {
  try {
    const appId = req.user.APPID;
    const Query = `
      SELECT TOP 1 APPID, ASSO_IDX, FORMTYPE, UNAME, JUMIN1, SEX, FOREIGN_TYPE, FOREIGN_COUNTRY,
             STEP, REGDATE, REGTIME,
             TAPMENU1, TAPMENU2, TAPMENU3, TAPMENU4, TAPMENU5, TAPMENU6, TAPMENU7
      FROM [baroyeon_crm].[dbo].APPMEMBER WHERE APPID = @APPID`;
    const [info] = await executeQuery(Query, [{ name: 'APPID', type: sql.VarChar, value: appId }]);

    if (!info) {
      return res.status(404).json({ RET_DESC: "❌ 사용자 정보를 찾을 수 없습니다.", RET_CODE: "4003", RET_DATA: null });
    }
    return res.status(200).json({ RET_DESC: "✅ 정보 조회 성공", RET_CODE: "0000", RET_DATA: info });
  } catch (err) {
    console.error("❌ EMFS_APPMEM 오류:", err);
    return res.status(500).json({ RET_DESC: "❌ 서버 오류 발생", RET_CODE: "1000", RET_DATA: null });
  }
};

//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
// 회원정보 + 작성 진행상태 조회 (본인)
//  - STEPS 는 로그인 응답과 같은 값 ('0' | 'a2' | 'a3' | 't1'~'t8')
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
const EMFS_CHK_SEL = async (req, res) => {
  try {
    const appId = req.user.APPID;
    const Query = `
      SELECT TOP 1 APPID, UNAME, STEP,
             TAPMENU1, TAPMENU2, TAPMENU3, TAPMENU4, TAPMENU5, TAPMENU6, TAPMENU7,
             U_AGREE1, U_AGREE2, U_AGREE3, U_AGREE4, U_AGREE6, U_AGREE7, M_DATE_ADD, UNAMESIGN_ADD,
             U_AGREE5, U_AGREE5_DT, INSERT_IP, M_DATE, UNAMESIGN
      FROM [baroyeon_crm].[dbo].APPMEMBER WHERE APPID = @APPID`;
    const [u] = await executeQuery(Query, [{ name: 'APPID', type: sql.VarChar, value: appId }]);

    if (!u) {
      return res.status(404).json({ RET_DESC: "❌ 사용자 정보를 찾을 수 없습니다.", RET_CODE: "4003", RET_DATA: null });
    }

    const taps = {};
    for (let i = 1; i <= 7; i++) taps[`TAPMENU${i}`] = Number(u[`TAPMENU${i}`] ?? 0);

    return res.status(200).json({
      RET_DESC: "✅ 정보 조회 성공",
      RET_CODE: "0000",
      RET_DATA: {
        APPID: u.APPID,
        UNAME: u.UNAME,
        STEP: u.STEP,
        STEPS: computeSteps(u),
        ...taps,
      },
    });
  } catch (err) {
    console.error("❌ EMFS_CHK_SEL 오류:", err);
    return res.status(500).json({ RET_DESC: "❌ 서버 오류 발생", RET_CODE: "1000", RET_DATA: null });
  }
};

//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
// 상담원 재오픈 : 작성 완료된 매칭폼을 "수정 가능한 상태"로 되돌린다.
//  - APPMEMBER.STEP 을 0 으로 되돌리면, 회원이 다시 로그인할 때 "완료된 폼"으로 보지 않고
//    기존 APPID(기존 입력 내용)를 이어서 수정하게 된다. (완료 후 새로 작성하는 것이 아니라 수정)
//  - 상담원 전용: INTRA_SHARED_SECRET 서명이 필수다. (미설정이면 기능을 막는다)
//    INTRA_SIG = HMAC-SHA256(secret, `REOPEN|${APPID}|${MUID}|${INTRA_TS}`) (hex)
//    로그인 링크 서명(INTRA_LOGIN)과 접두어(REOPEN|)가 달라, 로그인 링크로는 재오픈할 수 없다.
//〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓〓
const EMFS_REOPEN = async (req, res) => {
  try {
    const intraSecret = process.env.INTRA_SHARED_SECRET;
    if (!intraSecret) {
      return res.status(503).json({ RET_DATA: null, RET_DESC: "❌ 재오픈 기능이 설정되지 않았습니다. (INTRA_SHARED_SECRET)", RET_CODE: "5030" });
    }
    const { EMFS_APPID, INTRA_MUID, INTRA_TS, INTRA_SIG } = req.body || {};
    const rawAppId = String(EMFS_APPID ?? '').trim();
    const rawMuid = String(INTRA_MUID ?? '').trim();
    if (!/^\d{1,10}$/.test(rawAppId) || !rawMuid || rawMuid.length > 50) {
      return res.status(400).json({ RET_DATA: null, RET_DESC: "❌ 잘못된 요청입니다.", RET_CODE: "1001" });
    }

    let ts = Number(INTRA_TS);
    if (!Number.isFinite(ts)) return res.status(403).json({ RET_DATA: null, RET_DESC: "❌ 잘못된 접근입니다.", RET_CODE: "4010" });
    if (ts < 1e12) ts *= 1000;
    if (Math.abs(Date.now() - ts) > Number(process.env.INTRA_LINK_TTL_SEC || 600) * 1000) {
      return res.status(403).json({ RET_DATA: null, RET_DESC: "❌ 만료된 요청입니다.", RET_CODE: "4011" });
    }
    const expected = crypto.createHmac('sha256', intraSecret)
      .update(`REOPEN|${rawAppId}|${rawMuid}|${INTRA_TS}`).digest('hex');
    const given = Buffer.from(String(INTRA_SIG ?? ''), 'utf8');
    const exp = Buffer.from(expected, 'utf8');
    if (given.length !== exp.length || !crypto.timingSafeEqual(given, exp)) {
      console.warn(`⚠️ [EMFS_REOPEN] 서명 불일치 appid=${rawAppId} ip=${req.ip}`);
      return res.status(403).json({ RET_DATA: null, RET_DESC: "❌ 잘못된 접근입니다.", RET_CODE: "4012" });
    }

    const appId = normalizeAppId(rawAppId);
    const found = await executeQuery(
      `SELECT TOP 1 APPID, STEP FROM [baroyeon_crm].[dbo].APPMEMBER WHERE APPID = @APPID`,
      [{ name: 'APPID', type: sql.VarChar, value: appId }]
    );
    if (!found || found.length === 0) {
      return res.status(404).json({ RET_DATA: null, RET_DESC: "❌ 해당 매칭폼을 찾을 수 없습니다.", RET_CODE: "2000" });
    }

    await executeQuery(
      `UPDATE [baroyeon_crm].[dbo].APPMEMBER SET STEP = '0' WHERE APPID = @APPID`,
      [{ name: 'APPID', type: sql.VarChar, value: appId }]
    );
    console.warn(`ℹ️ [EMFS_REOPEN] appid=${appId} muid=${rawMuid} prevStep=${found[0].STEP} ip=${req.ip}`);

    return res.status(200).json({ RET_DATA: { APPID: appId }, RET_DESC: "✅ 수정 가능 상태로 변경되었습니다.", RET_CODE: "0000" });
  } catch (err) {
    console.error("❌ EMFS_REOPEN 오류:", err);
    return res.status(500).json({ RET_DATA: null, RET_DESC: "❌ 서버 오류 발생", RET_CODE: "1000" });
  }
};

module.exports = {
  EMFS_APPMEM, EMFS_CHK_SEL, EMFS_REOPEN,
  EMFS_JOB, EMFS_JOBDETAIL, EMFS_SCHOOL, EMFS_CHK, EMFS_CODES, EMFS_IMPORTANT, EMFS_FILEUPLOAD, EMFS_FILEDELETE,
  EMFS_LOGIN, INTRA_LOGIN,
  EMFS_AGREE, EMFS_AGREE_SEL,
  EMFS_APP,
  EMFS_APP1, EMFS_APP1_SEL,
  EMFS_APP2, EMFS_APP2_SEL,
  EMFS_APP3, EMFS_APP3_SEL,
  EMFS_APP4, EMFS_APP4_SEL,
  EMFS_APP5, EMFS_APP5_SEL, 
  EMFS_APP6, EMFS_APP6_SEL,
  EMFS_APP7, EMFS_APP7_SEL, 
  EMFS_APP8
};

