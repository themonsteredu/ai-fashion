import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { Bone, Quaternion } from '../lib/three.module.min.js';
import { movementPose } from './fixtures/movement-poses.mjs';

registerHooks({ resolve(id, context, next) {
  return next(id === 'three' ? new URL('../lib/three.module.min.js', import.meta.url).href : id, context);
} });
const { createMotionSession } = await import('../js/motion.js');

function cropped(pose, mode) {
  const frame = movementPose(pose);
  for (let i = mode === 'knees-down' ? 25 : 23; i < 33; i++) {
    if (mode === 'missing' || mode === 'knees-down') {
      delete frame.image[i];
      delete frame.world[i];
    } else {
      // Unseen hips may still have confident projections outside the video.
      frame.image[i].x += .25;
      if (mode === 'offscreen') frame.image[i].y += .65;
      else frame.image[i].visibility = frame.world[i].visibility = .1;
    }
  }
  return frame;
}

for (const mode of ['missing', 'knees-down', 'offscreen', 'low-confidence']) {
  test('upper-body tracking and full-body recovery with incomplete legs (' + mode + ')', () => {
    const driver = createMotionSession();
    const bones = {};
    const bone = name => bones[name] ??= new Bone();
    const rig = { humanoid: { getNormalizedBoneNode: bone } };
    bone('hips').position.y = .8;
    const rest = bone('hips').position.clone();
    driver.setAvatar(rig);
    let now = 1000;
    const run = (frame, count = 65) => {
      for (let i = 0; i < count; i++) {
        driver.feedPose(frame, now += 1000 / 30);
        driver.applyToVRM(rig, 1 / 30);
      }
    };
    run(cropped('stand', mode));
    assert.equal(driver.getStatus(), 'ok');
    const arm = bone('rightUpperArm').quaternion;
    const down = arm.clone();
    run(cropped('raise-arm', mode));
    const snap = driver.getPoseSnapshot();
    assert.ok(snap.present && !snap.fullBody);
    assert.ok(!snap.vis.L_ANK && !snap.vis.R_ANK);
    assert.ok(arm.angleTo(down) > 1, 'visible arm must move');
    assert.ok(bone('hips').position.distanceTo(rest) < .01, 'hidden hips must not shift the avatar');
    const leg = bone('rightUpperLeg').quaternion;
    assert.ok(leg.angleTo(new Quaternion()) < .01);

    run(movementPose('raise-arm'), 10);
    assert.ok(arm.angleTo(down) > 1, 'body calibration must not drop the arm');
    run(movementPose('stand'));
    assert.ok(driver.getPoseSnapshot().fullBody);
    run(movementPose('raise-leg'));
    assert.ok(leg.angleTo(new Quaternion()) > .5, 'visible leg must resume moving');
    // Lose the right eye and wrist. The visible left arm must still drive the mirrored rig.
    const partial = cropped('raise-arm', mode);
    for (const points of [partial.world, partial.image]) {
      delete points[5];
      delete points[16];
    }
    run(partial);
    assert.equal(driver.getHeadHint(), null);
    assert.ok(arm.angleTo(down) > 1, 'other arm must remain independent');
    assert.ok(leg.angleTo(new Quaternion()) < .01, 'cropping again releases the leg');
    for (const points of [partial.world, partial.image]) {
      delete points[11];
      delete points[12];
    }
    run(partial);
    assert.equal(driver.getPoseSnapshot().present, false);
    assert.equal(driver.getStatus(), 'noperson');
    assert.ok(arm.angleTo(down) < .3, 'lost shoulders release the raised arm');
  });
}

