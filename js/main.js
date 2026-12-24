// 앱 흐름: 시작 → 꾸미기 → 모션 체험 (키오스크)
import * as THREE from 'three';
import * as Avatar from './avatar.js';
import * as Motion from './motion.js';
import { Debug } from './debug.js';
import { BACKGROUNDS, getBackground, setCustomBackground, getCustom, setCustomVisible } from './backgrounds.js';
import * as CamBG from './cambg.js';
import * as MissionUI from './mission-ui.js';
import * as Puppet from './puppet.js';
import * as QuizUI from './mathquiz-ui.js?v=math1';
import * as PEUI from './pe-ui.js';
import * as RelayUI from './pe-relay-ui.js';
import * as RealifyUI from './realify-ui.js?v=expo2';
import { validateImage } from './realify.js';
import { VRM_MIME } from './avatar-sharing.js';
import * as OperatorPin from './operator-pin.js';
import * as AvatarLibrary from './avatar-library.js?v=expo2';
import { previewPose, previewDescription, cameraErrorMessage } from './auto-motion.js';

const IDLE_RESET_MS = 60 * 1000; // 60초 무조작 시 처음 화면으로

const $ = (sel) => document.querySelector(sel);
const screens = {
  start: $('#screen-start'),
  motion: $('#screen-motion'),
};

// 12색 팔레트 — 차분한 패션 톤
const COLORS = [
  '#1a1a1a', '#f4f1ea', '#8a8d91', '#1e2f4d',
  '#7b1f2b', '#2e4a3a', '#c8a06a', '#e8b4b8',
  '#9a8bb5', '#7fa8c9', '#c99a2e', '#d96c47',
];

let current = 'start';
let idleTimer = null;
let motionReady = false;
let motionInitFailed = false;
let cameraFailed = false;
let cameraErrorName = '';
let previewActive = false;
let previewStartedAt = 0;
let selectedPart = 'top';
let selectedPattern = 'solid';
let selectedBgId = 'studio';
let countdownBusy = false;
let selectedImage = null, stagedImage = null, converting = false, galleryOnly = false;
let customAvatar = false; // 관람객이 직접 불러온 아바타(.vrm/그림)를 쓰는 중이면 true

// ── 초기화 ──
async function boot() {
  const startIndicators = document.querySelectorAll('.start-load-status');
  const setStartStatus = (message) => {
    for (const status of startIndicators) status.textContent = message;
  };
  try {
    await Avatar.initStage($('#stage'));
    await Avatar.loadAvatar((r) => {
      setStartStatus(`아바타를 준비하고 있어요. ${Math.round(r * 100)}%`);
    });
  } catch (e) {
    // Graphics acceleration can be disabled on school PCs. The image library
    // and conversion service do not need a WebGL context or the default VRM.
    console.warn('3D 화면을 열 수 없어 그림 모드로 시작합니다.', e);
    galleryOnly = true;
    const still = new Image();
    still.id = 'still-avatar'; still.alt = ''; still.src = './character.png';
    $('#stage').replaceChildren(still);
    bindUI();
    $('#btn-done').disabled = true;
    $('#btn-quiz').disabled = true;
    $('#btn-mission').disabled = true;
    $('#btn-done .step-copy > span').textContent = '3D 그래픽이 켜진 기기에서 모두의 아바타를 열어 주세요.';
    $('.avatar-steps').disabled = false;
    $('#btn-saved-avatars').disabled = false;
    $('#screen-start .sub').textContent = '아바타를 올리고 다른 기기에서도 이어서 써 보세요.';
    setStartStatus('이 기기에서는 업로드, 실사화, 공유만 가능해요.');
    return;
  }
  Motion.setAvatar(Avatar.state.vrm, Avatar.getSkeletonMeasures());

  // 폴더에 character.png(그림 캐릭터)가 있으면 그 그림으로 보여 준다.
  // 3D 아바타는 숨겨진 채로 동작 계산에만 쓰인다. (그림을 지우면 다시 3D 캐릭터)
  let usingPicture = false;
  try {
    usingPicture = !!(await Puppet.activateDefault(setStartStatus));
  } catch (e) {
    console.warn('그림 캐릭터 준비 실패 → 3D 캐릭터 사용', e);
    setTimeout(() => toast('그림 캐릭터(character.png)를 열지 못해 3D 캐릭터로 시작했어요'), 500);
  }
  if (Avatar.state.usingSample && !usingPicture) $('#sample-badge').classList.remove('hidden');

  bindUI();
  Avatar.enableDragRotate($('#stage'));
  Debug.init((on) => Avatar.toggleSkeletonHelper(on));
  MissionUI.init({
    getSnapshot: () => Motion.getPoseSnapshot(),
    onExit: goStart,
    onManualPhoto: takePhoto,
    adminSections: [QuizUI.adminSection, PEUI.adminSection], // 운영자 설정(Esc)에 수학 퀴즈·체육 설정도 함께
    requestAdminAccess: () => OperatorPin.request('운영자 설정'),
    isOtherDialogOpen: () => OperatorPin.isOpen() || AvatarLibrary.isOpen() || RealifyUI.isOpen(),
  });
  QuizUI.init({
    getSnapshot: () => Motion.getPoseSnapshot(),
    onExit: goStart,
    onManualPhoto: takePhoto,
    isPaused: () => MissionUI.isAdminOpen() || OperatorPin.isOpen() || AvatarLibrary.isOpen() || RealifyUI.isOpen(),
  });
  // 체육 동작 배우기: 설정·비밀번호·보관함 창이 열려 있으면 퀴즈와 똑같이 모두 멈춤
  const peDeps = {
    getSnapshot: () => Motion.getPoseSnapshot(),
    getOverlay: () => Motion.getPoseOverlay(),
    getVideoAspect: () => { const v = $('#cam'); return (v.videoWidth || 4) / (v.videoHeight || 3); },
    isMotionReady: () => motionReady,
    onExit: goStart,
    onManualPhoto: takePhoto,
    isPaused: () => MissionUI.isAdminOpen() || OperatorPin.isOpen() || AvatarLibrary.isOpen() || RealifyUI.isOpen(),
    avatarCaps: () => ({ picture: Puppet.isActive(), mode: Puppet.getMode(), custom: customAvatar }),
    refreshFraming: () => Avatar.refreshFraming(),
    isPortrait: () => Avatar.isPortrait(),
    keepAlive: () => resetIdleTimer(), // 카메라 없이 '보며 따라 하기' 중에는 사람이 안 잡혀도 처음 화면으로 돌아가지 않게
  };
  PEUI.init(peDeps);
  RelayUI.init({
    ...peDeps,
    onPractice: () => { Motion.stopCamera(); goMotion('pe'); },
    resetStudent: () => Motion.resetForNextStudent(),
    getCameraZoom: () => Motion.getCameraZoom(),
    canRequestCameraZoom: () => Motion.canRequestCameraZoom(),
    enableCameraZoom: async () => {
      const zoom = await Motion.enableCameraZoom();
      if (zoom) syncCameraBackground();
      return zoom;
    },
    setCameraZoom: value => Motion.setCameraZoom(value),
  });
  // 미션·퀴즈·체육: 설명 카드·정답 띠·코치 카드에 가리지 않는 빈 자리에 아바타 전신이 다 들어오게 (다리·발이 잘리지 않게)
  Avatar.setFitProvider((mode) => (mode === 'mission' ? missionFitRect() : mode === 'quiz' ? quizFitRect()
    : mode === 'pe' ? (RelayUI.isActive() ? RelayUI.fitRect() : PEUI.fitRect()) : null));
  if (window.ResizeObserver) {
    const ro = new ResizeObserver(() => {
      const c = document.body.classList;
      if (c.contains('mission-on') || c.contains('quiz-on') || c.contains('pe-on') || c.contains('relay-on')) Avatar.refreshFraming();
    });
    for (const sel of ['#mission-root .mm-mid', '#quiz-root .qz-question-wrap', '#qz-reveal',
      '#pe-root .pe-head', '#pe-root .pe-coach', '#pe-root .pe-pick .pe-panel', '#pe-root .pe-result-card',
      '#pe-relay-root .relay-stage']) {
      const el = document.querySelector(sel);
      if (el) ro.observe(el);
    }
  }
  startRenderLoop();
  for (const status of startIndicators) status.hidden = true;
  for (const controls of screens.start.querySelectorAll('[data-avatar-actions]')) controls.disabled = false;

  // 모션 인식은 백그라운드에서 미리 준비 (화면 3 진입이 빨라짐)
  // Software WebGL can take seconds per pose even when GPU init succeeds.
  const gl = Avatar.state.renderer.getContext();
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  const softwareGL = !!info && /SwiftShader|llvmpipe|Software Renderer/i.test(gl.getParameter(info.UNMASKED_RENDERER_WEBGL));
  Motion.initTrackers(undefined, { preferCPU: softwareGL }).then(() => {
    motionReady = true;
    if (current === 'motion' && !previewActive) updateGuide();
  }).catch((e) => {
    motionInitFailed = true;
    console.error('모션 인식 초기화 실패', e);
    if (current === 'motion' && !previewActive) updateGuide();
  });
  CamBG.init().catch((e) => { console.error('배경 분리 초기화 실패', e); });
}

