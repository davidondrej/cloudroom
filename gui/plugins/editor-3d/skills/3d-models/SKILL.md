---
name: 3d-models
description: Make or change 3D models that open in the 3D Editor beside the chat. Use for 3D assets, game models, product shots, `.glb` files, or a message with a 3D part the user clicked.
---

# 3D models

The user opens `.glb` files in the right panel.
There they click a part and ask you to change it.
They can also edit the file themselves.

## Rules

- Save models as `.glb`.
- Y is up. One unit is one meter.
- Give every part a clear name, like `Left arm`. The user picks parts by name.
- Keep parts separate. Never merge a model into one mesh.
- Nest parts that move together, like a hand inside its arm.
- Don't use Draco or KTX2 compression. The panel can't open it yet.
- Link the file in your reply. One click opens it: `[robot.glb](/absolute/path/robot.glb)`.
- The panel shows the new version when your turn ends.

## Make a model

Blender isn't needed. Work in a scratch folder, not the user's project.
Run `npm i three`, then a script like this:

```js
import { writeFile } from "node:fs/promises";
import * as THREE from "three";
import { GLTFExporter } from "three/addons/exporters/GLTFExporter.js";

// The exporter expects a browser's FileReader.
globalThis.FileReader = class {
  async readAsArrayBuffer(blob) {
    this.result = await blob.arrayBuffer();
    this.onloadend();
  }
};

const scene = new THREE.Scene();
const arm = new THREE.Mesh(
  new THREE.CapsuleGeometry(0.1, 0.6, 8, 32),
  new THREE.MeshStandardMaterial({
    color: "#ff6a1f",
    metalness: 0.1,
    roughness: 0.4,
  }),
);
arm.name = "Left arm";
arm.position.set(0.5, 1, 0);
scene.add(arm);

const glb = await new GLTFExporter().parseAsync(scene, { binary: true });
await writeFile("robot.glb", Buffer.from(glb));
```

For a polished look, use `RoundedBoxGeometry` from `three/addons/geometries/RoundedBoxGeometry.js`.
Curved shapes need 32 or more segments.
If Blender is installed, its Python API can export `.glb` too.

## Change a model

Change the file itself. The user may have edited it in the panel.
Running your old script again would erase those edits.
Run `npm i @gltf-transform/core @gltf-transform/extensions`, then:

```js
import { NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";

const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
const model = await io.read("robot.glb");
const arm = model
  .getRoot()
  .listNodes()
  .find((node) => node.getName() === "Left arm");
arm.setScale([1, 1.3, 1]);
const shape = arm.getMesh().listPrimitives()[0];
const paint = shape.getMaterial().clone(); // Parts can share a material.
paint.setBaseColorFactor([1, 0.1, 0.1, 1]);
shape.setMaterial(paint);
await io.write("robot.glb", model);
```

A part called `Unnamed 3` has no name in the file. Find it by its size and center.
