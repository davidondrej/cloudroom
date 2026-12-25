// The 3D scene behind the panel: loads a model, lets you pick, move and paint
// its parts, and writes a .glb back. React only reads `getState()`.
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { TransformControls } from "three/addons/controls/TransformControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { GLTFExporter } from "three/addons/exporters/GLTFExporter.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { OBJLoader } from "three/addons/loaders/OBJLoader.js";
import { STLLoader } from "three/addons/loaders/STLLoader.js";
import { mergeVertices } from "three/addons/utils/BufferGeometryUtils.js";
import { clone as cloneWithBones } from "three/addons/utils/SkeletonUtils.js";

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
}

export interface ViewState {
  parts: Part[];
  selected: SelectedPart | null;
  tool: Tool;
  triangles: number;
  dirty: boolean;
  canUndo: boolean;
  canRedo: boolean;
  animated: boolean;
  playing: boolean;
  /** Saving would drop something this editor doesn't know, so the original file must stay. */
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

const isMesh = (object: THREE.Object3D): object is THREE.Mesh =>
  (object as THREE.Mesh).isMesh === true;

const paint = (color: THREE.ColorRepresentation = "#b8bcc4") =>
  new THREE.MeshStandardMaterial({ color, roughness: 0.55, metalness: 0.05 });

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

interface Parsed {
  roots: THREE.Object3D[];
  parts: THREE.Object3D[];
  clips?: THREE.AnimationClip[];
  /** Each picture as it was in the file. */
  images?: Map<unknown, Blob>;
  isLossy?: boolean;
}

/** What GLTFExporter writes back, or what only made the file smaller. */
const KEPT_EXTENSIONS =
  /^(KHR_(lights_punctual|mesh_quantization|texture_transform|materials_(anisotropy|clearcoat|dispersion|emissive_strength|ior|iridescence|sheen|specular|transmission|unlit|volume))|EXT_(materials_bump|mesh_gpu_instancing|meshopt_compression|texture_webp))$/;

/** The parts of GLTFExporter's writer that its types leave out. */
interface ImageWriter {
  json: { images?: { mimeType: string; bufferView?: number }[] };
  pending: Promise<unknown>[];
  processImage(image: unknown, ...rest: unknown[]): number;
  processBufferViewImage(blob: Blob): Promise<number>;
}

async function parseModel(
  bytes: ArrayBuffer,
  extension: string,
): Promise<Parsed> {
  if (extension === "stl") {
    const mesh = new THREE.Mesh(new STLLoader().parse(bytes), paint());
    mesh.name = "Model";
    mesh.rotateX(-Math.PI / 2); // STL files are Z-up.
    return { roots: [mesh], parts: [mesh] };
  }
  const parts: THREE.Object3D[] = [];
  if (extension === "obj") {
    const model = new OBJLoader().parse(new TextDecoder().decode(bytes));
    model.traverse((object) => {
      if (!isMesh(object)) return;
      const old = [object.material].flat()[0] as THREE.MeshPhongMaterial;
      object.material = paint(old.color);
      parts.push(object);
    });
    return { roots: [...model.children], parts };
  }
  const manager = new THREE.LoadingManager();
  // Opening a model must not call the web, whatever the file links to.
  manager.setURLModifier((url) => {
    if (/^(blob|data):/.test(url)) return url;
    throw new Error(
      "This model keeps its data in separate files. Ask the agent to save it as one .glb file.",
    );
  });
  const { scene, animations, parser } = await new GLTFLoader(manager)
    .setMeshoptDecoder(MeshoptDecoder)
    .parseAsync(bytes, "")
    .catch((error: Error) => {
      throw /DRACO|KTX2/.test(error.message)
        ? new Error(
            "This model is compressed with Draco or KTX2, which can't open here yet. Ask the agent to save it without compression.",
          )
        : error;
    });
  scene.traverse((object) => {
    const isNode = parser.associations.get(object)?.nodes !== undefined;
    if (isNode && !(object as THREE.Bone).isBone) parts.push(object);
  });

  const {
    extensionsUsed = [],
    scenes = [],
    textures = [],
    images: files = [],
  } = parser.json;
  const images = new Map<unknown, Blob>();
  for (const [object, { textures: index }] of parser.associations) {
    if (!(object instanceof THREE.Texture) || index === undefined) continue;
    const { source, extensions } = textures[index];
    const file = files[extensions?.EXT_texture_webp?.source ?? source];
    if (file?.bufferView === undefined) continue;
    const data = (await parser.getDependency(
      "bufferView",
      file.bufferView,
    )) as ArrayBuffer;
    images.set(object.image, new Blob([data], { type: file.mimeType }));
  }
  const isLossy =
    scenes.length > 1 ||
    files.some(
      ({ uri }: { uri?: string }) => uri && !uri.startsWith("data:"),
    ) ||
    extensionsUsed.some((name: string) => !KEPT_EXTENSIONS.test(name));
  return {
    roots: [...scene.children],
    parts,
    clips: animations,
    images,
    isLossy,
  };
}

export class Viewport {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(32, 1, 0.01, 1000);
  private readonly orbit: OrbitControls;
  private readonly gizmo: TransformControls;
  private readonly model = new THREE.Group();
  private readonly helpers = new THREE.Group();
  private readonly sun = new THREE.DirectionalLight("#ffffff", 1.6);
  /** The gizmo moves this, at the middle of the part. Many files keep every part's own origin at 0,0,0. */
  private readonly pivot = new THREE.Object3D();
  private readonly resize: ResizeObserver;
  private readonly outline: THREE.ShaderMaterial;
  private readonly listeners = new Set<() => void>();