function missionFitRect() {
  const w = window.innerWidth, h = window.innerHeight;
  const portrait = Avatar.isPortrait();
  const card = document.querySelector('#mission-root .mm-mid');
  const r = card ? card.getBoundingClientRect() : null;
  // 카드가 아직 안 보이면 평소 높이로 짐작
  const cardTop = r && r.height > 0 ? r.top : (portrait ? h - 250 : h * 0.955 - 260);
  // 휴대폰 세로: 위쪽 제목·작은 웹캠 아래 ~ 설명 카드 위
  if (portrait) return { left: w * 0.04, right: w * 0.96, top: h * 0.2, bottom: cardTop - Math.max(h * 0.02, 16) };
  // 가로 화면: 왼쪽 끝 ~ 오른쪽 웹캠 카드 앞, 화면 위 ~ 설명 카드 위
  return { left: w * 0.04, right: w * 0.64, top: h * 0.035, bottom: cardTop - Math.max(h * 0.03, 20) };
}

function quizFitRect() {
  if (Avatar.isPortrait()) return null; // 휴대폰 세로는 기존 배치 (답 카드가 아래에 있어 자리가 좁음)
  const w = window.innerWidth, h = window.innerHeight;
  const rectOf = (sel) => {
    const el = document.querySelector(sel);
    const r = el ? el.getBoundingClientRect() : null;
    return r && r.height > 0 ? r : null;
  };
  const qb = rectOf('#quiz-root .qz-question-wrap');
  const rv = rectOf('#qz-reveal');
  const c0 = rectOf('#quiz-root .qz-choice[data-choice="0"]');
  const c1 = rectOf('#quiz-root .qz-choice[data-choice="1"]');
  // 세로: 문제 상자 아래 ~ 정답 공개 띠 위, 가로: 양쪽 답 카드 사이 (아직 안 보이면 평소 위치로 짐작)
  return {
    left: c0 ? c0.right + w * 0.01 : w * 0.27,
    right: c1 ? c1.left - w * 0.01 : w * 0.73,
    top: (qb ? qb.bottom : h * 0.24) + h * 0.02,
    bottom: (rv ? rv.top : h * 0.82) - Math.max(h * 0.02, 14),
  };
}

