// 모션 인식 파이프라인: MediaPipe(포즈+손+표정) → VRM 본 매핑 (거울 모드)
//
// 처리 순서 (매 프레임):
//  1. MediaPipe 결과 수신 (detect)
//  2. visibility 신뢰도 게이팅
//  3. One Euro Filter 랜드마크 스무딩
//  4. 캘리브레이션 / 체형 스케일 변환
//  5. 목표 Quaternion 계산 (setFromUnitVectors, 부모-자식 체인)
//  6. 관절 제한 (무릎 역접힘 방지, 회전 한계, hemisphere flip 방지)
//  7. 발 잠금(Foot Lock) + two-bone 다리 IK
//  8. normalized VRM bone 적용 (dt 기반 slerp 감쇠)
//  9. vrm.update(dt)  ← main.js에서 호출
// 10. render          ← main.js에서 호출
import * as THREE from 'three';
import { FilesetResolver, PoseLandmarker, FaceLandmarker, HandLandmarker } from '../lib/mediapipe/vision_bundle.mjs';
import { OneEuroVec3, safeNormalize, isFiniteVec } from './filters.js';
import { HAND_PRESETS, blendHandPose, GestureDetector, HAND_GESTURE_DEFS, HeartDetector, HEART_ARM_PRESET, HEART_ARM_MIX } from './gestures.js';
import { applyTrackZoom, canRequestTrackZoom, getTrackZoom, requestTrackZoomStream } from './pe-relay-camera.js';
import { bodyOrientation, groundedHipDrop, JumpHeightTracker, projectJumpFrame } from './spatial-pose.js?v=sports1';

export function createMotionSession({ closeUp = false } = {}) {
// ── 필터 파라미터 (부위별 One Euro) ──
const FILTER_PARAMS = {
  torso:     { minCutoff: 1.0, beta: 0.5 },   // 어깨·골반·머리: 안정 우선
  limb:      { minCutoff: 1.6, beta: 0.9 },   // 팔꿈치·무릎
  extremity: { minCutoff: 2.2, beta: 1.4 },   // 손목·발목: 반응 우선
};

// ── 조정 가능한 상수 ──
const SMOOTH_BONE = 14;        // 본 회전 감쇠 속도 (dt 기반)
const SMOOTH_LEG = 9;
const SMOOTH_FAST_LEG = 34;
const SMOOTH_JUMP = 32;
const HOLD_ANKLE_MS = 140;
const SMOOTH_FACE = 0.5;
const HEAD_PITCH_GAIN = 1.1;
const HEAD_LIMIT = 0.55;
const TORSO_AMOUNT = 0.7;
const HIPS_AMOUNT = 0.5;
const HAND_ORIENT = 0.85;
const CROUCH_DEPTH = 0.42;
const SIDE_STEP_RANGE = 1.0;

// 신뢰도 게이팅 (E)
const VIS_FULL = 0.75;         // 이상: 정상 적용
const VIS_SOFT = 0.5;          // 0.5~0.75: 강한 스무딩 / 미만: 마지막 값 유지
const CLOSE_ARM_HOLD_MS = 220; // 근접 촬영 중 화면 아래로 내린 팔은 빠르게 놓는다
const LEG_CONFIRM_FRAMES = 4; // 03에서 책상 아래 다리를 잠깐 잘못 인식해도 서 있는 자세 유지
const HOLD_TIMEOUT_MS = 1500;  // 이 시간 이상 미검출 → 기본 자세로 서서히 복귀
const SOFT_BLEND = 0.45;

// 캘리브레이션 (B): 시간과 표본 수 둘 다 충족해야 완료
const CALIB_DURATION_MS = 1500;
const CALIB_MIN_SAMPLES = 6;

// Foot Lock (G)
const FOOT_CONTACT_H = 0.075;  // 바닥에서 이 높이 이내면 접촉 후보 (m)
const FOOT_CONTACT_VY = 0.55;  // 수직 속도가 이보다 느려야 접촉 (m/s)
const FOOT_RELEASE_H = 0.13;   // 이 높이 이상 올라가면 잠금 해제
const FOOT_RELEASE_DIST = 0.26;// 잠금 위치에서 이만큼 벗어나면 해제

const LM = {
  NOSE: 0, L_EYE: 2, R_EYE: 5, L_EAR: 7, R_EAR: 8,
  L_SH: 11, R_SH: 12, L_EL: 13, R_EL: 14, L_WR: 15, R_WR: 16,
  L_HIP: 23, R_HIP: 24, L_KNEE: 25, R_KNEE: 26, L_ANK: 27, R_ANK: 28,
};
const LM_GROUP = {};
for (const i of [LM.NOSE, LM.L_EYE, LM.R_EYE, LM.L_EAR, LM.R_EAR, LM.L_SH, LM.R_SH, LM.L_HIP, LM.R_HIP]) LM_GROUP[i] = 'torso';
for (const i of [LM.L_EL, LM.R_EL, LM.L_KNEE, LM.R_KNEE]) LM_GROUP[i] = 'limb';
for (const i of [LM.L_WR, LM.R_WR, LM.L_ANK, LM.R_ANK]) LM_GROUP[i] = 'extremity';

const LEG_LANDMARKS = {
  right: { hip: LM.L_HIP, knee: LM.L_KNEE, ankle: LM.L_ANK, heel: 29, toe: 31 },
  left: { hip: LM.R_HIP, knee: LM.R_KNEE, ankle: LM.R_ANK, heel: 30, toe: 32 },
};
const SPATIAL_LEG_FILTERS = {};
const SHOULDERS = [LM.L_SH, LM.R_SH];
const LOWER_JOINTS = [LM.L_KNEE, LM.R_KNEE, LM.L_ANK, LM.R_ANK];
const POSE_INDICES = Object.values(LM);
const SPATIAL_INDICES = [...POSE_INDICES];
for (const { knee, ankle, heel, toe } of Object.values(LEG_LANDMARKS)) {
  SPATIAL_LEG_FILTERS[knee] = { minCutoff: 1.6, beta: 2.8 };
  for (const idx of [ankle, heel, toe]) SPATIAL_LEG_FILTERS[idx] = { minCutoff: 2.2, beta: 3.3 };
  SPATIAL_INDICES.push(heel, toe);
}

let poseLandmarker = null, faceLandmarker = null, handLandmarker = null;
let video = null, stream = null, externalActive=false;
let lastVideoTime = -1, lastTs = 0, frameCount = 0;

let rawPose = null;      // 필터 전 좌표 (디버그용)
let latestPose = null;   // 필터 후 좌표 (아바타 좌표계, 사람 체형 스케일)
let latestVis = null;
let poseImg = null;
let latestHands = { left: null, right: null };
let faceValues = { aa: 0, blinkL: 0, blinkR: 0, smile: 0 };
let tracked = false;
let inferMs = 0;
let detectFps = 0, fpsAccum = 0, fpsCount = 0, fpsLast = 0;

const lmFilters = new Map();   // idx → OneEuroVec3
const smoothedCurls = { left: {}, right: {} };

// ── 손 전용 추적 상태 (TRACKED / LOW_CONFIDENCE / RECOVERING / LOST) ──
const HAND_HOLD_MS = 450;      // 놓쳐도 이 시간 동안 마지막 자세 유지
const HAND_RECOVER_MS = 250;   // 다시 잡히면 이 시간 동안 부드럽게 복귀
function newHandTrack() {
  return {
    state: 'LOST', lastSeenMs: 0, recoverStartMs: 0, conf: 0, has: false,
    filters: null, filtered: [], lastWrist: null, outlierCount: 0,
    // 손별 제스처 감지기 (주먹/엄지척/브이/손가락하트) + 현재 활성 제스처명
    gestures: HAND_GESTURE_DEFS.map((d) => ({ def: d, det: new GestureDetector(d.condition) })),
    activeGesture: null, activeBlend: 0,
  };
}
const handTrack = { left: newHandTrack(), right: newHandTrack() };
const latestHandsImg = { left: null, right: null }; // 디버그 표시용 (화면 좌표)
let lastHandOrderSwapped = false;
const heart = new HeartDetector();
let heartBlendCur = 0;
let dtCur = 1 / 60;

// 손 부위별 One Euro 파라미터: 손목·손바닥은 안정, 손끝은 반응 우선
function makeHandFilters() {
  const arr = [];
  for (let i = 0; i < 21; i++) {
    const isPalm = i === 0 || i === 1 || i === 5 || i === 9 || i === 13 || i === 17;
    const isTip = i === 4 || i === 8 || i === 12 || i === 16 || i === 20;
    const p = isPalm ? { c: 1.1, b: 0.5 } : isTip ? { c: 2.6, b: 1.6 } : { c: 1.8, b: 1.0 };
    arr.push(new OneEuroVec3(p.c, p.b));
  }
  return arr;
}

// 캘리브레이션 상태
let calib = null;              // {scale, floorY, user:{...}, avatar:{...}}
let calibStartMs = 0;
let calibAccum = null;
let allowUpperBody = true;
let upperOnly = false; // 하체가 없거나, 상체로 시작한 뒤 전신 측정이 끝나기 전
let shoulderOrigin = false;
let legFrames = 0;
let skeleton = null;           // 아바타 골격 치수 (setAvatar에서 계산)
let vrmVersion = '?';
let spatialRig = false;
const jumpTracker = new JumpHeightTracker();
let jumpHeight = 0;
let jumpHeightTarget = 0;

// 발 잠금 상태
const feet = {
  left:  { locked: false, lockPos: new THREE.Vector3(), prevY: null, vy: 0, lastAnkleSeen: -Infinity },
  right: { locked: false, lockPos: new THREE.Vector3(), prevY: null, vy: 0, lastAnkleSeen: -Infinity },
};

function isTracking() { return tracked; }

// 미션 화면의 웹캠 HUD에서만 사용하는 2D 포즈 랜드마크.
// 판정·아바타 구동 좌표와 분리해 원본 인식 파이프라인에는 영향을 주지 않는다.
function getPoseOverlay() {
  if (!tracked || !poseImg) return null;
  return poseImg.map((p, idx) => p && ({
    x: p.x,
    y: p.y,
    visibility: upperOnly && !latestPose.has(idx) ? 0 : p.visibility ?? 1,
  }));
}

// ── 랜덤 포즈 미션용 스냅샷 ──
// 정규화된 관절 좌표(어깨너비 기준) + 신뢰도 + 손 제스처 상태를 한 번에 제공.
// 미션 모듈은 이 함수만 사용하고 내부 파이프라인은 건드리지 않는다.
function getPoseSnapshot() {
  if (!tracked || !latestPose || !latestVis) {
    return { present: false, calibrated: !!calib, frameId: frameCount };
  }
  const need = upperOnly ? SHOULDERS : [LM.L_SH, LM.R_SH, LM.L_HIP, LM.R_HIP];
  for (const i of need) if (!latestPose.get(i)) return { present: false, calibrated: !!calib, frameId: frameCount };

  const lsh = latestPose.get(LM.L_SH), rsh = latestPose.get(LM.R_SH);
  const shoulderW = lsh.distanceTo(rsh) || 0.3;
  const pts = {};
  const vis = {};
  for (const [k, idx] of Object.entries(LM)) {
    const p = latestPose.get(idx);
    if (p) { pts[k] = { x: p.x, y: p.y, z: p.z }; vis[k] = latestVis.get(idx) || 0; }
  }
  // 전신이 충분히 보이는지 (다리 판정용)
  const fullBody = (vis.L_ANK || 0) > 0.5 && (vis.R_ANK || 0) > 0.5;
  return {
    present: true,
    frameId: frameCount,
    calibrated: upperOnly || !!calib,
    shoulderW,
    pts, vis,
    fullBody,
    hands: {
      left: { state: handTrack.left.state, gesture: handTrack.left.activeGesture, gBlend: handTrack.left.activeBlend },
      right: { state: handTrack.right.state, gesture: handTrack.right.activeGesture, gBlend: handTrack.right.activeBlend },
    },
    heart: { state: heart.state, blend: heartBlendCur },
    LM_KEYS: Object.keys(LM),
  };
}

// 상태: 'idle' | 'noperson' | 'calibrating' | 'ok'
function getStatus() {
  if (!stream && !externalActive) return 'idle';
  if (!tracked) return 'noperson';
  if (!calib && !upperOnly) return 'calibrating';
  return 'ok';
}
function getCalibProgress() {
  if (calib || upperOnly) return 1;
  if (!calibStartMs) return 0;
  // 시간과 표본 수 중 덜 채워진 쪽 기준으로 표시 (100%인데 안 끝나는 현상 방지)
  const byTime = (performance.now() - calibStartMs) / CALIB_DURATION_MS;
  const byFrames = calibAccum ? calibAccum.n / CALIB_MIN_SAMPLES : 0;
  return Math.min(1, Math.min(byTime, byFrames));
}

function getHeadHint() {
  if (!tracked || !poseImg || !video) return null;
  if (!poseImg[LM.L_EYE] || !poseImg[LM.R_EYE]) return null;
  const aspect = (video.videoWidth || 640) / (video.videoHeight || 480);
  const dx = (poseImg[LM.L_EYE].x - poseImg[LM.R_EYE].x) * aspect;
  const dy = poseImg[LM.L_EYE].y - poseImg[LM.R_EYE].y;
  const eyeFrac = Math.hypot(dx, dy);
  if (eyeFrac < 0.008) return null;
  const eyeY = (poseImg[LM.L_EYE].y + poseImg[LM.R_EYE].y) / 2;
  return { eyeFrac, eyeY };
}

// 새 아바타 등록: 골격 치수 측정 + 상태 초기화
function setAvatar(vrm, measures) {
  skeleton = measures || null;
  spatialRig = vrm?.meta?.spatialRig === true;
  vrmVersion = (vrm && vrm.meta && (vrm.meta.metaVersion || vrm.meta.specVersion)) || '?';
  hipsRest = null;
  resetTracking();
}
function resetForNewAvatar() { // 하위 호환
  hipsRest = null;
  resetTracking();
}

// 학생이 교대할 때 카메라는 유지하고 새 체형으로 추적을 다시 시작한다.
function resetForNextStudent() {
  tracked = false;
  latestPose = null;
  latestVis = null;
  poseImg = null;
  resetTracking();
}

function resetTracking() {
  upperOnly = shoulderOrigin = false;
  legFrames = 0;
  calib = null;
  calibStartMs = 0;
  calibAccum = null;
  for (const f of lmFilters.values()) f.reset();
  hipsOffset.set(0, 0, 0);
  hipsOffsetTarget.set(0, 0, 0);
  jumpTracker.reset();
  jumpHeight = jumpHeightTarget = 0;
  feet.left.locked = feet.right.locked = false;
  feet.left.prevY = feet.right.prevY = null;
  feet.left.lastAnkleSeen = feet.right.lastAnkleSeen = -Infinity;
  for (const c of Object.values(chains)) c.lastFull = 0;
  chains.armLeft.lastWrist = chains.armRight.lastWrist = 0;
  Object.assign(handTrack.left, newHandTrack());
  Object.assign(handTrack.right, newHandTrack());
  heart.reset();
  heartBlendCur = 0;
}

async function initTrackers(onStatus, { face: enableFace = true, preferCPU = false } = {}) {
  onStatus && onStatus('모션 인식 준비 중…');
  const fileset = await FilesetResolver.forVisionTasks('./lib/mediapipe/wasm');

  // 기본은 가벼운 모델(부드러움 우선). 주소 뒤에 ?full=1 을 붙이면 정밀 모델 사용
  const useFull = new URLSearchParams(location.search).get('full') === '1';
  const poseModel = useFull ? './models/pose_landmarker_full.task' : './models/pose_landmarker_lite.task';

  async function make(delegate) {
    const pose = await PoseLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: poseModel, delegate },
      runningMode: 'VIDEO',
      numPoses: 1,
      minPoseDetectionConfidence: 0.5,
      minPosePresenceConfidence: 0.5,
      minTrackingConfidence: 0.6,
    });
    const face = enableFace ? await FaceLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: './models/face_landmarker.task', delegate },
      runningMode: 'VIDEO',
      outputFaceBlendshapes: true,
      numFaces: 1,
      minFaceDetectionConfidence: 0.5,
      minFacePresenceConfidence: 0.5,
      minTrackingConfidence: 0.5,
    }) : null;
    const hand = await HandLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: './models/hand_landmarker.task', delegate },
      runningMode: 'VIDEO',
      numHands: 2,
      minHandDetectionConfidence: 0.5,
      minHandPresenceConfidence: 0.5,
      minTrackingConfidence: 0.5,
    });
    return { pose, face, hand };
  }

  const first = preferCPU ? 'CPU' : 'GPU';
  const fallback = preferCPU ? 'GPU' : 'CPU';
  try {
    ({ pose: poseLandmarker, face: faceLandmarker, hand: handLandmarker } = await make(first));
    delegateMode = first;
  } catch (e) {
    console.warn(`${first} 모드 실패 → ${fallback} 모드로 전환`, e);
    ({ pose: poseLandmarker, face: faceLandmarker, hand: handLandmarker } = await make(fallback));
    delegateMode = fallback;
  }
}
let delegateMode = '-';

