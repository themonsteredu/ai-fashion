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