// ── 렌더 루프 ──
const clock = new THREE.Clock();
function startRenderLoop() {
  function tick() {
    requestAnimationFrame(tick);
    if (document.hidden) return; // 창이 숨겨져 있으면 인식·렌더링 중지 (성능)
    const dt = Math.min(clock.getDelta(), 0.05);
    const { renderer, scene, camera, vrm } = Avatar.state;
    let freeCamera = false;

    if (current === 'motion' && previewActive) {
      // 카메라나 이미지 생성 API 없이, 현재 아바타에 준비된 시범 동작을 반복 적용한다.
      Avatar.applyDemoPose(previewPose((performance.now() - previewStartedAt) / 1000), dt);
    } else if (current === 'motion' && motionReady) {
      const nowMs = performance.now();
      Motion.detect(nowMs);
      // 미션 준비 단계면 아바타가 목표 포즈를 시범으로 보여줌, 아니면 웹캠 따라 움직임
      const peOn = PEUI.isActive(), relayOn = RelayUI.isActive();
      const gameOn = MissionUI.isActive() || QuizUI.isActive() || peOn || relayOn;
      freeCamera = !gameOn;
      const demo = MissionUI.isActive() ? MissionUI.getDemoPose()
        : QuizUI.isActive() ? QuizUI.getDemoPose() : relayOn ? RelayUI.getDemoPose() : peOn ? PEUI.getDemoPose() : null;
      if (demo) Avatar.applyDemoPose(Puppet.isActive() ? Puppet.flattenDemo(demo) : demo, dt, relayOn ? RelayUI.getDemoOpts() : peOn ? PEUI.getDemoOpts() : undefined); // 그림 아바타는 화면 평면 시범
      else Motion.applyToVRM(vrm, dt);
      updateCamMatch(dt); // 웹캠 표시 배율을 아바타 크기에 맞춤
      CamBG.process($('#cam'), nowMs);
      updateCamView();
      updateMissionPoseOverlay();
      MissionUI.tick(nowMs);
      QuizUI.tick(nowMs);
      PEUI.tick(nowMs);
      RelayUI.tick(nowMs);
      if (!gameOn) updateGuide();
      // 미션·퀴즈·체육 중에는 사람이 화면 앞에 있는 동안 "무조작 → 처음 화면" 타이머를 미룸
      else { const st = Motion.getStatus(); if (st === 'ok' || st === 'calibrating') resetIdleTimer(); }
      if (Debug.enabled) Debug.update({ ...Motion.getDebugInfo(), segFps: CamBG.getSegFps() }, $('#cam'));
    } else if (current === 'motion' && (PEUI.isActive() || RelayUI.isActive())) {
      // 동작 인식(MediaPipe) 준비 전에도 체육 고르기·시범은 움직인다 (판정은 '동작 인식 준비 중…'으로 대기)
      const activity = RelayUI.isActive() ? RelayUI : PEUI;
      const demo = activity.getDemoPose();
      if (demo) Avatar.applyDemoPose(Puppet.isActive() ? Puppet.flattenDemo(demo) : demo, dt, activity.getDemoOpts());
      activity.tick(performance.now());
    }
    if (vrm) vrm.update(dt);
    Puppet.update(dt, current === 'motion', freeCamera); // 그림 아바타: 3D 아바타 자세를 그림에 옮김
    renderer.render(scene, camera);
  }
  tick();
}

// ── 화면 전환 ──
function show(name) {
  current = name;
  for (const [key, el] of Object.entries(screens)) {
    const active = key === name;
    el.classList.toggle('active', active);
    el.inert = !active;
  }
  if (name === 'start') {
    for (const menu of screens.start.querySelectorAll('.start-menus details[open]')) menu.open = false;
    screens.start.scrollTop = 0;
  }
  resetIdleTimer();
}

let motionSeq = 0; // 카메라 켜는 도중 '처음으로'를 누르면 늦게 끝난 시작 처리를 무시하기 위한 번호

async function goStart() {
  motionSeq++;
  previewActive = false;
  document.body.classList.remove('preview-on');
  $('#preview-info').classList.add('hidden');
  cancelVideo(); // 녹화 중이었다면 저장 없이 중단
  $('#video-choice').classList.add('hidden');
  MissionUI.forceStop();
  QuizUI.forceStop();
  PEUI.forceStop();
  RelayUI.forceStop();
  document.body.classList.remove('photo-taking');
  resetCamMatch();
  Motion.stopCamera();
  // 다음 관람객을 위해 배경/웹캠 효과 초기화
  applyBackground('studio');
  CamBG.setMode('off');
  for (const c of document.querySelectorAll('#cambg-tabs .chip')) {
    c.classList.toggle('active', c.dataset.cambg === 'off');
  }
  $('#cam-view').classList.add('hidden');
  $('#cam').style.visibility = 'visible';
  Avatar.resetAvatarRotation();
  if (Avatar.state.vrm) Avatar.applyNeutralArms(Avatar.state.vrm);
  Avatar.setFraming('start');
  show('start');
}

// 카메라가 없어도 현재 적용된 그림 또는 VRM 아바타를 자동으로 움직여 볼 수 있다.
function goPreview() {
  motionSeq++;
  cancelVideo();
  $('#video-choice').classList.add('hidden');
  MissionUI.forceStop();
  QuizUI.forceStop();
  PEUI.forceStop();
  RelayUI.forceStop();
  document.body.classList.remove('photo-taking');
  resetCamMatch();
  Motion.stopCamera();
  previewActive = true;
  previewStartedAt = performance.now();
  cameraFailed = false;
  document.body.classList.add('preview-on');
  $('#guide-msg').classList.add('hidden');
  $('#preview-rig-hint').textContent = previewDescription(Puppet.isActive() ? Puppet.getMode() : null);
  $('#preview-info').classList.remove('hidden');
  Avatar.resetAvatarRotation();
  Avatar.setFraming('preview');
  show('motion');
}