  private parts = new Set<THREE.Object3D>();
  private clips: THREE.AnimationClip[] = [];
  private images = new Map<unknown, Blob>();
  private isLossy = false;
  private mixer: THREE.AnimationMixer | null = null;
  private selected: THREE.Object3D | null = null;
  private outlines: THREE.Object3D[] = [];
  private steps: Step[] = [];
  private position = 0;
  private savedPosition = 0;
  private exportedPosition = 0;
  private loads = 0;
  private playing = false;
  private recording = false;
  private radius = 1;
  private floor = 0;
  private frame = 0;
  private lastFrame = 0;
  private state: ViewState;

  constructor(private readonly container: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.toneMapping = THREE.NeutralToneMapping;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    const canvas = this.renderer.domElement;
    canvas.style.cssText =
      "display:block;width:100%;height:100%;object-fit:contain;touch-action:none";
    container.append(canvas);

    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pmrem.fromScene(
      new RoomEnvironment(),
      0.03,
    ).texture;
    this.scene.environmentIntensity = 0.75;
    pmrem.dispose();
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.radius = 5;
    this.scene.add(
      this.model,
      this.helpers,
      this.pivot,
      this.sun,
      this.sun.target,
    );

    this.outline = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      uniforms: {
        color: {
          value: cssColor(
            getComputedStyle(container).getPropertyValue("--primary") ||
              "#c6f135",
          ),
        },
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

    this.orbit = new OrbitControls(this.camera, canvas);
    this.orbit.enableDamping = true;
    this.orbit.addEventListener("change", this.invalidate);

    this.gizmo = new TransformControls(this.camera, canvas);
    this.gizmo.setSize(0.75);
    this.gizmo.setSpace("local");
    this.scene.add(this.gizmo.getHelper());
    this.gizmo.addEventListener("change", this.invalidate);
    this.listenToGizmo();
    this.listenToClicks(canvas);

    this.resize = new ResizeObserver(() => this.fit());
    this.resize.observe(container);
    this.state = this.readState();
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
      const isPart = this.parts.has(object);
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
    visit(this.model, 0);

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
      };
    }
    return {
      parts,
      selected,
      triangles: Math.round(triangles),
      tool: this.gizmo.mode as Tool,
      dirty: this.position !== this.savedPosition,
      canUndo: this.position > 0,
      canRedo: this.position < this.steps.length,
      animated: this.clips.length > 0,
      playing: this.playing,
      isLossy: this.isLossy,
    };
  }