async function startCamera(videoEl, options = {}) {
  allowUpperBody = options.allowUpperBody ?? true;
  closeUp = options.closeUp === true;
  video = videoEl;
  // 세로 화각을 넓게(4:3) 요청 → 16:9보다 위·아래가 더 잡혀 전신이 잘 들어옴.
  // 4:3을 지원 안 하는 웹캠이면 기본값으로 폴백.
  const get = (constraints) => navigator.mediaDevices.getUserMedia({
    video: spatialRig ? { ...constraints, frameRate: { ideal: 30 } } : constraints,
    audio: false,
  });
  try {
    stream = await get({ width: { ideal: 1280 }, height: { ideal: 960 }, aspectRatio: { ideal: 4 / 3 }, facingMode: 'user' });
  } catch (e) {
    try { stream = await get({ width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' }); }
    catch (e2) { stream = await get({ facingMode: 'user' }); }
  }
  video.srcObject = stream;
  await video.play();
  resetTracking();
}

function getCameraZoom() {
  return getTrackZoom(stream?.getVideoTracks()[0]);
}

function canRequestCameraZoom() {
  return canRequestTrackZoom(stream?.getVideoTracks()[0]);
}

async function enableCameraZoom() {
  const previous = stream;
  const camera = video;
  const existingZoom = getCameraZoom();
  if (existingZoom) return existingZoom;

  const candidate = await requestTrackZoomStream(previous?.getVideoTracks()[0]);
  if (!candidate) return null;

  const isCurrent = () => stream === previous && video === camera;
  try {
    const zoom = getTrackZoom(candidate.getVideoTracks()[0]);
    if (!zoom || !isCurrent() || camera?.srcObject !== previous) return null;

    camera.srcObject = candidate;
    try {
      await camera.play();
    } catch (error) {
      if (isCurrent() && camera.srcObject === candidate) {
        camera.srcObject = previous;
        camera.play().catch(() => {});
      }
      throw error;
    }
    if (!isCurrent() || camera.srcObject !== candidate) return null;

    stream = candidate;
    for (const track of previous.getTracks()) track.stop();
    resetForNextStudent();
    return zoom;
  } finally {
    if (stream !== candidate) for (const track of candidate.getTracks()) track.stop();
  }
}

async function setCameraZoom(value) {
  const activeStream = stream;
  const track = activeStream?.getVideoTracks()[0];
  const before = getTrackZoom(track)?.value;
  const zoom = await applyTrackZoom(track, value);
  if (!zoom || stream !== activeStream || video?.srcObject !== activeStream) return null;
  if (zoom.value !== before) resetForNextStudent();
  return zoom;
}

function stopCamera() {
  externalActive=false;
  if (stream) {
    for (const t of stream.getTracks()) t.stop();
    stream = null;
  }
  if (video) video.srcObject = null;
  tracked = false;
  latestPose = null;
  latestHands.left = latestHands.right = null;
  resetTracking();
}

function conv(lm) { return new THREE.Vector3(-lm.x, -lm.y, -lm.z); } // 거울 반전

let lastDetectMs = 0;
let lastTrackedMs = 0;

// ── 1~4단계: 수신 → 게이팅 → 필터 → 스케일 ──
function detect(now) {
  if (!video || !poseLandmarker || video.readyState < 2) return;
  if (video.currentTime === lastVideoTime) return;
  lastVideoTime = video.currentTime;
  frameCount++;

  // timestamp는 항상 증가하도록 보장
  let ts = Math.round(now);
  if (ts <= lastTs) ts = lastTs + 1;
  lastTs = ts;

  const dtDetect = lastDetectMs ? Math.min((now - lastDetectMs) / 1000, 0.1) : 1 / 30;
  lastDetectMs = now;
  fpsAccum += dtDetect; fpsCount++;
  if (fpsAccum > 0.5) { detectFps = fpsCount / fpsAccum; fpsAccum = 0; fpsCount = 0; }

  const t0 = performance.now();
  const poseResult = poseLandmarker.detectForVideo(video, ts);
  const world = poseResult.worldLandmarks && poseResult.worldLandmarks[0];
  poseImg = (poseResult.landmarks && poseResult.landmarks[0]) || null;

  if (world && poseImg && shoulderVisible(world)) {
    tracked = true;
    lastTrackedMs = now;
    ingestPose(world, dtDetect, now);
  } else {
    tracked = false;
    legFrames = 0;
    // 잠깐(1초 미만) 놓친 것은 캘리브레이션을 처음부터 다시 하지 않음
    if (!calib && calibStartMs && now - lastTrackedMs > 3000) {
      calibStartMs = 0;
      calibAccum = null;
    }
  }
  updateJumpHeight(now);

  // 손: 매 프레임 (배정 → 상태머신 → 손 전용 필터)
  if (handLandmarker && tracked) {
    const handResult = handLandmarker.detectForVideo(video, ts);
    const confs = assignHands(handResult);
    processHand('left', latestHands.left, confs.left, now, dtDetect);
    processHand('right', latestHands.right, confs.right, now, dtDetect);
  } else {
    latestHands.left = latestHands.right = null;
    processHand('left', null, 0, now, dtDetect);
    processHand('right', null, 0, now, dtDetect);
  }

  // 표정: 3프레임에 1번
  if (faceLandmarker && frameCount % 3 === 0) {
    const faceResult = faceLandmarker.detectForVideo(video, ts + 1);
    ingestFace(faceResult);
  }
  inferMs = performance.now() - t0;
}

// 화면 밖에도 높은 신뢰도의 추정 좌표가 남을 수 있다.
function inFrame(world, idx, minVis = VIS_SOFT) {
  const point = world[idx], image = poseImg[idx];
  return point && image && isFiniteVec(point) &&
    image.x >= 0 && image.x <= 1 && image.y >= 0 && image.y <= 1 &&
    Math.min(point.visibility ?? 1, image.visibility ?? 1) >= minVis;
}

// 03 모션 인식에서만 사용. 책상에 가려진 다리는 화면 안에도 추정점이 찍힌다.
// 양쪽 관절이 보이고 적어도 한 발이 골반 아래에서 몸을 지탱해야 한다.
function legsReady(world) {
  const threshold = legFrames >= LEG_CONFIRM_FRAMES ? 0.65 : VIS_FULL;
  const legs = Object.values(LEG_LANDMARKS);
  const visible = legs.every(({hip, knee, ankle}) =>
    inFrame(world, hip, threshold) && inFrame(world, knee, threshold) && inFrame(world, ankle, threshold));
  const supported = visible && legs.some(({hip, knee, ankle}) => {
    const h = poseImg[hip], k = poseImg[knee], a = poseImg[ankle];
    const torso = h.y - poseImg[hip === LM.L_HIP ? LM.L_SH : LM.R_SH].y;
    return torso > 0 && k.y > h.y && a.y > k.y && a.y - h.y >= torso * 0.75;
  });
  legFrames = supported ? Math.min(LEG_CONFIRM_FRAMES, legFrames + 1) : 0;
  return legFrames >= LEG_CONFIRM_FRAMES;
}

function ingestPose(world, dt, now) {
  const partialAllowed = allowUpperBody && !spatialRig;
  const croppedHips = partialAllowed && (closeUp ? !legsReady(world)
    : !(inFrame(world, LM.L_HIP) && inFrame(world, LM.R_HIP)));
  const cropped = croppedHips || (partialAllowed && (
    LOWER_JOINTS.some(i => !world[i] || !poseImg[i]) ||
    (!(inFrame(world, LM.L_KNEE) && inFrame(world, LM.L_ANK)) &&
     !(inFrame(world, LM.R_KNEE) && inFrame(world, LM.R_ANK)))
  ));
  if (shoulderOrigin !== croppedHips) {
    // 원점이 바뀌는 순간 이전 기준의 관절 위치와 섞이지 않도록 한다.
    for (const filter of lmFilters.values()) filter.reset();
    shoulderOrigin = croppedHips;
  }
  // 좌표 혼합: x·y는 화면 좌표(정확), z는 3D 추정값
  const aspect = (video.videoWidth || 640) / (video.videoHeight || 480);
  const shDx = (poseImg[LM.L_SH].x - poseImg[LM.R_SH].x) * aspect;
  const shDy = poseImg[LM.L_SH].y - poseImg[LM.R_SH].y;
  const shImgDist = Math.hypot(shDx, shDy);
  const shWorldDist = Math.hypot(
    world[LM.L_SH].x - world[LM.R_SH].x,
    world[LM.L_SH].y - world[LM.R_SH].y,
    world[LM.L_SH].z - world[LM.R_SH].z
  );
  const scale = shImgDist > 0.01 ? shWorldDist / shImgDist : 1;
  const left = poseImg[shoulderOrigin ? LM.L_SH : LM.L_HIP];
  const right = poseImg[shoulderOrigin ? LM.R_SH : LM.R_HIP];
  const originX = ((left.x + right.x) / 2) * aspect;
  const originY = (left.y + right.y) / 2;

  const raw = new Map();
  const pts = new Map();
  const vis = new Map();
  for (const idx of spatialRig ? SPATIAL_INDICES : POSE_INDICES) {
    if (cropped && (idx >= (croppedHips ? LM.L_HIP : LM.L_KNEE) || !inFrame(world, idx))) continue;
    const point = world[idx], image = poseImg[idx];
    if (!point || (!spatialRig && !image)) continue;
    const p = conv(spatialRig ? point : {
      x: (image.x * aspect - originX) * scale,
      y: (image.y - originY) * scale,
      z: point.z,
    });
    if (!isFiniteVec(p)) continue;
    raw.set(idx, p.clone());

    const legFilter = spatialRig && SPATIAL_LEG_FILTERS[idx];
    const v = legFilter ? Math.min(point.visibility ?? 1, image?.visibility ?? 1) : point.visibility ?? 1;
    vis.set(idx, v);
    if (legFilter && v < VIS_SOFT) {
      // Do not feed an occluded joint's estimated position into the fast filter.
      pts.set(idx, latestPose?.get(idx) || p);
      continue;
    }
    let f = lmFilters.get(idx);
    if (!f) {
      const g = legFilter || FILTER_PARAMS[LM_GROUP[idx] || 'limb'];
      f = new OneEuroVec3(g.minCutoff, g.beta);
      lmFilters.set(idx, f);
    }
    // 신뢰도가 애매하면(0.5~0.75) 필터를 더 무겁게: dt를 줄여 컷오프 효과 강화
    const fdt = v >= VIS_FULL ? dt : dt * 0.45;
    const sp = f.filter(p, fdt);
    pts.set(idx, sp.clone());
  }
  rawPose = raw;
  latestPose = pts;
  latestVis = vis;

  if (cropped) {
    upperOnly = true;
    if (closeUp && !calib) {
      calibStartMs = 0;
      calibAccum = null;
    }
  } else {
    // 처음부터 상체만 보였다면 전신 측정 중에도 팔과 머리를 계속 움직인다.
    updateCalibration(now);
    if (calib) upperOnly = false;
  }
}

function updateJumpHeight(now) {
  if (!spatialRig) return;
  const visiblePoint = idx => {
    const point = poseImg[idx];
    if (!point || Math.min(latestVis.get(idx) ?? 0, point.visibility ?? 1) < 0.6) return null;
    return point.x >= 0 && point.x <= 1 && point.y >= 0 && point.y <= 1 ? point : null;
  };
  let pose = null;
  if (tracked && calib) {
    pose = projectJumpFrame(
      [visiblePoint(LM.L_HIP), visiblePoint(LM.R_HIP)],
      [visiblePoint(LM.L_SH), visiblePoint(LM.R_SH)],
      Object.values(LEG_LANDMARKS).map(({ ankle, heel, toe }) => ({
        ankle: visiblePoint(ankle), heel: visiblePoint(heel), toe: visiblePoint(toe),
      })),
      (video.videoWidth || 640) / (video.videoHeight || 480),
    );
  }
  const liftInTorsoLengths = jumpTracker.update(pose, now);
  jumpHeightTarget = calib ? liftInTorsoLengths * calib.user.torso * calib.scale : 0;
}

// ── B. 캘리브레이션: 1.5초간 편하게 선 자세 측정 ──
function updateCalibration(now) {
  if (calib || !latestPose) return;
  for (const idx of POSE_INDICES) {
    if (!latestPose.get(idx)) return; // 누락 프레임 건너뜀
  }
  if (!calibStartMs) {
    calibStartMs = now;
    calibAccum = { n: 0, shoulderW: 0, hipW: 0, torso: 0, arm: 0, leg: 0, legN: 0, ankleY: 0, ankleN: 0 };
  }
  const p = (i) => latestPose.get(i);
  const vis = (i) => latestVis.get(i) || 0;
  const a = calibAccum;
  a.n++;
  a.shoulderW += p(LM.L_SH).distanceTo(p(LM.R_SH));
  a.hipW += p(LM.L_HIP).distanceTo(p(LM.R_HIP));
  const shMid = p(LM.L_SH).clone().add(p(LM.R_SH)).multiplyScalar(0.5);
  const hipMid = p(LM.L_HIP).clone().add(p(LM.R_HIP)).multiplyScalar(0.5);
  a.torso += shMid.distanceTo(hipMid);
  a.arm += (p(LM.L_SH).distanceTo(p(LM.L_EL)) + p(LM.L_EL).distanceTo(p(LM.L_WR))
          + p(LM.R_SH).distanceTo(p(LM.R_EL)) + p(LM.R_EL).distanceTo(p(LM.R_WR))) / 2;
  if (Math.min(vis(LM.L_KNEE), vis(LM.L_ANK)) > 0.6) {
    a.leg += p(LM.L_HIP).distanceTo(p(LM.L_KNEE)) + p(LM.L_KNEE).distanceTo(p(LM.L_ANK));
    a.legN++;
    a.ankleY += p(LM.L_ANK).y; a.ankleN++;
  }
  if (Math.min(vis(LM.R_KNEE), vis(LM.R_ANK)) > 0.6) {
    a.ankleY += p(LM.R_ANK).y; a.ankleN++;
  }

  if (now - calibStartMs >= CALIB_DURATION_MS && a.n >= CALIB_MIN_SAMPLES) {
    const user = {
      shoulderW: a.shoulderW / a.n,
      hipW: a.hipW / a.n,
      torso: a.torso / a.n,
      arm: a.arm / a.n,
      leg: a.legN > 3 ? a.leg / a.legN : null,
    };
    // 아바타 골격과 비교해 체형 스케일 계산
    let scale = 1;
    if (skeleton) {
      scale = user.leg && skeleton.legLen > 0.1
        ? skeleton.legLen / user.leg
        : (skeleton.torsoLen > 0.1 && user.torso > 0.1 ? skeleton.torsoLen / user.torso : 1);
      scale = THREE.MathUtils.clamp(scale, 0.4, 3.0);
    }
    const hipsY = skeleton ? skeleton.hipsY : 0.8;
    // 바닥 높이: 서 있을 때 발목의 아바타 공간 y
    const floorY = a.ankleN > 3 ? hipsY + (a.ankleY / a.ankleN) * scale : 0.05;
    calib = { scale, floorY, user };
    console.log('캘리브레이션 완료', JSON.stringify({ scale: scale.toFixed(2), floorY: floorY.toFixed(2) }));
  }
}

function assignHands(handResult) {
  latestHands.left = latestHands.right = null;
  latestHandsImg.left = latestHandsImg.right = null;
  const hands = handResult.landmarks || [];
  const confs = (handResult.handedness || []).map(
    (h) => (h && h[0] && h[0].score != null ? h[0].score : 0.9)
  );
  if (!hands.length || !poseImg) return { left: 0, right: 0 };
  const out = { left: 0, right: 0 };
  const put = (side, i) => {
    latestHands[side] = handResult.worldLandmarks[i];
    latestHandsImg[side] = hands[i];
    out[side] = confs[i] != null ? confs[i] : 0.9;
  };
  // At laptop distance the pose model often loses the wrists before the
  // hand model does. Match to the visible shoulder instead of a stale wrist.
  const anchor = wr => closeUp && upperOnly && !latestPose?.has(wr)
    ? poseImg[wr === LM.L_WR ? LM.L_SH : LM.R_SH] : poseImg[wr];
  if (hands.length >= 2) {
    const d = (i, wr) => dist2(hands[i][0], anchor(wr));
    const costA = d(0, LM.L_WR) + d(1, LM.R_WR);
    const costB = d(0, LM.R_WR) + d(1, LM.L_WR);
    // 두 배정의 차이가 근소하면 직전 배정을 유지 (좌우 손 뒤바뀜 방지)
    let swapped;
    if (Math.abs(costA - costB) < 0.004) swapped = lastHandOrderSwapped;
    else swapped = costB < costA;
    lastHandOrderSwapped = swapped;
    if (!swapped) { put('right', 0); put('left', 1); }
    else { put('right', 1); put('left', 0); }
  } else {
    const wristImg = hands[0][0];
    const dL = dist2(wristImg, anchor(LM.L_WR));
    const dR = dist2(wristImg, anchor(LM.R_WR));
    put(dL < dR ? 'right' : 'left', 0);
  }
  return out;
}

// 손 상태머신 + 손 전용 필터 (아웃라이어 1~2프레임 무시 포함)
function processHand(side, rawWorld, conf, now, dt) {
  const t = handTrack[side];
  if (rawWorld) {
    const w = rawWorld[0];
    if (t.lastWrist) {
      const jump = Math.hypot(w.x - t.lastWrist.x, w.y - t.lastWrist.y, w.z - t.lastWrist.z);
      if (jump > 0.3 && t.outlierCount < 2) { t.outlierCount++; return; } // 순간 튄 값 무시
    }
    t.outlierCount = 0;
    t.lastWrist = { x: w.x, y: w.y, z: w.z };
    if (!t.filters) t.filters = makeHandFilters();
    // 신뢰도가 낮거나 복귀 중이면 더 강하게 스무딩
    const recovering = t.recoverStartMs && now - t.recoverStartMs < HAND_RECOVER_MS;
    const fdt = (conf < 0.8 || recovering) ? dt * 0.45 : dt;
    for (let i = 0; i < 21; i++) {
      t.filtered[i] = t.filters[i].filter(rawWorld[i], fdt, t.filtered[i] || new THREE.Vector3());
    }
    if (t.state === 'LOST') t.recoverStartMs = now;
    else if (t.recoverStartMs && now - t.recoverStartMs > HAND_RECOVER_MS) t.recoverStartMs = 0;
    t.state = t.recoverStartMs ? 'RECOVERING' : (conf >= 0.8 ? 'TRACKED' : 'LOW_CONFIDENCE');
    t.lastSeenMs = now;
    t.conf = conf;
    t.has = true;
  } else {
    t.has = false;
    t.lastWrist = null;
    if (now - t.lastSeenMs > HAND_HOLD_MS) {
      if (t.state !== 'LOST') {
        t.state = 'LOST';
        for (const g of t.gestures) g.det.reset();
        t.activeGesture = null; t.activeBlend = 0;
      }
    }
    // HOLD 시간 내에는 상태·목표값 유지 (손이 화면 밖으로 나가도 갑자기 안 풀림)
  }
}

function ingestFace(faceResult) {
  const shapes = faceResult.faceBlendshapes && faceResult.faceBlendshapes[0];
  if (!shapes) return;
  let jaw = 0, bl = 0, br = 0, smL = 0, smR = 0;
  for (const c of shapes.categories) {
    if (c.categoryName === 'jawOpen') jaw = c.score;
    else if (c.categoryName === 'eyeBlinkLeft') bl = c.score;
    else if (c.categoryName === 'eyeBlinkRight') br = c.score;
    else if (c.categoryName === 'mouthSmileLeft') smL = c.score;
    else if (c.categoryName === 'mouthSmileRight') smR = c.score;
  }
  faceValues.aa += (clamp01(jaw * 1.6) - faceValues.aa) * SMOOTH_FACE;
  faceValues.blinkR += (blinkCurve(bl) - faceValues.blinkR) * SMOOTH_FACE;
  faceValues.blinkL += (blinkCurve(br) - faceValues.blinkL) * SMOOTH_FACE;
  const smile = clamp01(((smL + smR) / 2 - 0.3) / 0.45) * 0.75;
  faceValues.smile += (smile - faceValues.smile) * SMOOTH_FACE * 0.7;
}

function dist2(a, b) {
  if (!a || !b) return Infinity;
  const dx = a.x - b.x, dy = a.y - b.y;
  return dx * dx + dy * dy;
}
function shoulderVisible(world) {
  const l = world[LM.L_SH], r = world[LM.R_SH];
  if (allowUpperBody && !spatialRig && !(inFrame(world, LM.L_SH) && inFrame(world, LM.R_SH))) return false;
  if (!l || !r) return false;
  return (l.visibility ?? 1) > 0.5 && (r.visibility ?? 1) > 0.5;
}
function clamp01(v) { return Math.min(1, Math.max(0, v)); }
function blinkCurve(v) { return clamp01((v - 0.3) / 0.35); }

// ── 본 목표값 ──
const X_AXIS = new THREE.Vector3(1, 0, 0);
const Y_DOWN = new THREE.Vector3(0, -1, 0);
const FORWARD = new THREE.Vector3(0, 0, 1);
const REST_L_ARM = new THREE.Vector3(1, 0, 0);
const REST_R_ARM = new THREE.Vector3(-1, 0, 0);
const IDENTITY = new THREE.Quaternion();

const NEUTRAL = {};
{
  const drop = THREE.MathUtils.degToRad(68);
  NEUTRAL.leftUpperArm = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), -drop);
  NEUTRAL.rightUpperArm = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), drop);
}