function syncCameraBackground() {
  const bg = $('#cam-bg');
  const source = $('#cam').srcObject;
  if (!bg || !source || bg.srcObject === source) return;
  bg.srcObject = source;
  bg.play().catch(() => {});
}

// mode: 'free' | 'mission' | 'quiz' | 'pe'(개별 체육 연습) | 'relay'(20명 포즈 릴레이)
async function goMotion(mode) {
  const seq = ++motionSeq;
  previewActive = false;
  document.body.classList.remove('preview-on');
  $('#preview-info').classList.add('hidden');
  Avatar.resetAvatarRotation();
  if (mode === 'pe') PEUI.prepare(); // 동기 실행: 소리 잠금 해제(클릭 안) + 고르기 화면을 카메라 켜기 전에 바로 표시
  else PEUI.forceStop();
  if (mode === 'relay') RelayUI.prepare();
  else RelayUI.forceStop();
  Avatar.setFraming(mode === 'free' ? 'motion' : mode === 'relay' ? 'pe' : mode);
  show('motion');
  cameraFailed = false;
  cameraErrorName = '';
  updateGuide();
  try {
    await Motion.startCamera($('#cam'), {
      allowUpperBody: mode === 'free' || mode === 'quiz' || mode === 'mission',
      closeUp: mode === 'free',
    });
    // 흐릿한 배경 채움용 영상: 같은 스트림 공유 (전신이 다 보이도록 앞 영상은 contain)
    syncCameraBackground();
  } catch (e) {
    console.error('카메라 오류', e);
    cameraFailed = true;
    cameraErrorName = (e && e.name) || '';
  }
  // 카메라를 기다리는 사이 처음으로 돌아갔거나 다른 모드로 바뀌었으면 여기서 멈춤
  if (seq !== motionSeq || current !== 'motion' || previewActive) {
    if (current !== 'motion' || previewActive) Motion.stopCamera();
    return;
  }
  if (mode === 'mission') MissionUI.start();
  else if (mode === 'quiz') QuizUI.start();
  else if (mode === 'pe') PEUI.start({ cameraOk: !cameraFailed });
  else if (mode === 'relay') RelayUI.start({ cameraOk: !cameraFailed });
  updateGuide();
}

// ── 웹캠 표시 배율 맞춤: 아바타는 그대로, 웹캠 "카드" 자체가 내 모습 크기에 맞춰
//    줄어들어 아바타 눈높이 옆에 떠 있음 (검은 여백 없음) ──
const camMatch = { s: 1, top: null };

function updateCamMatch(dt) {
  const wrap = $('#cam-wrap');
  // 모바일 세로 또는 미션(3단 고정 레이아웃): JS 배율 맞춤 끔 → CSS 고정 위치 사용
  const bodyCls = document.body.classList;
  if (Avatar.isPortrait() || bodyCls.contains('mission-on') || bodyCls.contains('quiz-on') || bodyCls.contains('pe-on') || bodyCls.contains('relay-on')) {
    if (wrap.style.width) { wrap.style.width = wrap.style.height = wrap.style.top = wrap.style.transform = ''; }
    return;
  }
  const hint = motionReady ? Motion.getHeadHint() : null;
  const vh = window.innerHeight, vw = window.innerWidth;
  const H0 = vh * 0.74, W0 = vw * 0.40; // 기본 카드 크기
  let targetS = 1;
  let targetTop = vh * 0.46 - H0 / 2;

  const eye = hint ? Avatar.getAvatarEyeScreen() : null;
  if (hint && eye && eye.px > 1) {
    const userEyePx0 = hint.eyeFrac * H0; // 기본 크기일 때 내 눈 사이 픽셀
    if (userEyePx0 > 2) {
      targetS = THREE.MathUtils.clamp(eye.px / userEyePx0, 0.28, 1.1);
      const h = H0 * targetS;
      // 내 눈높이가 아바타 눈높이와 같은 화면 높이에 오도록 카드 위치 조정
      targetTop = THREE.MathUtils.clamp(eye.y - hint.eyeY * h, vh * 0.03, vh * 0.95 - h);
    }
  }
  const k = 1 - Math.exp(-dt * 3);
  camMatch.s += (targetS - camMatch.s) * k;
  if (camMatch.top == null) camMatch.top = targetTop;
  camMatch.top += (targetTop - camMatch.top) * k;

  wrap.style.height = (H0 * camMatch.s).toFixed(1) + 'px';
  wrap.style.width = (W0 * camMatch.s).toFixed(1) + 'px';
  wrap.style.top = camMatch.top.toFixed(1) + 'px';
  wrap.style.transform = 'none';
}

// 웹캠 배경 효과가 켜져 있으면 합성 캔버스를 표시
function updateCamView() {
  const camEl = $('#cam');
  const view = $('#cam-view');
  const effectOn = CamBG.getMode() !== 'off' && CamBG.isReady();
  view.classList.toggle('hidden', !effectOn);
  camEl.style.visibility = effectOn ? 'hidden' : 'visible';
  if (!effectOn) return;

  const wrap = $('#cam-wrap');
  const w = Math.max(2, Math.round(wrap.clientWidth));
  const h = Math.max(2, Math.round(wrap.clientHeight));
  if (view.width !== w) view.width = w;
  if (view.height !== h) view.height = h;
  CamBG.draw(view.getContext('2d'), w, h, camEl, getBackground(selectedBgId).paint);
}

// 미션 중 웹캠 위에 최소한의 포즈 추적 HUD를 표시한다.
// MediaPipe 결과를 읽어 그리기만 하며 아바타 구동·미션 판정은 건드리지 않는다.
const MISSION_POSE_CONNECTIONS = [
  [11, 12], [11, 13], [13, 15], [12, 14], [14, 16],
  [11, 23], [12, 24], [23, 24],
  [23, 25], [25, 27], [24, 26], [26, 28],
];
const MISSION_POSE_POINTS = [11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28];