  private changed(): void {
    this.state = this.readState();
    for (const listener of this.listeners) listener();
    this.invalidate();
  }

  // --- Loading and saving ---

  /**
   * Replaces the model. The camera stays where it is, except the first time.
   * False when a newer load or `dispose` came in between.
   */
  async load(bytes: ArrayBuffer, extension: string): Promise<boolean> {
    const turn = ++this.loads;
    const parsed = await parseModel(bytes, extension);
    if (turn !== this.loads) return false;
    const isFirst = this.model.children.length === 0;
    const selectedName = this.selected ? nameOf(this.selected) : null;
    this.select(null);
    this.setPlaying(false);
    this.release(this.model);
    this.model.clear();
    this.model.add(...parsed.roots);
    this.model.traverse((object) => {
      object.castShadow = object.receiveShadow = isMesh(object);
    });
    this.parts = new Set(parsed.parts);
    this.clips = parsed.clips ?? [];
    this.images = parsed.images ?? new Map();
    this.isLossy = parsed.isLossy ?? false;
    this.mixer =
      this.clips.length > 0 ? new THREE.AnimationMixer(this.model) : null;
    this.steps = [];
    this.position = this.savedPosition = this.exportedPosition = 0;
    this.measure();
    if (isFirst) this.frameModel();
    this.select(
      (selectedName &&
        parsed.parts.find((part) => nameOf(part) === selectedName)) ||
        null,
    );
    this.changed();
    return true;
  }

  async exportGlb(): Promise<ArrayBuffer> {
    this.setPlaying(false);
    this.exportedPosition = this.position;
    const exporter = new GLTFExporter();
    exporter.register((untyped) => {
      // Pictures go back as they came. Encoding them again on every save would slowly ruin them.
      const writer = untyped as unknown as ImageWriter;
      const encode = writer.processImage.bind(writer);
      const written = new Map<unknown, number>();
      writer.processImage = (image, ...rest) => {
        const original = this.images.get(image);
        if (!original) return encode(image, ...rest);
        const known = written.get(image);
        if (known !== undefined) return known;
        const entry: { mimeType: string; bufferView?: number } = {
          mimeType: original.type,
        };
        writer.pending.push(
          writer
            .processBufferViewImage(original)
            .then((view) => (entry.bufferView = view)),
        );
        const index = (writer.json.images ??= []).push(entry) - 1;
        written.set(image, index);
        return index;
      };
      return {
        writeNode(
          object: THREE.Object3D,
          node: { name?: string; extras?: Record<string, unknown> },
        ) {
          // Undo GLTFLoader's renaming, so names survive any number of saves.
          if (!object.userData.name) return;
          node.name = object.userData.name as string;
          if (!node.extras) return;
          delete node.extras.name;
          if (Object.keys(node.extras).length === 0) delete node.extras;
        },
      };
    });
    // One root, or animations of all but the first object get lost. A Scene, because a Group would nest
    // the file one level deeper on every save. Not `add`, which would take the model out of the view.
    const root = new THREE.Scene();
    root.children = [...this.model.children];
    const glb = await exporter.parseAsync(root, {
      binary: true,
      onlyVisible: false,
      animations: this.clips,
    });
    return glb as ArrayBuffer;
  }

  /** The last export is on disk. Edits made since then still count as unsaved. */
  markSaved(): void {
    this.savedPosition = this.exportedPosition;
    this.changed();
  }

  // --- Editing ---

  setTool(tool: Tool): void {
    this.gizmo.setMode(tool);
    this.changed();
  }

  selectById(id: number | null): void {
    this.select([...this.parts].find((part) => part.id === id) ?? null);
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
    this.insert(mesh, this.model, [mesh]);
  }