const FINGERS = ['Thumb', 'Index', 'Middle', 'Ring', 'Little'];
const FINGER_JOINTS = { Thumb: ['Metacarpal', 'Proximal', 'Distal'], other: ['Proximal', 'Intermediate', 'Distal'] };

const targets = {
  hips: new THREE.Quaternion(),
  spine: new THREE.Quaternion(),
  chest: new THREE.Quaternion(),
  neck: new THREE.Quaternion(),
  head: new THREE.Quaternion(),
  leftShoulder: new THREE.Quaternion(),
  rightShoulder: new THREE.Quaternion(),
  leftUpperArm: NEUTRAL.leftUpperArm.clone(),
  leftLowerArm: new THREE.Quaternion(),
  leftHand: new THREE.Quaternion(),
  rightUpperArm: NEUTRAL.rightUpperArm.clone(),
  rightLowerArm: new THREE.Quaternion(),
  rightHand: new THREE.Quaternion(),
  leftUpperLeg: new THREE.Quaternion(),
  leftLowerLeg: new THREE.Quaternion(),
  leftFoot: new THREE.Quaternion(),
  rightUpperLeg: new THREE.Quaternion(),
  rightLowerLeg: new THREE.Quaternion(),
  rightFoot: new THREE.Quaternion(),
};
for (const side of ['left', 'right']) {
  for (const f of FINGERS) {
    const joints = f === 'Thumb' ? FINGER_JOINTS.Thumb : FINGER_JOINTS.other;
    for (const j of joints) targets[side + f + j] = new THREE.Quaternion();
  }
}
// hemisphere flip 방지용 직전 프레임 값
const prevTargets = {};
for (const k of Object.keys(targets)) prevTargets[k] = targets[k].clone();