function updateMissionPoseOverlay() {
  const canvas = $('#cam-pose');
  const wrap = $('#cam-wrap');
  const camEl = $('#cam');
  if (!canvas || !wrap || !camEl) return;

  const points = MissionUI.isActive() || QuizUI.isActive() || PEUI.isActive() || RelayUI.isActive() ? Motion.getPoseOverlay() : null;
  const col = PEUI.isActive() || RelayUI.isActive() ? '#27c47b' : '#315cff'; // 체육은 초록 뼈대
  const framingGuide = RelayUI.isCheckingFraming();
  const visible = !!points || framingGuide;
  canvas.classList.toggle('hidden', !visible);
  if (!visible) return;

  const w = Math.max(2, Math.round(wrap.clientWidth));
  const h = Math.max(2, Math.round(wrap.clientHeight));
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, w, h);

  // object-fit: contain의 레터박스를 고려해 비디오 실제 표시 영역에 맞춘다.
  const videoAspect = (camEl.videoWidth || 640) / (camEl.videoHeight || 480);
  const boxAspect = w / h;
  let drawW, drawH, offsetX, offsetY;
  if (videoAspect > boxAspect) {
    drawW = w; drawH = w / videoAspect; offsetX = 0; offsetY = (h - drawH) / 2;
  } else {
    drawH = h; drawW = h * videoAspect; offsetY = 0; offsetX = (w - drawW) / 2;
  }
  if (framingGuide) {
    ctx.save();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
    ctx.lineWidth = 2;
    ctx.setLineDash([8, 6]);
    ctx.strokeRect(offsetX + drawW * 0.05, offsetY + drawH * 0.04, drawW * 0.9, drawH * 0.92);
    ctx.restore();
  }
  if (!points) return;
  const screenPoint = (p) => ({ x: offsetX + (1 - p.x) * drawW, y: offsetY + p.y * drawH });
  const usable = (p) => p && (p.visibility ?? 1) > 0.35;

  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const [a, b] of MISSION_POSE_CONNECTIONS) {
    if (!usable(points[a]) || !usable(points[b])) continue;
    const pa = screenPoint(points[a]), pb = screenPoint(points[b]);
    ctx.beginPath(); ctx.moveTo(pa.x, pa.y); ctx.lineTo(pb.x, pb.y);
    ctx.strokeStyle = 'rgba(5, 8, 16, 0.72)'; ctx.lineWidth = 7; ctx.stroke();
    ctx.strokeStyle = col; ctx.lineWidth = 3; ctx.stroke();
  }
  for (const index of MISSION_POSE_POINTS) {
    if (!usable(points[index])) continue;
    const p = screenPoint(points[index]);
    ctx.beginPath(); ctx.arc(p.x, p.y, 5, 0, Math.PI * 2);
    ctx.fillStyle = col; ctx.fill();
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke();
  }
}

function resetCamMatch() {
  camMatch.s = 1;
  camMatch.top = null;
  const wrap = $('#cam-wrap');
  if (wrap) {
    wrap.style.height = '';
    wrap.style.width = '';
    wrap.style.top = '';
    wrap.style.transform = '';
  }
}

function updateGuide() {
  const guide = $('#guide-msg');
  const message = $('#guide-text');
  $('#btn-preview-from-motion').classList.toggle('hidden', !cameraFailed);
  if (cameraFailed) {
    message.textContent = cameraErrorMessage(cameraErrorName);
    guide.classList.remove('hidden');
    return;
  }
  if (motionInitFailed) {
    message.textContent = '동작 인식을 준비하지 못했어요. 페이지를 새로고침하거나 자동 동작 미리보기를 이용해 주세요.';
    $('#btn-preview-from-motion').classList.remove('hidden');
    guide.classList.remove('hidden');
    return;
  }
  if (!motionReady) {
    message.textContent = '모션 인식 준비 중…';
    guide.classList.remove('hidden');
    return;
  }
  const status = Motion.getStatus();
  if (status === 'ok') {
    guide.classList.add('hidden');
    resetIdleTimer(); // 사람이 움직이는 동안은 초기화하지 않음
  } else if (status === 'calibrating') {
    message.textContent = `그대로 편하게 서 주세요… ${Math.round(Motion.getCalibProgress() * 100)}%`;
    guide.classList.remove('hidden');
    resetIdleTimer();
  } else {
    message.textContent = '카메라 앞에 서 주세요';
    guide.classList.remove('hidden');
  }
}

// 아바타에 없는 부위 버튼은 숨김 (원피스 아바타면 "상의" → "의상")
// 배경 초기화 (기본 스튜디오). 배경 선택 기능은 추후 추가 예정.
function applyBackground(id) {
  const bg = getBackground(id);
  selectedBgId = bg.id;
  document.body.style.background = bg.css;
  setCustomVisible(bg.id === 'custom' && bg.type === 'video');
}

