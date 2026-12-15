import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, test } from "node:test";
import { Bone, Group } from "../tools/web/static/vendor/three/three.module.min.js";

const base = new URL("../tools/web/static/", import.meta.url);
const three = new URL("vendor/three/three.module.min.js", base).href;
// Isolate the exporter's time sampling from the retarget solver and model files.
const stub = `export function createFbxCharacterRetarget(root) {
  return { sourceToTarget: [0], apply(frame) {
    root.children[0].position.x = frame;
    root.children[0].rotation.z = frame * .2;
    return true;
  } };
}`;
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "three") return { url: three, shortCircuit: true };
    if (specifier === "./fbx-character-retarget.js") {
      return { url: "data:text/javascript," + encodeURIComponent(stub), shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { bakeRetargetGlb } = await import(new URL("js/retarget-export.js", base));
const { GLTFExporter } = await import(new URL("vendor/three/vrm/GLTFExporter.js", base));
after(() => hooks.deregister());

test("VRM reduction samples humanoid joints even when the loader uses an ordinary transform", async () => {
  const { bakeTargetMotion } = await import(new URL("js/target-keyframes.js", base));
  const mesh = new Group().add(new Group());
  const asset = {
    kind: "vrm", clone: () => mesh.clone(),
    getRig: root => ({ bones: root.children }), releaseClone() {},
  };
  const baked = await bakeTargetMotion({ asset, mesh, motion: { frames: 4 } });
  try {
    assert.equal(baked.nodes[1], mesh.children[0]);
    assert.equal(baked.sourceNodes[0], 1);
    assert.equal(baked.positions[1][9], 3);
    assert.equal(mesh.children[0].position.x, 0);
  } finally {
    baked.dispose();
  }
});

for (const sparse of [false, true]) {
  test(`retarget GLB supplies matching frame times for ${sparse ? "sparse" : "dense"} tracks`, async t => {
    const root = new Group(), finger = new Bone();
    root.add(finger);
    const asset = { kind: "fbx", clone: () => root, getRig: () => ({ bones: [finger] }), releaseClone() {} };
    const cache = { nodes: [root, finger], framesByNode: [[0, 3], [0, 2, 3]] };
    let checked = false;
    t.mock.method(GLTFExporter.prototype, "parseAsync", async (_, { animations }) => {
      const tracks = animations[0].tracks.filter(track => track.name.startsWith(finger.uuid + "."));
      assert.equal(tracks.length, 2);
      const staticTracks = animations[0].tracks.filter(track => track.name.startsWith(root.uuid + "."));
      assert.equal(staticTracks.length, 2);
      for (const track of staticTracks) {
        assert.deepEqual(track.times, Float32Array.from(sparse ? [0, 3] : [0, 1, 2, 3], frame => frame / 30));
      }
      const frames = sparse ? [0, 2, 3] : [0, 1, 2, 3];
      for (const track of tracks) {
        assert.deepEqual(track.times, Float32Array.from(frames, frame => frame / 30));
        assert.equal(track.values.length, frames.length * track.getValueSize());
      }
      const position = tracks.find(track => track.name.endsWith(".position"));
      assert.deepEqual(frames.map((_, i) => position.values[i * 3]), frames);
      checked = true;
      return new ArrayBuffer(0);
    });
    await bakeRetargetGlb([{
      asset, motion: { frames: 4 }, start: 0, frames: 4, fps: 30, offset: [0, 0, 0], yaw: 0,
      keyframeCache: sparse ? cache : null,
    }], "test");
    assert.ok(checked);
  });
}