test('free motion keeps a seated or partially hidden person upright until both legs return', (t) => {
  let now = 10000;
  t.mock.method(performance, 'now', () => now);
  const driver = createMotionSession({ closeUp: true });
  const bones = {};
  const bone = name => bones[name] ??= new Bone();
  const rig = { humanoid: { getNormalizedBoneNode: bone } };
  bone('hips').position.y = .8;
  driver.setAvatar(rig);
  function run(frame, n) {
    for (let i = 0; i < n; i++) {
      driver.feedPose(frame, now += 1000 / 30);
      driver.applyToVRM(rig, 1 / 30);
    }
  }
  const stand = movementPose('stand'), raised = movementPose('raise-leg');
  run(stand, 65);
  assert.ok(driver.getPoseSnapshot().fullBody);
  const down = bone('rightUpperArm').quaternion.clone();
  const partial = movementPose('raise-arm');
  partial.image[28].visibility = .12; // World estimate still reports full confidence.
  const seated = movementPose('raise-arm');
  for (const i of [25, 26]) seated.image[i].y = .61;
  for (const i of [27, 28]) seated.image[i].y = .57;
  const inverted = movementPose('raise-arm');
  for (const i of [27, 28]) inverted.image[i].y = .38;
  for (const frame of [partial, seated, inverted]) {
    run(frame, 30);
    assert.equal(driver.getStatus(), 'ok');
    assert.equal(driver.getPoseSnapshot().fullBody, false);
    assert.ok(bone('rightUpperArm').quaternion.angleTo(down) > 1);
    assert.ok(Math.abs(bone('hips').position.y - .8) < .01);
    for (const name of ['leftUpperLeg', 'rightUpperLeg', 'leftLowerLeg', 'rightLowerLeg']) {
      assert.ok(bone(name).quaternion.angleTo(new Quaternion()) < .01);
    }
    run(raised, 3);
    assert.equal(driver.getPoseSnapshot().fullBody, false, 'ignore a brief false leg detection');
  }
  run(null, 1);
  run(raised, 2);
  assert.equal(driver.getPoseSnapshot().fullBody, false, 'a tracking loss breaks the streak');
  run(stand, 15);
  run(raised, 40);
  assert.ok(driver.getPoseSnapshot().fullBody);
  assert.ok(bone('rightUpperLeg').quaternion.angleTo(new Quaternion()) > .5);
  run(movementPose('crouch'), 45);
  assert.ok(bone('hips').position.y < .72);
});

test('only free motion can reach toward a visible wrist without a visible elbow', (t) => {
  let now = 10000;
  t.mock.method(performance, 'now', () => now);
  for (const closeUp of [false, true]) {
    const driver = createMotionSession({ closeUp });
    const bones = {};
    const bone = name => bones[name] ??= new Bone();
    const rig = { humanoid: { getNormalizedBoneNode: bone } };
    driver.setAvatar(rig);
    const frame = cropped('stand', 'missing');
    for (const i of [13, 14, 15, 16]) frame.image[i].y = 1.2;
    const run = () => {
      for (let i = 0; i < 24; i++) {
        driver.feedPose(frame, now += 1000 / 30);
        driver.applyToVRM(rig, 1 / 30);
      }
    };
    run();
    const right = bone('rightUpperArm').quaternion;
    const left = bone('leftUpperArm').quaternion;
    const down = right.clone(), other = left.clone();
    frame.image[15].y = .18;
    run();
    assert.equal(driver.getStatus(), 'ok');
    assert.equal(driver.getPoseSnapshot().pts.L_EL, undefined);
    assert.equal(driver.getPoseOverlay()[13].visibility, 0);
    assert.equal(right.angleTo(down) > 1, closeUp);
    assert.ok(left.angleTo(other) < .01);
    frame.image[15].y = 1.2;
    run();
    assert.ok(right.angleTo(down) < .05);
    // Both pose wrists are gone. Only the separate hand detector sees a hand.
    const hand = Array.from({length:21}, (_, i) => ({x:.62, y:.2 - i*.002, z:0}));
    frame.hands = {landmarks:[hand], worldLandmarks:[hand]};
    run();
    assert.equal(right.angleTo(down) > 1, closeUp);
    assert.ok(left.angleTo(other) < .01);
    assert.equal(driver.getPoseSnapshot().pts.L_WR, undefined);
    delete frame.hands;
    run();
    assert.ok(right.angleTo(down) < .05);
  }
});

test('close-up head tilt survives missing ears while the eyes are visible', () => {
  const driver = createMotionSession({ closeUp: true });
  const bones = {};
  const bone = name => bones[name] ??= new Bone();
  const rig = { humanoid: { getNormalizedBoneNode: bone } };
  driver.setAvatar(rig);
  const frame = cropped('stand', 'missing');
  for (const i of [7, 8]) delete frame.image[i];
  Object.assign(frame.image[2], {x: .54, y: .18});
  Object.assign(frame.image[5], {x: .46, y: .23});
  for (let i = 0; i < 20; i++) {
    driver.feedPose(frame, 1000 + i * 33);
    driver.applyToVRM(rig, 1 / 30);
  }
  assert.ok(Math.abs(bone('head').rotation.z) > .2);
  assert.equal(driver.getPoseSnapshot().pts.L_EAR, undefined);
});