function bindUI() {
  OperatorPin.init();
  AvatarLibrary.init({
    galleryOnly, onChoose: chooseSavedAvatar,
    onPrepare: image => convertAvatar(image, 'prepare'),
    onConvert: image => convertAvatar(image),
    authorizeDelete: () => OperatorPin.request('저장한 아바타 삭제'),
    isOtherDialogOpen: () => OperatorPin.isOpen(),
  });
  RealifyUI.init({
    galleryOnly, requestSettingsAccess: () => OperatorPin.request('AI 설정'),
    isOtherDialogOpen: () => OperatorPin.isOpen(),
    saveResult: (file, settings) => AvatarLibrary.saveAndShare(file, { source: 'generated', ...settings }),
  });
  $('#btn-admin-settings').addEventListener('click', () => MissionUI.openOperator());
  if (!galleryOnly && new URLSearchParams(location.search).get('operator') === '1') {
    history.replaceState(null, '', location.pathname);
    queueMicrotask(() => MissionUI.openOperator());
  }
  $('#btn-realify').addEventListener('click', () => { if (selectedImage) void convertAvatar(selectedImage); });
  for (const [selector, mode] of [['#btn-done', 'free'], ['#btn-quiz', 'quiz'], ['#btn-mission', 'mission']]) {
    $(selector).addEventListener('click', () => stagedImage ? chooseSavedAvatar(stagedImage, 'imported', mode) : goMotion(mode));
  }
  $('#btn-preview').addEventListener('click', () => stagedImage ? chooseSavedAvatar(stagedImage, 'imported', 'preview') : goPreview());
  $('#btn-preview-from-motion').addEventListener('click', goPreview);
  $('#btn-preview-camera').addEventListener('click', () => goMotion('free'));
  $('#btn-pe').addEventListener('click', () => goMotion('relay'));
  $('#btn-home-3').addEventListener('click', goStart);

  $('#btn-photo').addEventListener('click', takePhoto);
  $('#btn-video').addEventListener('click', toggleVideo);
  $('#btn-rec-avatar').addEventListener('click', () => {
    $('#video-choice').classList.add('hidden');
    startVideo('avatar');
  });
  $('#btn-rec-both').addEventListener('click', () => {
    $('#video-choice').classList.add('hidden');
    startVideo('both');
  });
  $('#btn-rec-cancel').addEventListener('click', () => {
    $('#video-choice').classList.add('hidden');
  });

  // 내 배경: 그대로 / 흐리게 / 아바타 배경
  for (const el of document.querySelectorAll('#cambg-tabs .chip')) {
    el.addEventListener('click', () => {
      CamBG.setMode(el.dataset.cambg);
      for (const c of document.querySelectorAll('#cambg-tabs .chip')) c.classList.toggle('active', c === el);
      if (el.dataset.cambg !== 'off' && !CamBG.isReady()) toast('배경 효과 준비 중이에요, 잠시만요');
    });
  }
  $('#btn-photo-close').addEventListener('click', () => {
    $('#photo-modal').classList.add('hidden');
    document.body.classList.remove('photo-taking'); // 미션·퀴즈 결과창 다시 보이기
    const v = $('#video-preview');
    v.pause();
    v.removeAttribute('src');
  });

  // Upload and conversion are separate. Picking a file never incurs an AI charge.
  let direct = false;
  $('#btn-upload').addEventListener('click', () => { direct = false; $('#vrm-file').click(); });
  $('#btn-upload-direct').addEventListener('click', () => { direct = true; $('#vrm-file').click(); });
  $('#vrm-file').addEventListener('change', async event => {
    const file = event.target.files?.[0], preview = direct;
    event.target.value = ''; direct = false;
    if (!file) return;
    resetIdleTimer();
    $('#loading').classList.remove('hidden');
    $('#loading-text').textContent = '아바타를 확인하고 있어요…';
    try {
      if (await Puppet.isImageFile(file)) {
        const mime = await validateImage(file);
        const image = file.type === mime ? file : new Blob([file], {type:mime});
        const bitmap = await createImageBitmap(image);
        const small = Math.max(bitmap.width, bitmap.height) < 200;
        bitmap.close();
        if (small) throw new Puppet.ImageAvatarError('small');
        showSelection(image, 'imported', true);
        $('#loading').classList.add('hidden');
        void AvatarLibrary.saveAndShare(image, {source:'imported'}).catch(() => toast('아바타가 저장되지 않았어요. 파일을 보관해 주세요.'));
        if (preview) await chooseSavedAvatar(image, 'imported', 'preview');
      } else {
        if (file.size > 50*1024*1024) throw {userMessage:'VRM 파일은 50MB 이하로 올려 주세요.'};
        if (galleryOnly) {
          Avatar.inspectVrmBuffer(await file.arrayBuffer(), file.name);
          showSelection(null, 'vrm');
        } else await activateVrm(file);
        void AvatarLibrary.saveAndShare(new Blob([file], {type:VRM_MIME}), {source:'vrm'}).catch(() => toast('3D 아바타를 저장하지 못했어요.'));
        if (preview) goPreview();
      }
    } catch (err) {
      alert(err.userMessage || '파일을 열 수 없어요. PNG·JPG·WebP 그림 또는 VRM 파일을 선택해 주세요.');
    } finally {
      $('#loading').classList.add('hidden');
      resetIdleTimer();
    }
  });

  // 무조작 감지
  for (const ev of ['pointerdown', 'keydown']) {
    window.addEventListener(ev, resetIdleTimer, { passive: true });
  }
}

function showSelection(image, source, staged = false) {
  const preview = $('#selected-avatar-preview');
  if (preview.src) URL.revokeObjectURL(preview.src);
  preview.removeAttribute('src');
  preview.hidden = !image;
  if (image) preview.src = URL.createObjectURL(image);
  selectedImage = image;
  stagedImage = staged ? image : null;
  customAvatar = true;
  $('#btn-realify').disabled = !image;
  if (galleryOnly) {
    $('#still-avatar').src = image ? preview.src : './character.png';
    $('.avatar-steps').dataset.step = image && source === 'imported' ? '2' : '1';
    $('#selected-avatar-status').textContent = source === 'vrm' ? '3D 아바타 선택 완료' : source === 'generated' ? '실사화 완료' : '그림 선택 완료 · 다음은 AI 실사화';
    return;
  }
  $('.avatar-steps').dataset.step = staged ? '2' : '3';
  $('#selected-avatar-status').textContent = staged ? '그림 선택 완료 · 다음은 AI 실사화'
    : source === 'vrm' ? '3D 아바타 준비 완료 · 바로 모션 인식'
    : source === 'generated' ? '실사화 완료 · 모션 인식 준비' : '그림 아바타 준비 완료';
  if (staged) $('#screen-start .sub').textContent = '실사화를 누르거나 원본으로 모션 인식을 시작하세요.';
}