  duplicate(): void {
    const part = this.selected;
    if (!part?.parent) return;
    const copy = cloneWithBones(part);
    const copies: THREE.Object3D[] = [];
    const pair = (from: THREE.Object3D, to: THREE.Object3D) => {
      if (this.parts.has(from)) copies.push(to);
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
    if (!part || !parent) return;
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

  undo(): void {
    if (this.position === 0) return;
    this.steps[--this.position]!.undo();
    this.refreshSelection();
  }

  redo(): void {
    if (this.position === this.steps.length) return;
    this.steps[this.position++]!.redo();
    this.refreshSelection();
  }

  setPlaying(playing: boolean): void {
    if (!this.mixer || playing === this.playing) return;
    this.playing = playing;
    if (playing)
      for (const clip of this.clips) this.mixer.clipAction(clip).play();
    else this.mixer.stopAllAction(); // Back to the pose the file was made in.
    this.changed();
  }

  /** One turn around the model as a square video, ready to post. */
  async recordSpin(seconds = 6, size = 1080): Promise<Blob> {
    const canvas = this.renderer.domElement;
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
    this.renderer.setPixelRatio(1);
    this.renderer.setSize(size, size, false);
    this.camera.aspect = 1;
    this.camera.updateProjectionMatrix();
    this.renderer.setClearColor(
      cssColor(getComputedStyle(this.container).backgroundColor),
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
      this.renderer.setClearColor(0, 0);
      this.camera.position.copy(cameraStart);
      this.sun.position.copy(sunStart);
      this.fit();
    }
  }

  dispose(): void {
    this.loads += 1;
    cancelAnimationFrame(this.frame);
    this.resize.disconnect();
    this.gizmo.dispose();
    this.orbit.dispose();
    this.release(this.scene);
    this.scene.environment?.dispose();
    this.renderer.dispose();
    // Browsers keep only about 16 WebGL views alive, so give this one back now.
    this.renderer.forceContextLoss();
    this.renderer.domElement.remove();
  }

  // --- History ---

  private run(step: Step): void {
    step.redo();
    const last = this.steps[this.position - 1];
    const now = performance.now();
    if (
      step.key &&
      last?.key === step.key &&
      now - last.at! < MERGE_MS &&
      this.position === this.steps.length &&
      // Merging into a saved step would hide that something changed.
      this.position !== this.savedPosition &&
      this.position !== this.exportedPosition
    ) {
      last.redo = step.redo;
      last.at = now;
    } else {
      this.steps.length = this.position;
      this.steps.push({ ...step, at: now });
      this.position += 1;
      // That version was undone and then edited away, so no undo leads back to it.
      if (this.savedPosition >= this.position) this.savedPosition = -1;
      if (this.exportedPosition >= this.position) this.exportedPosition = -1;
    }
    this.refreshSelection();
  }

  private insert(
    object: THREE.Object3D,
    parent: THREE.Object3D,
    parts: THREE.Object3D[],
  ): void {
    for (const part of parts) this.parts.add(part);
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
        if (!this.parts.has(child)) visit(child);
    };
    visit(part);
    return meshes;
  }

  private select(part: THREE.Object3D | null): void {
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
    this.model.updateMatrixWorld(true);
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
        raycaster.intersectObject(this.model, true)[0]?.object ?? null;
      while (hit && !this.parts.has(hit)) hit = hit.parent;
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
    this.model.updateMatrixWorld();
    for (const outline of this.outlines) {
      outline.matrix.copy((outline.userData.of as THREE.Object3D).matrixWorld);
      outline.matrixWorldNeedsUpdate = true;
    }
    this.renderer.render(this.scene, this.camera);
  }

  private fit(): void {
    if (this.recording) return;
    const { clientWidth: width, clientHeight: height } = this.container;
    if (width === 0 || height === 0) return;
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.setSize(width, height, false);
    this.outline.uniforms.size!.value.set(width, height);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.invalidate();
  }

  /** Sizes the floor, the light and the shadow to the model. */
  private measure(): void {
    const box = new THREE.Box3().setFromObject(this.model);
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

  private release(root: THREE.Object3D): void {
    root.traverse((object) => {
      if (!isMesh(object)) return;
      object.geometry.dispose();
      for (const material of [object.material].flat()) {
        for (const value of Object.values(material))
          if (value instanceof THREE.Texture) value.dispose();
        material.dispose();
      }
    });
  }
}