const LEG_BONE_SIDES = {
  leftUpperLeg: 'left', leftLowerLeg: 'left', leftFoot: 'left',
  rightUpperLeg: 'right', rightLowerLeg: 'right', rightFoot: 'right',
};

// 체인별 신뢰도 게이팅 상태
const chains = {
  armLeft: { lastFull: 0 }, armRight: { lastFull: 0 },
  legLeft: { lastFull: 0 }, legRight: { lastFull: 0 },
  head: { lastFull: 0 },
};

let hipsRest = null;
const hipsOffset = new THREE.Vector3();
const hipsOffsetTarget = new THREE.Vector3();

const _q1 = new THREE.Quaternion(), _q2 = new THREE.Quaternion(), _q3 = new THREE.Quaternion();
const _v1 = new THREE.Vector3(), _v2 = new THREE.Vector3(), _v3 = new THREE.Vector3();
const _m1 = new THREE.Matrix4();

// ── 5~8단계: 목표 계산 → 제한 → Foot IK → 본 적용 ──
function applyToVRM(vrm, dt) {
  if (!vrm) return;
  const now = performance.now();
  dtCur = dt;

  const ready = tracked && latestPose && (calib || upperOnly);
  if (ready) {
    computeTargets(now, dt);
  } else {
    // 미검출/캘리브레이션 중: 기본 자세로 서서히 복귀
    for (const name of Object.keys(targets)) setTargetSafe(name, IDENTITY);
    setTargetSafe('leftUpperArm', NEUTRAL.leftUpperArm);
    setTargetSafe('rightUpperArm', NEUTRAL.rightUpperArm);
    hipsOffsetTarget.set(0, 0, 0);
    feet.left.locked = feet.right.locked = false;
  }

  const k = 1 - Math.exp(-dt * SMOOTH_BONE);
  const kLeg = 1 - Math.exp(-dt * SMOOTH_LEG);
  const kFastLeg = 1 - Math.exp(-dt * SMOOTH_FAST_LEG);
  const responsiveLegs = spatialRig && tracked && calib && Object.fromEntries(
    Object.entries(LEG_LANDMARKS).map(([side, { hip, knee, ankle }]) => [
      side, Math.min(...[hip, knee, ankle].map(idx => latestVis.get(idx) ?? 0)) >= VIS_FULL,
    ]),
  );
  for (const name of Object.keys(targets)) {
    const bone = vrm.humanoid.getNormalizedBoneNode(name);
    if (!bone) continue;
    const side = LEG_BONE_SIDES[name];
    let blend = side ? kLeg : k;
    if (responsiveLegs?.[side]) {
      const angle = bone.quaternion.angleTo(targets[name]);
      blend = THREE.MathUtils.lerp(kLeg, kFastLeg, THREE.MathUtils.smoothstep(angle, 0.12, 0.65));
    }
    bone.quaternion.slerp(targets[name], blend);
  }

  const hipsNode = vrm.humanoid.getNormalizedBoneNode('hips');
  if (hipsNode) {
    if (!hipsRest) hipsRest = hipsNode.position.clone();
    hipsOffset.lerp(hipsOffsetTarget, kLeg);
    const lift = tracked && calib ? jumpHeightTarget : 0;
    jumpHeight = THREE.MathUtils.lerp(jumpHeight, lift, 1 - Math.exp(-dt * SMOOTH_JUMP));
    hipsNode.position.set(hipsRest.x + hipsOffset.x, hipsRest.y + hipsOffset.y + jumpHeight, hipsRest.z);
  }

  const em = vrm.expressionManager;
  if (em) {
    const value = ready ? faceValues : { aa: 0, blinkL: 0, blinkR: 0, smile: 0 };
    safeSet(em, 'aa', value.aa);
    safeSet(em, 'happy', value.smile);
    if (em.expressionMap && em.expressionMap['blinkLeft']) {
      safeSet(em, 'blinkLeft', value.blinkL);
      safeSet(em, 'blinkRight', value.blinkR);
    } else {
      safeSet(em, 'blink', Math.max(value.blinkL, value.blinkR));
    }
  }
}