async function activateVrm(file) {
  await Avatar.loadAvatarFromFile(file, r => {
    $('#loading-text').textContent = '3D 아바타를 불러오는 중… ' + Math.round(r * 100) + '%';
  });
  Puppet.deactivate();
  Motion.setAvatar(Avatar.state.vrm, Avatar.getSkeletonMeasures());
  $('#sample-badge').classList.add('hidden');
  Avatar.setFraming('start');
  showSelection(null, 'vrm');
  indicateAvatarReady(null, false);
}

async function convertAvatar(image, purpose = 'convert') {
  if (converting) return;
  converting = true;
  try {
    const result = await RealifyUI.convert(image, {purpose});
    if (result) await chooseSavedAvatar(result, result === image ? 'imported' : 'generated', purpose === 'prepare' ? 'preview' : 'free');
  } catch (error) {
    alert(error.userMessage || '아바타를 변환하지 못했어요. 다시 시도해 주세요.');
  } finally { converting = false; resetIdleTimer(); }
}

async function chooseSavedAvatar(image, source, destination = 'free') {
  if (galleryOnly) {
    showSelection(source === 'vrm' ? null : image, source);
    resetIdleTimer();
    return;
  }
  const loading = $('#loading'), loadingText = $('#loading-text');
  loading.classList.remove('hidden');
  loadingText.textContent = '아바타 움직임을 준비하는 중…';
  try {
    if (source === 'vrm') await activateVrm(image);
    else {
      const {mode, armsTouching} = await Puppet.activate(image, {allowCorrection:true, onStatus:t => { loadingText.textContent = t; }});
      $('#sample-badge').classList.add('hidden');
      showSelection(image, source);
      indicateAvatarReady(mode, armsTouching);
    }
    if (destination === 'preview') goPreview();
    else void goMotion(destination);
  } catch (error) {
    alert(error.userMessage || '저장한 아바타를 열지 못했어요. 다른 이미지를 선택해 주세요.');
  } finally { loading.classList.add('hidden'); resetIdleTimer(); }
}

function indicateAvatarReady(mode, armsTouching) {
  const explanation = mode === 'standee'
    ? (armsTouching ? '팔과 옷이 겹쳐 있어 원본을 유지하며 몸 전체만 움직여요. 자동 동작으로 확인해 보세요.' : '이 그림은 몸 전체가 함께 움직여요. 자동 동작으로 확인해 보세요.')
    : mode === 'upper' ? '팔과 몸통이 움직여요. 자동 동작 또는 카메라 따라 하기를 선택해 주세요.'
    : '아바타가 준비됐어요. 자동 동작 또는 카메라 따라 하기를 선택해 주세요.';
  $('#screen-start .sub').textContent = explanation;
  $('#btn-preview').classList.add('avatar-ready');
}

let toastTimer = null;
function toast(msg, ms = 2200) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

// ── 사진 찍기: 3초 카운트다운 → 아바타 화면만 캡처 → 표시 + PNG 저장 ──
async function takePhoto() {
  if (countdownBusy) return;
  countdownBusy = true;
  document.body.classList.add('photo-taking');
  const cd = $('#countdown');
  cd.classList.remove('hidden');
  for (const n of [3, 2, 1]) {
    cd.textContent = n;
    await wait(1000);
    if (current !== 'motion') { cd.classList.add('hidden'); countdownBusy = false; document.body.classList.remove('photo-taking'); return; }
  }
  cd.classList.add('hidden');

  const flash = $('#flash');
  flash.classList.remove('hidden');
  setTimeout(() => flash.classList.add('hidden'), 550);

  const dataUrl = Avatar.capturePhoto(getBackground(selectedBgId).paint);
  $('#photo-img').src = dataUrl;
  $('#photo-img').classList.remove('hidden');
  $('#video-preview').classList.add('hidden');
  $('#save-note').textContent = '사진이 저장되었어요 (다운로드 폴더)';
  $('#photo-modal').classList.remove('hidden');

  const a = document.createElement('a');
  const t = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  a.download = `avatar_${t.getFullYear()}${pad(t.getMonth() + 1)}${pad(t.getDate())}_${pad(t.getHours())}${pad(t.getMinutes())}${pad(t.getSeconds())}.png`;
  a.href = dataUrl;
  a.click();

  countdownBusy = false;
  resetIdleTimer();
}

function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

// ── 동영상 찍기: 아바타 화면만 녹화 (웹캠 미포함, 최대 30초) ──
let recorder = null;
let recTimer = null;
const VIDEO_MAX_SEC = 30;

let recCopyRaf = null;

function toggleVideo() {
  if (recorder) { stopVideo(); return; }
  if (previewActive) { startVideo('avatar'); return; }
  $('#video-choice').classList.remove('hidden'); // 아바타만 / 아바타+내 모습 선택
}

