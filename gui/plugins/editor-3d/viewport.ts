// The 3D scene behind the panel: shows a model and lets you pick, move and
// paint its parts. React only reads `getState()`.
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { TransformControls } from "three/addons/controls/TransformControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { mergeVertices } from "three/addons/utils/BufferGeometryUtils.js";
import { clone as cloneWithBones } from "three/addons/utils/SkeletonUtils.js";
import {
  emptyModel,
  isIntact,
  isMesh,
  paint,
  readModel,
  writeGlb,
  type Model,
} from "./glb.js";

export type Tool = "translate" | "rotate" | "scale";
export type Vec3 = [number, number, number];

export interface Look {
  color: string;
  metalness: number;
  roughness: number;
}

export interface Part {
  id: number;
  name: string;
  depth: number;
}

export interface SelectedPart extends Part {
  /** Null for a group: painting it would flatten all its parts to one color. */
  look: Look | null;
  size: Vec3;
  center: Vec3;
  /** False for half of a skeleton. Taking it away would break the rest of the model. */
  canDetach: boolean;
}

export interface ViewState {
  /** A model is on screen. */
  isReady: boolean;
  parts: Part[];
  selected: SelectedPart | null;
  tool: Tool;
  triangles: number;
  dirty: boolean;
  canUndo: boolean;
  canRedo: boolean;
  animated: boolean;
  playing: boolean;
  isLossy: boolean;
}

export const SHAPES = {
  Cube: () => new THREE.BoxGeometry(1, 1, 1),
  Sphere: () => new THREE.SphereGeometry(0.5, 48, 32),
  Cylinder: () => new THREE.CylinderGeometry(0.5, 0.5, 1, 48),
  Cone: () => new THREE.ConeGeometry(0.5, 1, 48),
  Ring: () => new THREE.TorusGeometry(0.4, 0.1, 24, 64).rotateX(Math.PI / 2),
} satisfies Record<string, () => THREE.BufferGeometry>;
export type Shape = keyof typeof SHAPES;

interface Step {
  undo(): void;
  redo(): void;
  /** Steps with the same key in quick succession, like dragging a slider, become one. */
  key?: string;
  at?: number;
}

const MERGE_MS = 800;
const OUTLINE_MAX_VERTICES = 150_000;

const nameOf = (object: THREE.Object3D): string =>
  // GLTFLoader turns "Left arm" into "Left_arm" and keeps the real name here.
  (object.userData.name as string | undefined) || object.name;

/** Any CSS color, `oklch()` included, as the browser paints it. */
function cssColor(value: string): THREE.Color {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d")!;
  context.fillStyle = value;
  context.fillRect(0, 0, 1, 1);
  const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
  return new THREE.Color(`rgb(${r},${g},${b})`);
}

export class Viewport {
  /** Exists only while a tab shows the scene. All the rest is plain data that outlives the tab. */
  private renderer: THREE.WebGLRenderer | null = null;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(32, 1, 0.01, 1000);
  private readonly orbit = new OrbitControls(this.camera);
  private readonly gizmo = new TransformControls(this.camera);
  private readonly helpers = new THREE.Group();
  private readonly sun = new THREE.DirectionalLight("#ffffff", 1.6);
  /** The gizmo moves this, at the middle of the part. Many files keep every part's own origin at 0,0,0. */
  private readonly pivot = new THREE.Object3D();
  private readonly resize = new ResizeObserver(() => this.fit());
  private readonly outline: THREE.ShaderMaterial;
  private readonly listeners = new Set<() => void>();

  private model: Model = emptyModel();
  private isReady = false;
  private mixer: THREE.AnimationMixer | null = null;
  private selected: THREE.Object3D | null = null;
  private outlines: THREE.Object3D[] = [];
  private steps: Step[] = [];
  private position = 0;
  /** The newest step in the file on disk, and in the last export. */
  private saved: Step | undefined;
  private exported: Step | undefined;
  private playing = false;
  private recording = false;
  private radius = 1;
  private floor = 0;
  private frame = 0;
  private lastFrame = 0;
  private state: ViewState;