function safeSet(em, name, v) { try { em.setValue(name, v); } catch (e) {} }

// 목표값 저장: NaN 방어 + hemisphere flip 방지
function setTargetSafe(name, q) {
  if (!Number.isFinite(q.x) || !Number.isFinite(q.y) || !Number.isFinite(q.z) || !Number.isFinite(q.w)) return;
  const t = targets[name];
  t.copy(q);
  if (t.dot(prevTargets[name]) < 0) t.set(-t.x, -t.y, -t.z, -t.w);
  prevTargets[name].copy(t);
}

// 회전 한계: 최대 각도를 넘으면 그만큼 깎기 (F)
function clampRotation(q, maxRad) {
  const angle = 2 * Math.acos(THREE.MathUtils.clamp(Math.abs(q.w), 0, 1));
  if (angle > maxRad && angle > 1e-4) q.slerp(IDENTITY, 1 - maxRad / angle);
  return q;
}

// 체인 게이팅: 'full' | 'soft' | 'hold' (E)
function chainGate(chain, minVis, now) {
  if (minVis >= VIS_FULL) { chain.lastFull = now; return 'full'; }
  if (minVis >= VIS_SOFT) { chain.lastFull = now; return 'soft'; }
  return now - chain.lastFull > HOLD_TIMEOUT_MS ? 'timeout' : 'hold';
}

// 게이트에 따라 목표값 반영
// 주의: computed가 _q1~_q3 임시 변수일 수 있으므로 전용 임시 변수만 사용
const _qGateA = new THREE.Quaternion();
const _qGateB = new THREE.Quaternion();
function applyGated(name, computed, gate) {
  if (gate === 'full') { setTargetSafe(name, computed); return; }
  if (gate === 'soft') {
    _qGateA.copy(computed);
    _qGateB.copy(targets[name]).slerp(_qGateA, SOFT_BLEND);
    setTargetSafe(name, _qGateB);
    return;
  }
  if (gate === 'timeout') {
    const neutral = NEUTRAL[name] || IDENTITY;
    _qGateB.copy(targets[name]).slerp(neutral, 0.03);
    setTargetSafe(name, _qGateB);
  }
  // 'hold': 마지막 정상값 유지 (아무것도 안 함)
}

