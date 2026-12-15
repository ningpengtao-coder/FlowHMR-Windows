import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { after, test } from 'node:test';

const three = new URL('../tools/web/static/vendor/three/three.module.min.js', import.meta.url).href;
const hooks = registerHooks({
  resolve(specifier, context, next) {
    return specifier === 'three' ? { url: three, shortCircuit: true } : next(specifier, context);
  },
});
after(() => hooks.deregister());
const { makeVmd } = await import('../tools/web/static/js/motion-export.js');

function motionFixture() {
  const rest = [
    [0,1,0], [-.1,.92,0], [.1,.92,0], [0,1.13,0], [-.11,.5,.02], [.11,.5,.02],
    [0,1.25,0], [-.11,.09,0], [.11,.09,0], [0,1.4,0], [-.11,.04,.12], [.11,.04,.12],
    [0,1.53,0], [-.1,1.44,0], [.1,1.44,0], [0,1.65,0], [-.22,1.43,0], [.22,1.43,0],
    [-.51,1.43,0], [.51,1.43,0], [-.76,1.43,0], [.76,1.43,0],
  ];
  for (const sign of [-1,1]) for (let digit=0;digit<5;digit++) for (let segment=0;segment<3;segment++) {
    rest.push([(0.82 + .025 * segment) * sign, 1.44, (.02 * digit) - .04]);
  }
  const points = Float32Array.from(rest.flat());
  const frames = 5, joints = new Float32Array(frames * 156), quaternions = new Float32Array(frames * 208);
  for (let frame=0;frame<frames;frame++) joints.set(points, frame * 156);
  for (let i=3;i<quaternions.length;i+=4) quaternions[i] = 1;
  const parents = [-1,0,0,0,1,2,3,4,5,6,7,8,9,9,9,12,13,14,16,17,18,19];
  for (const wrist of [20,21]) for (let digit=0;digit<5;digit++) {
    parents.push(wrist, parents.length, parents.length+1);
  }
  return { frames, parents, rest:points, joints, quaternions, restFloor:0, floor:0 };
}

async function paired(start, visible, placements) {
  const actor = {
    motion:motionFixture(), fps:30, start, cameraStart:1198,
    sceneTrack:{ yaw:0, offset:[0,0,0], visible_ranges:visible, placements },
  };
  const { files, cameraTransform } = await makeVmd([actor], 'take', false,
    new AbortController().signal, { withCamera:true });
  assert.equal(cameraTransform.start_frame, 1198);
  assert.equal(cameraTransform.frame_translations.length, 5);
  const bytes = files[0].bytes;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(50, true);
  assert.ok(count > 0);
  const frames = new Set(), positions = [];
  for (let i=0;i<count;i++) {
    const offset = 54 + i * 111 + 15;
    frames.add(view.getUint32(offset, true));
    positions.push(view.getFloat32(offset + 4, true));
  }
  assert.deepEqual([...frames], [0,1,2,3,4].map(f => start + f));
  let cursor = 54 + count * 111 + 16;
  const keyCount = view.getUint32(cursor, true);
  cursor += 4;
  const display = {};
  for (let i=0;i<keyCount;i++) {
    display[view.getUint32(cursor, true)] = view.getUint8(cursor + 4) === 1;
    cursor += 9 + 21 * view.getUint32(cursor + 5, true);
  }
  assert.equal(cursor, bytes.length);
  return { display, positions, cameraTransform };
}

test('optimization changes only the VMD bone keys, even with a paired camera', async t => {
  const actor = { id:'example', motion:motionFixture(), fps:30, start:0, cameraStart:1198,
    sceneTrack:{ yaw:0, offset:[0,0,0] } };
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/api/jobs/example/reduced-keyframes');
    assert.equal(options.method, 'POST');
    assert.equal(options.body, '{}');
    return Response.json({ available:true, root_keyframes:[0,4],
      bone_keyframes:Array.from({length:52}, () => [0,4]) });
  });
  async function exportTake(optimize) {
    const { files, cameraTransform } = await makeVmd([actor], 'take', false,
      new AbortController().signal, { withCamera:true, optimize });
    const bytes = files[0].bytes;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const count = view.getUint32(50, true);
    const frames = new Set(Array.from({length:count}, (_, i) => view.getUint32(54 + 111*i + 15, true)));
    return { bytes, count, frames:[...frames], cameraTransform };
  }
  const dense = await exportTake(false);
  assert.equal(fetch.mock.callCount(), 0);
  const sparse = await exportTake(true);
  assert.deepEqual(dense.frames, [0,1,2,3,4]);
  assert.deepEqual(sparse.frames, [0,4]);
  assert.equal(sparse.count * 5, dense.count * 2);
  assert.deepEqual(sparse.cameraTransform, dense.cameraTransform);
  assert.deepEqual((await exportTake(false)).bytes, dense.bytes);
  assert.equal(fetch.mock.callCount(), 1);
  actor.sceneTrack.placements = [
    { start:1198, yaw:0, offset:[0,0,0] },
    { start:1200, yaw:0, offset:[.5,0,0] },
  ];
  assert.deepEqual((await exportTake(true)).frames, [0,1,2,4]);
});

test('paired VMD clips visibility to the actor, including gaps and fully hidden crops', async () => {
  const ranges = [[20,40],[1197,1200],[1201,1207],[1300,1320]];
  const one = await paired(0, ranges);
  assert.deepEqual(one.display, {0:true,1:true,2:false,3:true});
  const scene = await paired(1198, ranges);
  assert.deepEqual(scene.display, {0:false,1197:false,1198:true,1199:true,1200:false,1201:true});
  assert.deepEqual((await paired(0, [[400,600]])).display, {0:false});
  assert.deepEqual((await paired(0, [[1200,1203],[1198,1200]])).display, {0:true});
  assert.deepEqual((await paired(0)).display, {0:true});
});

test('cropping does not shift placement changes relative to camera samples', async () => {
  const placements = [
    { start:1198, yaw:0, offset:[0,0,0] },
    { start:1200, yaw:0, offset:[.5,0,0] },
  ];
  const one = await paired(0, undefined, placements);
  const scene = await paired(1198, undefined, placements);
  const fixed = await paired(1198, undefined, placements.slice(0, 1));
  assert.ok(scene.positions.some((x, i) => x !== fixed.positions[i]));
  assert.ok(one.positions.every((x, i) => x === scene.positions[i]));
  assert.deepEqual(one.cameraTransform, scene.cameraTransform);
});