// mode: 'avatar' = 아바타만, 'both' = 왼쪽 아바타 + 오른쪽 내 모습
function startVideo(mode) {
  if (recorder) return;
  const src = Avatar.state.renderer.domElement;
  const cam = $('#cam');

  const rec = document.createElement('canvas');
  const h = src.height;
  rec.height = h;
  rec.width = mode === 'both' ? Math.round(h * 16 / 9) : Math.round(src.width * 0.5);
  const rctx = rec.getContext('2d');

  // 렌더 화면에서 아바타가 있는 위치 (가운데에서 왼쪽으로 밀려 있음)
  const bgPaint = getBackground(selectedBgId).paint;
  const copyFrame = () => {
    const avatarCx = (0.5 - (previewActive ? 0 : Avatar.MOTION_SHIFT)) * src.width;
    bgPaint(rctx, rec.width, rec.height);

    if (mode === 'both') {
      const half = Math.round(rec.width / 2);
      // 왼쪽: 아바타
      const sxA = Math.min(Math.max(0, Math.round(avatarCx - half / 2)), Math.max(0, src.width - half));
      rctx.drawImage(src, sxA, 0, half, h, 0, 0, half, h);
      // 오른쪽: 웹캠 (배경 효과가 켜져 있으면 합성 화면, 거울 모드)
      const camSrc = CamBG.getMode() !== 'off' && CamBG.isReady() ? $('#cam-view') : cam;
      const cw = camSrc.videoWidth || camSrc.width, ch2 = camSrc.videoHeight || camSrc.height;
      if (cw > 0 && ch2 > 0) {
        const targetAspect = half / h;
        let sw = ch2 * targetAspect, sh = ch2, sx = (cw - sw) / 2, sy = 0;
        if (sw > cw) {
          sw = cw; sh = cw / targetAspect;
          sx = 0; sy = (ch2 - sh) / 2;
        }
        rctx.save();
        rctx.translate(rec.width, 0);
        rctx.scale(-1, 1);
        rctx.drawImage(camSrc, sx, sy, sw, sh, 0, 0, half, h);
        rctx.restore();
      }
      // 가운데 구분선
      rctx.fillStyle = 'rgba(255,255,255,0.9)';
      rctx.fillRect(half - 3, 0, 6, h);
    } else {
      const cropW = rec.width;
      const sxA = Math.min(Math.max(0, Math.round(avatarCx - cropW / 2)), Math.max(0, src.width - cropW));
      rctx.drawImage(src, sxA, 0, cropW, h, 0, 0, cropW, h);
    }
    recCopyRaf = requestAnimationFrame(copyFrame);
  };
  copyFrame();

  const recStream = rec.captureStream(30);
  // MP4 우선, 미지원 브라우저에서만 webm으로 대체
  const candidates = [
    'video/mp4;codecs=avc1.42E01E',
    'video/mp4;codecs=avc1',
    'video/mp4',
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
  ];
  const mime = candidates.find((c) => MediaRecorder.isTypeSupported(c)) || 'video/webm';
  const isMp4 = mime.startsWith('video/mp4');
  const chunks = [];
  recorder = new MediaRecorder(recStream, { mimeType: mime, videoBitsPerSecond: 8_000_000 });
  recorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };
  recorder.onstop = () => {
    const blob = new Blob(chunks, { type: isMp4 ? 'video/mp4' : 'video/webm' });
    const url = URL.createObjectURL(blob);

    const a = document.createElement('a');
    const t = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const prefix = mode === 'both' ? 'avatar_with_me' : 'avatar_video';
    a.download = `${prefix}_${t.getFullYear()}${pad(t.getMonth() + 1)}${pad(t.getDate())}_${pad(t.getHours())}${pad(t.getMinutes())}${pad(t.getSeconds())}.${isMp4 ? 'mp4' : 'webm'}`;
    a.href = url;
    a.click();

    $('#photo-img').classList.add('hidden');
    const v = $('#video-preview');
    v.classList.remove('hidden');
    v.src = url;
    $('#save-note').textContent = isMp4
      ? '영상이 MP4로 저장되었어요 (다운로드 폴더)'
      : '영상이 저장되었어요 (다운로드 폴더, webm)';
    $('#photo-modal').classList.remove('hidden');
  };
  recorder.start(250);

  const btn = $('#btn-video');
  btn.classList.add('recording');
  const t0 = Date.now();
  recTimer = setInterval(() => {
    const sec = Math.floor((Date.now() - t0) / 1000);
    btn.textContent = `⏹ 저장하기 ${String(Math.floor(sec / 60))}:${String(sec % 60).padStart(2, '0')}`;
    if (sec >= VIDEO_MAX_SEC) stopVideo();
  }, 250);
  btn.textContent = '⏹ 저장하기 0:00';
  resetIdleTimer();
}

function cancelVideo() {
  if (!recorder) return;
  recorder.onstop = null; // 저장하지 않고 버림
  stopVideo();
}

function stopVideo() {
  if (!recorder) return;
  clearInterval(recTimer);
  recTimer = null;
  if (recCopyRaf) { cancelAnimationFrame(recCopyRaf); recCopyRaf = null; }
  try { recorder.stop(); } catch (e) {}
  recorder = null;
  const btn = $('#btn-video');
  btn.classList.remove('recording');
  btn.textContent = '🎥 영상 찍기';
  resetIdleTimer();
}

// ── 60초 무조작 시 처음으로 ──
function resetIdleTimer() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (converting || AvatarLibrary.isSaving() || document.querySelector('dialog[open]') || RelayUI.isActive() || MissionUI.isAdminOpen() || RealifyUI.isOpen() || OperatorPin.isOpen() || AvatarLibrary.isOpen()) { resetIdleTimer(); return; } // 릴레이 교대 대기·열린 설정 중에는 수업 진행을 유지
    // 관람객이 불러온 아바타는 그 사람 체험 동안만 — 다음 관람객은 부스 기본 캐릭터로 (사진 개인정보 보호)
    if (customAvatar && !recorder && !countdownBusy) {
      if (!$('#loading').classList.contains('hidden')) { resetIdleTimer(); return; } // 불러오는 중이면 기다림
      location.reload(); return;
    }
    if (current !== 'start') {
      $('#photo-modal').classList.add('hidden');
      goStart();
    } else {
      resetIdleTimer();
    }
  }, IDLE_RESET_MS);
}

boot();