function computeTargets(now, dt) {
  const p = (i) => latestPose.get(i);
  const vis = (i) => latestVis.get(i) || 0;

  // 상체만 보일 때 팔과 머리는 각 부위의 신뢰도에 따라 독립적으로 처리한다.
  for (const idx of upperOnly ? SHOULDERS : POSE_INDICES) {
    if (!latestPose.get(idx)) return;
  }

  // 머리 위 하트 감지 (디바운스+히스테리시스, blend 0~1)
  heartBlendCur = heart.update(p, LM, dt);

  // ── 골반 ──
  const hipAcross = upperOnly ? X_AXIS : safeNormalize(_v1.copy(p(LM.R_HIP)).sub(p(LM.L_HIP)), X_AXIS);
  _q1.setFromUnitVectors(X_AXIS, hipAcross);
  const torsoUp = spatialRig ? p(LM.L_SH).clone().add(p(LM.R_SH)).sub(p(LM.L_HIP)).sub(p(LM.R_HIP)).normalize() : null;
  const qHipsWorld = spatialRig ? (bodyOrientation(hipAcross, torsoUp) || _q1.clone()) : new THREE.Quaternion().copy(IDENTITY).slerp(_q1, HIPS_AMOUNT);
  if (!spatialRig) clampRotation(qHipsWorld, 0.6);
  setTargetSafe('hips', qHipsWorld);

  // ── 몸통 ──
  const across = safeNormalize(_v1.copy(p(LM.R_SH)).sub(p(LM.L_SH)), X_AXIS);
  _q1.setFromUnitVectors(X_AXIS, across);
  const qChestWorld = spatialRig ? (bodyOrientation(across, torsoUp) || _q1.clone()) : new THREE.Quaternion().copy(IDENTITY).slerp(_q1, TORSO_AMOUNT);
  if (!spatialRig) clampRotation(qChestWorld, closeUp && upperOnly ? 0.35 : 0.8);
  const relTorso = _q2.copy(qHipsWorld).invert().multiply(qChestWorld);
  const spineQ = new THREE.Quaternion().copy(IDENTITY).slerp(relTorso, 0.5);
  setTargetSafe('spine', spineQ);
  setTargetSafe('chest', _q3.copy(spineQ).invert().multiply(relTorso));

  // ── 팔 (관람객 왼팔 → 아바타 오른팔) ──
  const armR = computeArm('right', LM.L_SH, LM.L_EL, LM.L_WR, REST_R_ARM, NEUTRAL.rightUpperArm, qChestWorld, chains.armRight, now);
  const armL = computeArm('left', LM.R_SH, LM.R_EL, LM.R_WR, REST_L_ARM, NEUTRAL.leftUpperArm, qChestWorld, chains.armLeft, now);

  // 하트 활성 시: 사용자 추적 70% + 하트 보정 포즈 30% 혼합 (모양 다듬기)
  if (heartBlendCur > 0.01) {
    for (const side of ['left', 'right']) {
      const rest = side === 'right' ? REST_R_ARM : REST_L_ARM;
      const pr = HEART_ARM_PRESET[side];
      const w = HEART_ARM_MIX * heartBlendCur;
      const qU = new THREE.Quaternion().setFromUnitVectors(rest, pr.upperDir);
      const localU = new THREE.Quaternion().copy(qChestWorld).invert().multiply(qU);
      targets[side + 'UpperArm'].slerp(localU, w);
      prevTargets[side + 'UpperArm'].copy(targets[side + 'UpperArm']);
      const qL = new THREE.Quaternion().setFromUnitVectors(rest, pr.lowerDir);
      const localL = qU.clone().invert().multiply(qL);
      targets[side + 'LowerArm'].slerp(localL, w);
      prevTargets[side + 'LowerArm'].copy(targets[side + 'LowerArm']);
    }
  }

  solveHand('right', armR);
  solveHand('left', armL);

  // ── 고개 ──
  const headVis = Math.min(vis(LM.L_EAR), vis(LM.R_EAR), vis(LM.L_EYE), vis(LM.R_EYE));
  const useEyes = closeUp && upperOnly && headVis < VIS_SOFT;
  const headGate = chainGate(chains.head, useEyes ? Math.min(vis(LM.L_EYE), vis(LM.R_EYE)) : headVis, now);
  if (useEyes && (headGate === 'full' || headGate === 'soft')) {
    const eyes = _v1.copy(p(LM.R_EYE)).sub(p(LM.L_EYE));
    const roll = clampAbs(Math.atan2(eyes.y, Math.abs(eyes.x) || 0.01), HEAD_LIMIT * 0.8);
    const rel = _q1.copy(qChestWorld).invert().multiply(_q2.setFromAxisAngle(_axisZ, roll));
    applyGated('neck', IDENTITY, headGate);
    applyGated('head', rel, headGate);
  } else if (headGate === 'full' || headGate === 'soft') {
    const earMid = _v1.copy(p(LM.L_EAR)).add(p(LM.R_EAR)).multiplyScalar(0.5);
    const eyeMid = _v2.copy(p(LM.L_EYE)).add(p(LM.R_EYE)).multiplyScalar(0.5);
    const fwd = eyeMid.sub(earMid);
    const flen = fwd.length() || 1;
    const yaw = clampAbs(Math.atan2(fwd.x, Math.max(0.02, fwd.z)), HEAD_LIMIT);
    const pitch = clampAbs(Math.asin(clampAbs(-fwd.y / flen, 1)) * HEAD_PITCH_GAIN, HEAD_LIMIT * 0.8);
    const earLine = _v2.copy(p(LM.R_EAR)).sub(p(LM.L_EAR));
    const roll = clampAbs(Math.atan2(earLine.y, Math.abs(earLine.x) || 0.01), HEAD_LIMIT * 0.8);
    const headWorld = _q1.setFromEuler(new THREE.Euler(pitch, yaw, roll, 'YXZ'));
    clampRotation(headWorld, 0.9);
    if (spatialRig) {
      const headAcross=p(LM.R_EAR).clone().sub(p(LM.L_EAR));
      const q=bodyOrientation(headAcross,torsoUp);
      if(q)headWorld.copy(q);else headWorld.copy(qChestWorld);
    }
    const rel = _q2.copy(qChestWorld).invert().multiply(headWorld);
    if (spatialRig) clampRotation(rel,1.1);
    const neckQ = new THREE.Quaternion().copy(IDENTITY).slerp(rel, 0.4);
    applyGated('neck', neckQ, headGate);
    applyGated('head', _q3.copy(neckQ).invert().multiply(rel), headGate);
  } else {
    applyGated('neck', IDENTITY, headGate);
    applyGated('head', IDENTITY, headGate);
  }

  if (upperOnly) {
    // 보이지 않는 다리는 차렷 자세로 부드럽게 복귀하고 이전 발 잠금을 해제한다.
    for (const name of Object.keys(LEG_BONE_SIDES)) setTargetSafe(name, IDENTITY);
    hipsOffsetTarget.set(0, 0, 0);
    for (const foot of Object.values(feet)) {
      foot.locked = false;
      foot.prevY = null;
      foot.vy = 0;
    }
    return;
  }

  // ── 다리 + Foot Lock/IK ──
  solveLegs(qHipsWorld, now, dt);

  // ── 앉기/좌우 이동 ──
  let crouch = 0;
  crouch = Math.max(crouch, kneeBend(LM.L_HIP, LM.L_KNEE, LM.L_ANK));
  crouch = Math.max(crouch, kneeBend(LM.R_HIP, LM.R_KNEE, LM.R_ANK));
  const hipsH = hipsRest ? hipsRest.y : 0.8;
  hipsOffsetTarget.y = -crouch * CROUCH_DEPTH * hipsH;
  if (spatialRig && skeleton) {
    const legs = Object.values(LEG_LANDMARKS).map(({ hip, knee, ankle }) => ({
      visible: Math.min(vis(hip), vis(knee), vis(ankle)) >= VIS_SOFT,
      upper: p(knee).clone().sub(p(hip)), lower: p(ankle).clone().sub(p(knee)),
    }));
    const drop=groundedHipDrop(legs,skeleton.upperLegLen,skeleton.lowerLegLen);
    if(drop!==null)hipsOffsetTarget.y=drop;
  }
  if (poseImg) {
    const hipMidX = (poseImg[LM.L_HIP].x + poseImg[LM.R_HIP].x) / 2;
    let targetX = THREE.MathUtils.clamp((0.5 - hipMidX) * SIDE_STEP_RANGE, -0.45, 0.45);
    // 양발이 잠긴 상태에서는 root가 미끄러지듯 움직이지 않도록 제한 (G)
    if (feet.left.locked && feet.right.locked) {
      const maxStep = 0.06 * dt / 0.016;
      targetX = THREE.MathUtils.clamp(targetX, hipsOffsetTarget.x - maxStep, hipsOffsetTarget.x + maxStep);
    }
    hipsOffsetTarget.x = targetX;
  }

  function computeArm(side, iSh, iEl, iWr, rest, neutral, parentWorld, chain, now2) {
    const ua = side + 'UpperArm', la = side + 'LowerArm', sh = side + 'Shoulder';
    // Free motion only. Use the visible wrist to bend a cropped arm without
    // putting inferred landmarks into the pose snapshot or the quiz overlay.
    let elbow = p(iEl), wrist = vis(iWr) >= VIS_SOFT ? p(iWr) : null;
    const near = closeUp && upperOnly && shoulderOrigin;
    if (near && !wrist && handTrack[side].has) {
      const hand = latestHandsImg[side]?.[0];
      if (hand && hand.x >= 0 && hand.x <= 1 && hand.y >= 0 && hand.y <= 1) {
        const aspect = (video.videoWidth || 640) / (video.videoHeight || 480);
        const l = poseImg[LM.L_SH], r = poseImg[LM.R_SH];
        const span = Math.hypot((l.x - r.x) * aspect, l.y - r.y);
        const scale = p(LM.L_SH).distanceTo(p(LM.R_SH)) / Math.max(span, 0.01);
        wrist = p(iSh).clone();
        wrist.x += (poseImg[iSh].x - hand.x) * aspect * scale;
        wrist.y += (poseImg[iSh].y - hand.y) * scale;
      }
    }
    const estimate = near && !elbow && !!wrist;
    if (estimate) {
      // Solve in the camera plane. The elbow bends outwards on either side.
      const shoulder = p(iSh);
      wrist = wrist.clone();
      wrist.z = shoulder.z;
      const reach = wrist.clone().sub(shoulder);
      const length = reach.length();
      const radius = p(LM.L_SH).distanceTo(p(LM.R_SH)) * 0.72;
      const bend = Math.sqrt(Math.max(0, radius * radius - length * length / 4));
      elbow = shoulder.clone().lerp(wrist, 0.5);
      elbow.x += rest.x * bend * Math.abs(reach.y) / Math.max(length, 0.001);
      elbow.y -= bend * Math.abs(reach.x) / Math.max(length, 0.001);
    }
    if (near && wrist) chain.lastWrist = now2;
    if (near && !elbow && now2 - chain.lastFull > CLOSE_ARM_HOLD_MS) {
      setTargetSafe(ua, neutral);
      setTargetSafe(la, IDENTITY);
      setTargetSafe(sh, IDENTITY);
      return null;
    }
    const gate = chainGate(chain, Math.min(vis(iSh), estimate ? VIS_SOFT : vis(iEl)), now2);
    if (gate === 'hold') return null;
    if (gate === 'timeout') {
      applyGated(ua, neutral, 'timeout');
      applyGated(la, IDENTITY, 'timeout');
      applyGated(sh, IDENTITY, 'timeout');
      return null;
    }
    const upperDir = safeNormalize(_v1.copy(elbow).sub(p(iSh)), side === 'right' ? REST_R_ARM : REST_L_ARM).clone();
    const elev = Math.max(0, upperDir.y);
    const shoulderQ = _q3.setFromAxisAngle(_axisZ, (side === 'right' ? -1 : 1) * elev * 0.3);
    clampRotation(shoulderQ, 0.35);
    applyGated(sh, shoulderQ, gate);

    const lowerDir = wrist
      ? safeNormalize(_v2.copy(wrist).sub(elbow), upperDir).clone()
      : null;

    // 위팔 회전: 방향 + (팔꿈치가 굽었을 때) 굽힘 평면에 맞춘 비틀림 보정
    // → 머리 위 하트처럼 팔을 접는 포즈가 제대로 나오게 함
    const qUpperWorld = new THREE.Quaternion().setFromUnitVectors(rest, upperDir);
    if (lowerDir) {
      const bend = Math.acos(THREE.MathUtils.clamp(upperDir.dot(lowerDir), -1, 1));
      const tw = THREE.MathUtils.smoothstep(bend, 0.35, 0.9);
      if (tw > 0.01) {
        const nT = _v3.copy(upperDir).cross(lowerDir);
        if (nT.lengthSq() > 1e-6) {
          nT.normalize();
          // 기본 자세에서 팔꿈치는 앞(+Z)으로 굽음 → 그때의 굽힘 평면 법선
          const nR = new THREE.Vector3(0, side === 'right' ? 1 : -1, 0);
          const qFull = basisQuat(rest, nR, upperDir, nT);
          if (qFull) qUpperWorld.slerp(qFull, tw);
        }
      }
    }
    const armParent = spatialRig ? parentWorld.clone().multiply(targets[sh]) : parentWorld;
    applyGated(ua, _q3.copy(armParent).invert().multiply(qUpperWorld), gate);

    if (!lowerDir) {
      // 손목이 잠깐 가려지면 유지하되, 가까이서 손을 내린 뒤에는 굽힌 팔을 풀어 준다.
      if (near && now2 - chain.lastWrist > CLOSE_ARM_HOLD_MS) setTargetSafe(la, IDENTITY);
      return { lowerWorld: qUpperWorld, gate };
    }
    const qLowerWorld = new THREE.Quaternion().setFromUnitVectors(rest, lowerDir);
    const relLower = new THREE.Quaternion().copy(qUpperWorld).invert().multiply(qLowerWorld);
    clampRotation(relLower, 2.7); // 팔꿈치 과도한 접힘 제한
    applyGated(la, relLower, gate);
    return { lowerWorld: qLowerWorld, gate };
  }

  function kneeBend(iHip, iKnee, iAnk) {
    if (Math.min(vis(iHip), vis(iKnee), vis(iAnk)) < VIS_SOFT) return 0;
    const d1 = safeNormalize(_v1.copy(p(iKnee)).sub(p(iHip)), Y_DOWN);
    const d2 = safeNormalize(_v2.copy(p(iAnk)).sub(p(iKnee)), Y_DOWN);
    const bend = Math.acos(THREE.MathUtils.clamp(d1.dot(d2), -1, 1));
    return clamp01(bend / 1.9);
  }
}