  constructor() {
    this.scene.environmentIntensity = 0.75;
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.radius = 5;
    this.scene.add(
      this.model.root,
      this.helpers,
      this.pivot,
      this.sun,
      this.sun.target,
    );

    this.outline = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      uniforms: {
        color: { value: new THREE.Color("#c6f135") },
        size: { value: new THREE.Vector2(1, 1) },
      },
      vertexShader: `uniform vec2 size;
        void main() {
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          vec2 push = (projectionMatrix * vec4(normalize(normalMatrix * normal), 0.0)).xy;
          gl_Position.xy += normalize(push + 1e-6) * 5.0 / size * gl_Position.w;
        }`,
      fragmentShader: `uniform vec3 color;
        void main() { gl_FragColor = vec4(color, 1.0); }`,
      toneMapped: false,
    });

    this.orbit.enableDamping = true;
    this.orbit.addEventListener("change", this.invalidate);

    this.gizmo.setSize(0.75);
    this.gizmo.setSpace("local");
    this.scene.add(this.gizmo.getHelper());
    this.gizmo.addEventListener("change", this.invalidate);
    this.listenToGizmo();
    this.state = this.readState();
  }

  /** Shows the scene in `container`. */
  attach(container: HTMLElement): void {
    this.renderer ??= this.createRenderer();
    container.append(this.renderer.domElement);
    this.resize.disconnect();
    this.resize.observe(container);
    const lime = getComputedStyle(container).getPropertyValue("--primary");
    if (lime) this.outline.uniforms.color!.value = cssColor(lime);
  }

  /** Gives the graphics memory back. Edits, undo steps and the camera stay. */
  detach(): void {
    this.setPlaying(false);
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.resize.disconnect();
    this.orbit.disconnect();
    this.gizmo.disconnect();
    this.release(this.scene);
    this.sun.dispose();
    this.scene.environment?.dispose();
    this.renderer?.dispose();
    // Browsers keep only about 16 WebGL views alive, so give this one back now.
    this.renderer?.forceContextLoss();
    this.renderer?.domElement.remove();
    this.renderer = null;
  }

  private createRenderer(): THREE.WebGLRenderer {
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.toneMapping = THREE.NeutralToneMapping;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    const pmrem = new THREE.PMREMGenerator(renderer);
    const { texture } = pmrem.fromScene(new RoomEnvironment(), 0.03);
    this.scene.environment = texture;
    pmrem.dispose();
    const canvas = renderer.domElement;
    canvas.style.cssText =
      "display:block;width:100%;height:100%;object-fit:contain";
    this.orbit.connect(canvas);
    this.gizmo.connect(canvas);
    this.listenToClicks(canvas);
    return renderer;
  }

  // --- What React reads ---

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  getState = (): ViewState => this.state;

  private readState(): ViewState {
    const parts: Part[] = [];
    let triangles = 0;
    const visit = (object: THREE.Object3D, depth: number) => {
      const isPart = this.model.parts.has(object);
      if (isPart)
        parts.push({
          id: object.id,
          name: nameOf(object) || `Unnamed ${parts.length + 1}`,
          depth,
        });
      if (isMesh(object)) {
        const { index, attributes } = object.geometry;
        triangles += (index?.count ?? attributes.position?.count ?? 0) / 3;
      }
      for (const child of object.children)
        visit(child, isPart ? depth + 1 : depth);
    };
    visit(this.model.root, 0);

    const part = parts.find(({ id }) => id === this.selected?.id);
    let selected: SelectedPart | null = null;
    if (part && this.selected) {
      const box = new THREE.Box3().setFromObject(this.selected);
      const material = this.ownMeshes(this.selected).flatMap(
        (mesh) => mesh.material,
      )[0];
      selected = {
        ...part,
        size: box.isEmpty()
          ? [0, 0, 0]
          : box.getSize(new THREE.Vector3()).toArray(),
        center: box.isEmpty()
          ? [0, 0, 0]
          : box.getCenter(new THREE.Vector3()).toArray(),
        look:
          material instanceof THREE.MeshStandardMaterial
            ? {
                color: `#${material.color.getHexString()}`,
                metalness: material.metalness,
                roughness: material.roughness,
              }
            : null,
        canDetach: !this.splitsRig(this.selected),
      };
    }
    return {
      isReady: this.isReady,
      parts,
      selected,
      triangles: Math.round(triangles),
      tool: this.gizmo.mode as Tool,
      dirty: this.steps[this.position - 1] !== this.saved,
      canUndo: this.position > 0,
      canRedo: this.position < this.steps.length,
      animated: this.model.clips.length > 0,
      playing: this.playing,
      isLossy: this.model.isLossy,
    };
  }

  private changed(): void {
    this.state = this.readState();
    for (const listener of this.listeners) listener();
    this.invalidate();
  }

  // --- Loading and saving ---

  /**
   * Shows another version of the model. The camera stays where it is, except the first time.
   * False when that would drop unsaved edits, unless `force` allows it.
   */
  async load(
    bytes: ArrayBuffer,
    extension: string,
    force: boolean,
  ): Promise<boolean> {
    const model = await readModel(bytes, extension);
    // Asked only now: the user may have edited while the file was read.
    if ((this.state.dirty || this.gizmo.dragging) && !force) return false;
    const isFirst = !this.isReady;
    const name = this.selected && nameOf(this.selected);
    this.select(null);
    this.setPlaying(false);
    this.release(this.model.root);
    this.scene.remove(this.model.root);
    this.scene.add(model.root);
    model.root.traverse((object) => {
      object.castShadow = object.receiveShadow = isMesh(object);
    });
    this.model = model;
    this.isReady = true;
    this.mixer =
      model.clips.length > 0 ? new THREE.AnimationMixer(model.root) : null;
    this.steps = [];
    this.position = 0;
    this.saved = undefined;
    this.measure();
    if (isFirst) this.frameModel();
    this.select(
      [...model.parts].find((part) => name && nameOf(part) === name) ?? null,
    );
    this.changed();
    return true;
  }

  /** The model as a .glb. `checked` refuses one that lost something on the way. */
  async exportGlb(checked: boolean): Promise<ArrayBuffer> {
    this.setPlaying(false);
    this.exported = this.steps[this.position - 1];
    const glb = await writeGlb(this.model);
    if (checked && !(await isIntact(glb, this.model)))
      throw new Error(
        "Not saved: the new file would miss something from this model. Your file is unchanged.",
      );
    return glb;
  }

  /** The last export is on disk. Edits made since then still count as unsaved. */
  markSaved(): void {
    this.saved = this.exported;
    this.changed();
  }

  // --- Editing ---

  setTool(tool: Tool): void {
    this.gizmo.setMode(tool);
    this.changed();
  }

  selectById(id: number | null): void {
    this.select([...this.model.parts].find((part) => part.id === id) ?? null);
    this.changed();
  }

  setLook(patch: Partial<Look>): void {
    const part = this.selected;
    if (!part) return;
    const meshes = this.ownMeshes(part);
    const before = meshes.map((mesh) => mesh.material);
    // New materials, because parts often share one.
    const after = before.map((material) => {
      const next = [material].flat().map((old) => {
        const copy = old.clone() as THREE.MeshStandardMaterial;
        if (patch.color !== undefined) copy.color.set(patch.color);
        if (patch.metalness !== undefined) copy.metalness = patch.metalness;
        if (patch.roughness !== undefined) copy.roughness = patch.roughness;
        return copy;
      });
      return Array.isArray(material) ? next : next[0]!;
    });
    const wear = (materials: typeof before) => () =>
      meshes.forEach((mesh, index) => (mesh.material = materials[index]!));
    this.run({
      redo: wear(after),
      undo: wear(before),
      key: `look:${part.id}:${Object.keys(patch).join()}`,
    });
  }

  addShape(shape: Shape): void {
    const mesh = new THREE.Mesh(SHAPES[shape](), paint());
    const size = this.radius * 0.4;
    mesh.scale.setScalar(size);
    mesh.position.set(
      this.orbit.target.x + this.radius * 0.9,
      this.floor + size / 2,
      this.orbit.target.z,
    );
    mesh.name = this.freeName(shape);
    mesh.castShadow = mesh.receiveShadow = true;
    this.insert(mesh, this.model.root, [mesh]);
  }

  duplicate(): void {
    const part = this.selected;
    if (!part?.parent || this.splitsRig(part)) return;
    const copy = cloneWithBones(part);
    const copies: THREE.Object3D[] = [];
    const pair = (from: THREE.Object3D, to: THREE.Object3D) => {
      if (this.model.parts.has(from)) copies.push(to);
      from.children.forEach((child, index) => pair(child, to.children[index]!));
    };
    pair(part, copy);
    copy.name = copy.userData.name = this.freeName(nameOf(part) || "Part");
    copy.position.x += this.radius * 0.25;
    this.insert(copy, part.parent, copies);
  }

  remove(): void {
    const part = this.selected;
    const parent = part?.parent;
    if (!part || !parent || this.splitsRig(part)) return;
    this.run({
      redo: () => {
        this.select(null);
        parent.remove(part);
      },
      undo: () => {
        parent.add(part);
        this.select(part);
      },
    });
  }

  /** Undoes the last step (-1), or redoes the next one (1). */
  travel(by: -1 | 1): void {
    const step = this.steps[by < 0 ? this.position - 1 : this.position];
    if (!step) return;
    this.setPlaying(false);
    if (by < 0) step.undo();
    else step.redo();
    this.position += by;
    this.refreshSelection();
  }

  setPlaying(playing: boolean): void {
    if (!this.mixer || playing === this.playing) return;
    this.playing = playing;
    if (playing) {
      this.select(null);
      for (const clip of this.model.clips) this.mixer.clipAction(clip).play();
    } else this.mixer.stopAllAction(); // Back to the pose the file was made in.
    this.changed();
  }

  /** One turn around the model as a square video, ready to post. */
  async recordSpin(seconds = 6, size = 1080): Promise<Blob> {
    const renderer = this.renderer!;
    const canvas = renderer.domElement;
    const type =
      ["video/mp4;codecs=avc1.640028", "video/mp4", "video/webm"].find((mime) =>
        MediaRecorder.isTypeSupported(mime),
      ) ?? "";
    // Camera and light turn together, so the model looks like it stands on a turntable.
    const center = this.sun.target.position.clone();
    const cameraStart = this.camera.position.clone();
    const sunStart = this.sun.position.clone();
    const cameraArm = cameraStart
      .clone()
      .sub(this.orbit.target)
      .setLength(this.distanceToFit(1) * 0.88);
    const sunArm = sunStart.clone().sub(center);
    this.select(null);
    this.recording = true;
    this.orbit.enabled = false;
    this.helpers.getObjectByName("grid")!.visible = false;
    renderer.setPixelRatio(1);
    renderer.setSize(size, size, false);
    this.camera.aspect = 1;
    this.camera.updateProjectionMatrix();
    renderer.setClearColor(
      cssColor(getComputedStyle(canvas.parentElement!).backgroundColor),
      1,
    );
    this.changed();
    try {
      const recorder = new MediaRecorder(canvas.captureStream(60), {
        mimeType: type,
        videoBitsPerSecond: 16_000_000,
      });
      const chunks: Blob[] = [];
      recorder.ondataavailable = ({ data }) => chunks.push(data);
      const stopped = new Promise((resolve, reject) => {
        recorder.onstop = resolve;
        recorder.onerror = () =>
          reject(new Error("The browser could not record the video."));
      });
      recorder.start();
      const begin = performance.now();
      await new Promise<void>((resolve) => {
        const step = (now: number) => {
          const turn = Math.min((now - begin) / (seconds * 1000), 1);
          const angle = turn * Math.PI * 2;
          this.camera.position
            .copy(cameraArm)
            .applyAxisAngle(this.camera.up, angle)
            .add(center);
          this.sun.position
            .copy(sunArm)
            .applyAxisAngle(this.camera.up, angle)
            .add(center);
          this.camera.lookAt(center);
          this.render(now);
          if (turn < 1) requestAnimationFrame(step);
          else resolve();
        };
        requestAnimationFrame(step);
      });
      recorder.stop();
      await stopped;
      return new Blob(chunks, { type: type.split(";")[0]! });
    } finally {
      this.recording = false;
      this.orbit.enabled = true;
      this.helpers.getObjectByName("grid")!.visible = true;
      renderer.setClearColor(0, 0);
      this.camera.position.copy(cameraStart);
      this.sun.position.copy(sunStart);
      this.fit();
    }
  }

  // --- History ---

  private run(step: Step): void {
    step.redo();
    const last = this.steps[this.position - 1];
    const at = performance.now();
    const isSameDrag =
      step.key !== undefined &&
      last?.key === step.key &&
      at - last.at! < MERGE_MS;
    this.steps.length = isSameDrag ? this.position - 1 : this.position;
    // Always a new object, because `saved` is recognized by identity.
    this.steps.push({ ...step, undo: isSameDrag ? last.undo : step.undo, at });
    this.position = this.steps.length;
    this.refreshSelection();
  }

  private insert(
    object: THREE.Object3D,
    parent: THREE.Object3D,
    parts: THREE.Object3D[],
  ): void {
    for (const part of parts) this.model.parts.add(part);
    this.run({
      redo: () => {
        parent.add(object);
        this.select(object);
      },
      undo: () => {
        this.select(null);
        parent.remove(object);
      },
    });
  }

  private freeName(wanted: string): string {
    const base = wanted.replace(/ \d+$/, "");
    const taken = new Set(this.state.parts.map(({ name }) => name));
    if (!taken.has(base)) return base;
    let number = 2;
    while (taken.has(`${base} ${number}`)) number += 1;
    return `${base} ${number}`;
  }

  // --- Selection ---

  /** The meshes that belong to this part itself, not to the parts inside it. */
  private ownMeshes(part: THREE.Object3D): THREE.Mesh[] {
    const meshes: THREE.Mesh[] = [];
    const visit = (object: THREE.Object3D) => {
      if (isMesh(object)) meshes.push(object);
      for (const child of object.children)
        if (!this.model.parts.has(child)) visit(child);
    };
    visit(part);
    return meshes;
  }

  /** Taking half of a skeleton away breaks the model, so a rig goes as a whole or not at all. */
  private splitsRig(part: THREE.Object3D): boolean {
    const inside = new Set<THREE.Object3D>();
    part.traverse((object) => inside.add(object));
    let splits = false;
    this.model.root.traverse((object) => {
      const { skeleton } = object as THREE.SkinnedMesh;
      splits ||= !!skeleton?.bones.some(
        (bone) => inside.has(bone) !== inside.has(object),
      );
    });
    return splits;
  }

  private select(part: THREE.Object3D | null): void {
    // An animation would pull the part back from every edit.
    if (part) this.setPlaying(false);
    this.selected = part;
    for (const outline of this.outlines) {
      outline.removeFromParent();
      (outline as THREE.Mesh).geometry.dispose();
    }
    this.outlines = [];
    if (!part) {
      this.gizmo.detach();
      return;
    }
    part.traverse((object) => {
      if (!isMesh(object) || (object as THREE.SkinnedMesh).isSkinnedMesh)
        return;
      const { position } = object.geometry.attributes;
      if (!position || position.count > OUTLINE_MAX_VERTICES) return;
      // Welded corners give one normal per corner, so the line has no gaps on hard edges.
      const bare = new THREE.BufferGeometry().setAttribute(
        "position",
        position,
      );
      if (object.geometry.index) bare.setIndex(object.geometry.index);
      const hull = mergeVertices(bare);
      hull.computeVertexNormals();
      const outline = new THREE.Mesh(hull, this.outline);
      outline.matrixAutoUpdate = false;
      outline.userData.of = object;
      this.outlines.push(outline);
    });
    if (this.outlines.length > 0) this.helpers.add(...this.outlines);
    this.placePivot();
    this.gizmo.attach(this.pivot);
  }

  private placePivot(): void {
    const part = this.selected;
    if (!part) return;
    this.model.root.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(part);
    if (box.isEmpty()) part.getWorldPosition(this.pivot.position);
    else box.getCenter(this.pivot.position);
    part.getWorldQuaternion(this.pivot.quaternion);
    this.pivot.scale.setScalar(1);
    this.pivot.updateMatrixWorld(true);
  }

  private refreshSelection(): void {
    this.placePivot();
    this.measure();
    this.changed();
  }

  private listenToGizmo(): void {
    const pivotStart = new THREE.Matrix4();
    const partStart = new THREE.Matrix4();
    let before = new THREE.Matrix4();
    const put = (part: THREE.Object3D, matrix: THREE.Matrix4) =>
      matrix.decompose(part.position, part.quaternion, part.scale);

    this.gizmo.addEventListener("dragging-changed", ({ value }) => {
      this.orbit.enabled = !value;
      const part = this.selected;
      if (!part) return;
      part.updateMatrix();
      if (value) {
        this.pivot.updateMatrixWorld(true);
        pivotStart.copy(this.pivot.matrixWorld).invert();
        partStart.copy(part.matrixWorld);
        before = part.matrix.clone();
        return;
      }
      const from = before;
      const to = part.matrix.clone();
      if (from.equals(to)) return;
      this.run({ redo: () => put(part, to), undo: () => put(part, from) });
    });
    this.gizmo.addEventListener("objectChange", () => {
      const part = this.selected;
      if (!part?.parent) return;
      this.pivot.updateMatrixWorld(true);
      const moved = new THREE.Matrix4()
        .copy(part.parent.matrixWorld)
        .invert()
        .multiply(this.pivot.matrixWorld)
        .multiply(pivotStart)
        .multiply(partStart);
      put(part, moved);
    });
  }

  private listenToClicks(canvas: HTMLCanvasElement): void {
    const raycaster = new THREE.Raycaster();
    let down: { x: number; y: number } | null = null;
    canvas.addEventListener(
      "pointerdown",
      ({ button, clientX: x, clientY: y }) => {
        // `axis` is set while the pointer is on the gizmo.
        down =
          button === 0 && !this.gizmo.axis && !this.recording ? { x, y } : null;
      },
    );
    canvas.addEventListener("pointerup", ({ clientX: x, clientY: y }) => {
      if (!down || Math.hypot(x - down.x, y - down.y) > 4) return;
      const { left, top, width, height } = canvas.getBoundingClientRect();
      const pointer = new THREE.Vector2(
        ((x - left) / width) * 2 - 1,
        1 - ((y - top) / height) * 2,
      );
      raycaster.setFromCamera(pointer, this.camera);
      let hit: THREE.Object3D | null =
        raycaster.intersectObject(this.model.root, true)[0]?.object ?? null;
      while (hit && !this.model.parts.has(hit)) hit = hit.parent;
      this.select(hit);
      this.changed();
    });
  }

  // --- Drawing ---

  /** Draws once, on the next frame. Nothing runs while the scene stands still. */
  private invalidate = (): void => {
    if (this.frame === 0 && !this.recording)
      this.frame = requestAnimationFrame(this.draw);
  };

  private draw = (now: number): void => {
    this.frame = 0;
    if (this.recording) return;
    this.orbit.update();
    this.render(now);
    if (this.playing) this.invalidate();
  };

  private render(now: number): void {
    if (this.playing)
      this.mixer?.update(Math.min((now - this.lastFrame) / 1000, 0.1));
    this.lastFrame = now;
    this.model.root.updateMatrixWorld();
    for (const outline of this.outlines) {
      outline.matrix.copy((outline.userData.of as THREE.Object3D).matrixWorld);
      outline.matrixWorldNeedsUpdate = true;
    }
    this.renderer?.render(this.scene, this.camera);
  }

  private fit(): void {
    const { renderer } = this;
    const { clientWidth: width = 0, clientHeight: height = 0 } =
      renderer?.domElement.parentElement ?? {};
    if (!renderer || this.recording || !width || !height) return;
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    renderer.setSize(width, height, false);
    this.outline.uniforms.size!.value.set(width, height);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.invalidate();
  }

  /** Sizes the floor, the light and the shadow to the model. */
  private measure(): void {
    const box = new THREE.Box3().setFromObject(this.model.root);
    if (box.isEmpty())
      box.set(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 2, 1));
    const { center, radius } = box.getBoundingSphere(new THREE.Sphere());
    const isSame =
      Math.abs(radius - this.radius) < radius * 0.01 &&
      box.min.y === this.floor;
    this.radius = radius || 1;
    this.floor = box.min.y;
    this.sun.target.position.copy(center);
    this.sun.position
      .copy(center)
      .add(new THREE.Vector3(1.2, 2.4, 1.6).multiplyScalar(this.radius));
    const reach = this.radius * 1.6;
    Object.assign(this.sun.shadow.camera, {
      left: -reach,
      right: reach,
      top: reach,
      bottom: -reach,
    });
    Object.assign(this.sun.shadow.camera, {
      near: this.radius * 0.1,
      far: this.radius * 6,
    });
    this.sun.shadow.normalBias = this.radius * 0.01;
    this.sun.shadow.camera.updateProjectionMatrix();
    if (!isSame || !this.helpers.getObjectByName("grid"))
      this.drawFloor(center);
  }

  private drawFloor(center: THREE.Vector3): void {
    for (const name of ["grid", "shadow"]) {
      const old = this.helpers.getObjectByName(name) as THREE.Mesh | undefined;
      old?.removeFromParent();
      old?.geometry.dispose();
    }
    const cell =
      10 ** Math.floor(Math.log10(this.radius)) *
      (this.radius < 3 * 10 ** Math.floor(Math.log10(this.radius)) ? 0.5 : 1);
    const reach = Math.ceil((this.radius * 5) / cell) * cell;
    const points: number[] = [];
    const colors: number[] = [];
    const add = (x: number, z: number) => {
      const fade = Math.max(0, 1 - Math.hypot(x, z) / reach) ** 1.5;
      points.push(x, 0, z);
      colors.push(0.5, 0.5, 0.5, fade * 0.28);
    };
    // Short pieces, so each line can fade out toward the edge.
    for (let line = -reach; line <= reach + cell / 2; line += cell) {
      for (let at = -reach; at < reach - cell / 2; at += cell) {
        add(line, at);
        add(line, at + cell);
        add(at, line);
        add(at + cell, line);
      }
    }
    const geometry = new THREE.BufferGeometry()
      .setAttribute("position", new THREE.Float32BufferAttribute(points, 3))
      .setAttribute("color", new THREE.Float32BufferAttribute(colors, 4));
    const grid = new THREE.LineSegments(
      geometry,
      new THREE.LineBasicMaterial({
        vertexColors: true,
        transparent: true,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    grid.name = "grid";
    const shadow = new THREE.Mesh(
      new THREE.PlaneGeometry(reach * 2, reach * 2).rotateX(-Math.PI / 2),
      new THREE.ShadowMaterial({ opacity: 0.32, depthWrite: false }),
    );
    shadow.name = "shadow";
    shadow.receiveShadow = true;
    grid.position.set(
      Math.round(center.x / cell) * cell,
      this.floor - this.radius * 0.001,
      Math.round(center.z / cell) * cell,
    );
    shadow.position.copy(grid.position);
    this.helpers.add(shadow, grid);
  }

  /** How far the camera must be to see the whole model in a view of this shape. */
  private distanceToFit(aspect: number): number {
    const halfAngle = Math.atan(
      Math.tan(((this.camera.fov / 2) * Math.PI) / 180) * Math.min(1, aspect),
    );
    return this.radius / Math.sin(halfAngle);
  }

  private frameModel(): void {
    this.fit();
    const center = this.sun.target.position;
    const distance = this.distanceToFit(this.camera.aspect) * 1.05;
    this.camera.near = distance / 200;
    this.camera.far = distance * 50;
    this.camera.updateProjectionMatrix();
    this.camera.position
      .copy(center)
      .add(
        new THREE.Vector3(0.62, 0.38, 1).normalize().multiplyScalar(distance),
      );
    this.orbit.target.copy(center);
    this.orbit.maxDistance = distance * 12;
    this.orbit.update();
  }

  /** Frees what `root` holds on the graphics card. Drawing it again brings that back. */
  private release(root: THREE.Object3D): void {
    root.traverse((object) => {
      const { geometry, material: materials } = object as THREE.Mesh;
      if (!geometry) return;
      geometry.dispose();
      for (const material of [materials].flat()) {
        for (const value of Object.values(material))
          if (value instanceof THREE.Texture) value.dispose();
        material.dispose();
      }
    });
  }
}