// ── G. 다리: Foot Lock + two-bone IK ──
function solveLegs(qHipsWorld, now, dt) {
  const p = (i) => latestPose.get(i);
  const vis = (i) => latestVis.get(i) || 0;
  const scale = calib.scale;
  const hipsWorldY = (hipsRest ? hipsRest.y : 0.8) + hipsOffset.y;
  const hipsWorldX = (hipsRest ? hipsRest.x : 0) + hipsOffset.x;

  solveLeg('right', LEG_LANDMARKS.right, feet.right, chains.legRight);
  solveLeg('left', LEG_LANDMARKS.left, feet.left, chains.legLeft);

  function solveLeg(side, { hip: iHip, knee: iKnee, ankle: iAnk, heel, toe }, foot, chain) {
    const ul = side + 'UpperLeg', ll = side + 'LowerLeg', ft = side + 'Foot';
    const gate = chainGate(chain, Math.min(vis(iHip), vis(iKnee)), now);
    if (gate === 'hold') return;
    if (gate === 'timeout') {
      applyGated(ul, IDENTITY, 'timeout');
      applyGated(ll, IDENTITY, 'timeout');
      applyGated(ft, IDENTITY, 'timeout');
      foot.locked = false;
      return;
    }

    const ankVisible = vis(iAnk) >= VIS_SOFT;
    if (ankVisible) foot.lastAnkleSeen = lastTrackedMs;

    // 발목의 아바타 공간 위치 + 수직 속도 (접촉 판정용)
    let ankleWorld = null;
    if (ankVisible && !spatialRig) {
      ankleWorld = new THREE.Vector3(
        hipsWorldX + p(iAnk).x * scale,
        hipsWorldY + p(iAnk).y * scale,
        0
      );
      const h = ankleWorld.y - calib.floorY;
      if (foot.prevY != null && dt > 0) foot.vy = foot.vy * 0.6 + ((ankleWorld.y - foot.prevY) / dt) * 0.4;
      foot.prevY = ankleWorld.y;

      // 접촉 판정: 낮고 + 느리게 움직일 때 잠금
      if (!foot.locked && h < FOOT_CONTACT_H && Math.abs(foot.vy) < FOOT_CONTACT_VY) {
        foot.locked = true;
        foot.lockPos.copy(ankleWorld);
        foot.lockPos.y = Math.max(calib.floorY, 0.02);
      } else if (foot.locked) {
        // 해제 판정: 들어올리거나 멀어지면
        if (h > FOOT_RELEASE_H || Math.hypot(ankleWorld.x - foot.lockPos.x, ankleWorld.y - foot.lockPos.y) > FOOT_RELEASE_DIST) {
          foot.locked = false;
        }
      }
    } else {
      foot.locked = false;
      foot.prevY = null;
    }

    let upperDir, lowerDir;

    if (foot.locked && skeleton && skeleton.upperLegLen > 0.05) {
      // two-bone IK: 골반 관절 → 잠긴 발 위치
      // (raw 본은 VRM 0.x에서 좌표가 180도 뒤집혀 있으므로 쓰지 않고,
      //  normalized 공간 기준으로 골반 관절 위치를 직접 계산)
      const hipHalf = skeleton.hipHalf || 0.08;
      const H = _v3.set(hipsWorldX + (side === 'left' ? hipHalf : -hipHalf), hipsWorldY, 0);
      const L1 = skeleton.upperLegLen, L2 = skeleton.lowerLegLen;
      const toT = new THREE.Vector3().copy(foot.lockPos).sub(H);
      let d = THREE.MathUtils.clamp(toT.length(), Math.abs(L1 - L2) + 0.02, L1 + L2 - 0.01);
      const toTn = safeNormalize(toT.clone(), Y_DOWN);
      // pole: 무릎은 앞(+Z)을 향함 + 실측 무릎 방향 반영
      const pole = new THREE.Vector3(0, 0, 1);
      if (vis(iKnee) >= VIS_SOFT) {
        const kneeOff = _v1.copy(p(iKnee)).sub(p(iHip)).multiplyScalar(scale);
        pole.x += kneeOff.x * 0.6;
      }
      const kneeSide = pole.sub(toTn.clone().multiplyScalar(pole.dot(toTn)));
      safeNormalize(kneeSide, FORWARD);
      const cosA = THREE.MathUtils.clamp((L1 * L1 + d * d - L2 * L2) / (2 * L1 * d), -1, 1);
      const sinA = Math.sqrt(1 - cosA * cosA);
      upperDir = toTn.clone().multiplyScalar(cosA).add(kneeSide.clone().multiplyScalar(sinA));
      const knee = H.clone().add(upperDir.clone().multiplyScalar(L1));
      lowerDir = safeNormalize(new THREE.Vector3().copy(foot.lockPos).sub(knee), upperDir);
    } else {
      // 일반 리타게팅
      upperDir = safeNormalize(new THREE.Vector3().copy(p(iKnee)).sub(p(iHip)), Y_DOWN);
      lowerDir = ankVisible ? safeNormalize(new THREE.Vector3().copy(p(iAnk)).sub(p(iKnee)), upperDir) : null;
    }

    // F. 무릎 역접힘 방지: 접히는 방향이 반대면 자연 방향으로 보정
    if (lowerDir && !spatialRig) {
      const s = _v1.copy(upperDir).cross(lowerDir).dot(X_AXIS);
      if (s < -0.03) {
        const bendAngle = Math.acos(THREE.MathUtils.clamp(upperDir.dot(lowerDir), -1, 1));
        const axisNat = safeNormalize(_v2.copy(upperDir).cross(new THREE.Vector3(0, 0, -1)), X_AXIS);
        const fixed = upperDir.clone().applyAxisAngle(axisNat, bendAngle);
        lowerDir.lerp(fixed, 0.7).normalize();
      }
    }

    const qUpperWorld = new THREE.Quaternion().setFromUnitVectors(Y_DOWN, upperDir);
    applyGated(ul, _q3.copy(qHipsWorld).invert().multiply(qUpperWorld), gate);
    if (lowerDir) {
      const qLowerWorld = new THREE.Quaternion().setFromUnitVectors(Y_DOWN, lowerDir);
      const relLower = new THREE.Quaternion().copy(qUpperWorld).invert().multiply(qLowerWorld);
      clampRotation(relLower, 2.4);
      applyGated(ll, relLower, gate);
      const footWorld = spatialRig ? qHipsWorld.clone() : IDENTITY;
      if (spatialRig && Math.min(vis(heel), vis(toe)) >= VIS_SOFT) {
        const direction = p(toe).clone().sub(p(heel));
        const length = direction.length();
        if (length >= 0.05 && length <= 0.4) {
          const forward = FORWARD.clone().applyQuaternion(qHipsWorld);
          const rotation = new THREE.Quaternion().setFromUnitVectors(forward, direction.divideScalar(length));
          clampRotation(rotation, 1.3);
          const confidence = THREE.MathUtils.smoothstep(Math.min(vis(heel), vis(toe)), VIS_SOFT, VIS_FULL);
          footWorld.premultiply(rotation.slerp(IDENTITY, 1 - confidence));
        }
      }
      applyGated(ft, _q3.copy(qLowerWorld).invert().multiply(footWorld), gate);
    } else if (!spatialRig || lastTrackedMs - foot.lastAnkleSeen > HOLD_ANKLE_MS) {
      applyGated(ll, IDENTITY, gate);
      applyGated(ft, IDENTITY, gate);
    }
  }
}

// ── 손 (상태머신 + 손목 방향 + 손가락 + 제스처 프리셋 혼합) ──
function solveHand(side, arm) {
  const t = handTrack[side];
  const curls = smoothedCurls[side];

  // 완전히 놓침(LOST): relaxed 손모양으로 서서히 복귀
  if (t.state === 'LOST') {
    _q3.copy(targets[side + 'Hand']).slerp(IDENTITY, 0.05);
    setTargetSafe(side + 'Hand', _q3);
    const relaxedAngles = {};
    for (const f of FINGERS) relaxedAngles[f] = anglesFromCurl(HAND_PRESETS.relaxed[f], f);
    setFingerTargetsByAngles(side, relaxedAngles, curls);
    return;
  }
  // 팔 체인이 잠시 hold 상태거나 손 데이터가 잠깐 없으면: 마지막 자세 그대로 유지
  if (!arm || !t.has || t.filtered.length < 21) return;

  const world = t.filtered; // 손 전용 One Euro 필터를 거친 21점
  const pts = [];
  for (let i = 0; i < 21; i++) pts.push(conv(world[i]));

  if (HAND_ORIENT > 0) {
    const dir = safeNormalize(_v1.copy(pts[9]).sub(pts[0]), side === 'right' ? REST_R_ARM : REST_L_ARM);
    const vI = _v2.copy(pts[5]).sub(pts[0]);
    const vL = _v3.copy(pts[17]).sub(pts[0]);
    const palmN = safeNormalize(side === 'right' ? vI.clone().cross(vL) : vL.clone().cross(vI), Y_DOWN);
    const z = safeNormalize(dir.clone().cross(palmN), FORWARD);
    const y = z.clone().cross(dir).normalize();
    _m1.makeBasis(dir, y, z);
    const qTarget = new THREE.Quaternion().setFromRotationMatrix(_m1);
    const restX = side === 'right' ? REST_R_ARM : REST_L_ARM;
    const restZ = restX.clone().cross(new THREE.Vector3(0, -1, 0)).normalize();
    const restY = restZ.clone().cross(restX).normalize();
    _m1.makeBasis(restX, restY, restZ);
    const qRest = new THREE.Quaternion().setFromRotationMatrix(_m1);
    const qHandWorld = qTarget.multiply(qRest.invert());
    const local = _q3.copy(arm.lowerWorld).invert().multiply(qHandWorld);
    clampRotation(local, 1.6);
    // 신뢰도가 낮으면 손목 방향 반영을 줄여 안정화
    const orientW = HAND_ORIENT * (t.state === 'TRACKED' ? 1 : 0.6);
    const out = new THREE.Quaternion().copy(IDENTITY).slerp(local, orientW);
    setTargetSafe(side + 'Hand', out);
  } else {
    setTargetSafe(side + 'Hand', IDENTITY);
  }

  // 손가락: 관절별(MCP/PIP/DIP) 굽힘 각도를 각각 계산 (한 값 분배 방식 아님)
  const trackedAngles = {
    Index: fingerJointAngles(world, 5),
    Middle: fingerJointAngles(world, 9),
    Ring: fingerJointAngles(world, 13),
    Little: fingerJointAngles(world, 17),
    Thumb: thumbJointAngles(world),
  };
  // 제스처 감지용 요약 굽힘값
  const raw = {
    Index: fingerCurl(world, 5),
    Middle: fingerCurl(world, 9),
    Ring: fingerCurl(world, 13),
    Little: fingerCurl(world, 17),
    Thumb: thumbCurl(world),
  };
  // 손 제스처 감지 (우선순위 순: 손가락하트 > 브이 > 엄지척 > 주먹).
  // 매 프레임 모두 업데이트하되(blend 유지), 우선순위 높은 활성 제스처 하나만 적용.
  const ctx = { curls: raw, world };
  let topGesture = null, topBlend = 0;
  for (const g of t.gestures) {
    const b = g.det.update(ctx, dtCur);
    if (!topGesture && b > 0.01) { topGesture = g.def; topBlend = b; }
  }
  t.activeGesture = topGesture ? topGesture.name : null;
  t.activeBlend = topBlend;

  // 혼합: 추적 70% + relaxed 프리셋 30%(안정화) → 손 제스처 → 머리 위 하트(최우선)
  const finalAngles = {};
  for (const f of FINGERS) {
    let a = mixAngles(trackedAngles[f], anglesFromCurl(HAND_PRESETS.relaxed[f], f), 0.3);
    if (topGesture && heartBlendCur < 0.99) {
      const preset = HAND_PRESETS[topGesture.preset];
      a = mixAngles(a, anglesFromCurl(preset[f], f), topBlend * topGesture.weight * (1 - heartBlendCur));
    }
    if (heartBlendCur > 0.01) a = mixAngles(a, anglesFromCurl(HAND_PRESETS.overheadHeart[f], f), heartBlendCur);
    finalAngles[f] = a;
  }
  setFingerTargetsByAngles(side, finalAngles, curls);
}

// 관절별 굽힘 각도 (라디안): [MCP, PIP, DIP]
// 사람 손은 쫙 펴도 관절 사이에 기본 각도가 있으므로(특히 엄지 뿌리),
// rest 기준 각도를 빼서 "펴면 0"이 되도록 만든다
const MCP_REST = 0.12;
function fingerJointAngles(w, mcp) {
  return [
    Math.max(0, segAngle(w, 0, mcp, mcp + 1) - MCP_REST),
    segAngle(w, mcp, mcp + 1, mcp + 2),
    segAngle(w, mcp + 1, mcp + 2, mcp + 3),
  ];
}
function thumbJointAngles(w) {
  // 엄지는 관절별 각도가 작고 노이즈가 커서, "접힘 총량"을 계산해
  // 세 마디(모으기+접기)에 배분하는 방식이 훨씬 또렷하게 반응한다
  const bend = segAngle(w, 1, 2, 3) + segAngle(w, 2, 3, 4);
  const curl = clamp01((bend - 0.5) / 1.3);
  return [curl * 0.9, curl * 0.85, curl * 0.9];
}
// 프리셋 굽힘값(0~1) → 관절별 각도
function anglesFromCurl(curl, finger) {
  if (finger === 'Thumb') return [curl * 0.7, curl * 0.7, curl * 0.55];
  return [curl * 0.95, curl * 1.5, curl * 0.9];
}
function mixAngles(a, b, w) {
  return [a[0] + (b[0] - a[0]) * w, a[1] + (b[1] - a[1]) * w, a[2] + (b[2] - a[2]) * w];
}

function smoothCurl(store, finger, target) {
  if (store[finger] == null) store[finger] = target;
  const k = 1 - Math.exp(-dtCur * 16); // 프레임 속도와 무관하게 동일한 반응성
  store[finger] += (target - store[finger]) * k;
  return store[finger];
}
function fingerCurl(w, mcp) {
  const a1 = segAngle(w, mcp, mcp + 1, mcp + 2);
  const a2 = segAngle(w, mcp + 1, mcp + 2, mcp + 3);
  return clamp01((a1 + a2) / 2.4);
}
function thumbCurl(w) {
  const a1 = segAngle(w, 1, 2, 3);
  const a2 = segAngle(w, 2, 3, 4);
  return clamp01((a1 + a2) / 1.6);
}
function segAngle(w, a, b, c) {
  const v1 = _v1.set(w[b].x - w[a].x, w[b].y - w[a].y, w[b].z - w[a].z).normalize();
  const v2 = _v2.set(w[c].x - w[b].x, w[c].y - w[b].y, w[c].z - w[b].z).normalize();
  const d = v1.dot(v2);
  if (!Number.isFinite(d)) return 0;
  return Math.acos(THREE.MathUtils.clamp(d, -1, 1));
}

const _axisZ = new THREE.Vector3(0, 0, 1);
const _axisYUp = new THREE.Vector3(0, 1, 0);
// 엄지 굽힘 축(마디용): rest 자세에서 엄지는 대각선(±X와 +Z 사이)을 향하므로
// 순수 Y축이 아닌 [엄지 방향 × 손바닥 법선] 대각 축으로 굽혀야 뒤틀리지 않음
const THUMB_AXIS = {
  right: new THREE.Vector3(0.707, 0, 0.707),
  left: new THREE.Vector3(0.707, 0, -0.707),
};
// 관절별 최대 굽힘 (라디안): [MCP, PIP, DIP]
const FINGER_LIMITS = [1.6, 1.9, 1.3];
const THUMB_LIMITS = [1.0, 1.1, 1.1];

// VRM normalized rest pose 기준 상대 Quaternion을 관절별로 생성해 적용
function setFingerTargetsByAngles(side, angles, store) {
  const zSign = side === 'right' ? 1 : -1;   // 좌우 미러: 굽힘 축 부호 반대
  const thumbAxis = THUMB_AXIS[side];
  for (const f of FINGERS) {
    const a = angles[f];
    if (!a) continue;
    const joints = f === 'Thumb' ? FINGER_JOINTS.Thumb : FINGER_JOINTS.other;
    const limits = f === 'Thumb' ? THUMB_LIMITS : FINGER_LIMITS;
    for (let j = 0; j < 3; j++) {
      let v = a[j];
      if (!Number.isFinite(v)) continue;
      v = smoothCurl(store, f + j, v);                 // 관절별 개별 스무딩
      v = THREE.MathUtils.clamp(v, -0.08, limits[j]);  // 관절 각도 제한
      const bone = side + f + joints[j];
      if (f === 'Thumb') {
        if (j === 0) {
          // 뿌리(Metacarpal): 손바닥에 눕지 않도록 '아래로 접기'가 아니라
          // 손바닥 위에서 다른 손가락 쪽으로 '모으는' 회전(손바닥 법선 축)
          targets[bone].setFromAxisAngle(_axisYUp, (side === 'right' ? -1 : 1) * v * 0.9);
        } else {
          targets[bone].setFromAxisAngle(thumbAxis, v);
        }
      } else {
        targets[bone].setFromAxisAngle(_axisZ, zSign * v);
      }
    }
  }
}

function clampAbs(v, limit) { return Math.min(limit, Math.max(-limit, v)); }

// 두 기저(방향+평면법선) 사이의 회전 계산: {a1,a2} → {b1,b2}
function basisQuat(a1, a2, b1, b2) {
  const a2o = a2.clone().sub(a1.clone().multiplyScalar(a2.dot(a1)));
  const b2o = b2.clone().sub(b1.clone().multiplyScalar(b2.dot(b1)));
  if (a2o.lengthSq() < 1e-6 || b2o.lengthSq() < 1e-6) return null;
  a2o.normalize(); b2o.normalize();
  const a3 = a1.clone().cross(a2o);
  const b3 = b1.clone().cross(b2o);
  const mA = new THREE.Matrix4().makeBasis(a1, a2o, a3);
  const mB = new THREE.Matrix4().makeBasis(b1, b2o, b3);
  const qA = new THREE.Quaternion().setFromRotationMatrix(mA);
  const qB = new THREE.Quaternion().setFromRotationMatrix(mB);
  return qB.multiply(qA.invert());
}

// ── H. 디버그 정보 ──
function getDebugInfo() {
  return {
    fps: detectFps,
    inferMs,
    tracked,
    status: getStatus(),
    calib,
    calibProgress: getCalibProgress(),
    calibN: calibAccum ? calibAccum.n : -1,
    calibAge: calibStartMs ? Math.round(performance.now() - calibStartMs) : -1,
    delegate: delegateMode,
    vrmVersion,
    rawPose,
    filteredPose: latestPose,
    vis: latestVis,
    poseImg,
    feet: {
      left: { locked: feet.left.locked, vy: feet.left.vy },
      right: { locked: feet.right.locked, vy: feet.right.vy },
    },
    hands: {
      left: { state: handTrack.left.state, conf: handTrack.left.conf, gesture: handTrack.left.activeGesture, gBlend: handTrack.left.activeBlend },
      right: { state: handTrack.right.state, conf: handTrack.right.conf, gesture: handTrack.right.activeGesture, gBlend: handTrack.right.activeBlend },
    },
    handsImg: latestHandsImg,
    gesture: { heartState: heart.state, heartBlend: heartBlendCur },
    filterParams: FILTER_PARAMS,
    LM,
  };
}

// Feed a single already-assigned person's observations into this isolated rig state.
function feedPose(observation, now, dimensions={width:1280,height:720}) {
  externalActive=true;
  video={videoWidth:dimensions.width,videoHeight:dimensions.height};frameCount++;
  const dt=lastDetectMs?Math.max(.001,Math.min((now-lastDetectMs)/1000,.1)):1/30;lastDetectMs=now;
  const {world,image,hands} = observation || {};
  poseImg=image||null;
  const minPoints = allowUpperBody && !spatialRig ? LM.R_SH + 1 : 33;
  if(world?.length>=minPoints && image?.length>=minPoints && shoulderVisible(world)){
    tracked=true;lastTrackedMs=now;ingestPose(world,dt,now);
  }else{
    tracked=false;
    legFrames=0;
    if(!calib&&calibStartMs&&now-lastTrackedMs>3000){calibStartMs=0;calibAccum=null;}
  }
  updateJumpHeight(now);
  const confs=tracked&&hands?assignHands(hands):{left:0,right:0};
  if(!tracked||!hands)latestHands.left=latestHands.right=null;
  processHand('left',latestHands.left,confs.left,now,dt);
  processHand('right',latestHands.right,confs.right,now,dt);
}

return {FILTER_PARAMS,isTracking,getPoseOverlay,getPoseSnapshot,getStatus,getCalibProgress,getHeadHint,setAvatar,resetForNewAvatar,resetForNextStudent,initTrackers,startCamera,getCameraZoom,canRequestCameraZoom,enableCameraZoom,setCameraZoom,stopCamera,detect,applyToVRM,getDebugInfo,feedPose};
}

// Existing one-person screens keep their original singleton API.
const defaultSession=createMotionSession();
export const {FILTER_PARAMS,isTracking,getPoseOverlay,getPoseSnapshot,getStatus,getCalibProgress,getHeadHint,setAvatar,resetForNewAvatar,resetForNextStudent,initTrackers,startCamera,getCameraZoom,canRequestCameraZoom,enableCameraZoom,setCameraZoom,stopCamera,detect,applyToVRM,getDebugInfo}=defaultSession;
