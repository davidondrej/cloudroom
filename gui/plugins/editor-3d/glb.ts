// Reads and writes model files, and checks that a written one lost nothing.
import * as THREE from "three";
import { GLTFExporter } from "three/addons/exporters/GLTFExporter.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { OBJLoader } from "three/addons/loaders/OBJLoader.js";
import { STLLoader } from "three/addons/loaders/STLLoader.js";

export interface Model {
  root: THREE.Object3D;
  /** The objects a user can pick. */
  parts: Set<THREE.Object3D>;
  clips: THREE.AnimationClip[];
  /** Each picture as it was in the file. */
  images: Map<unknown, Blob>;
  /** The file holds something this editor doesn't know, so the original must stay. */
  isLossy: boolean;
}

export const emptyModel = (): Model => ({
  root: new THREE.Group(),
  parts: new Set(),
  clips: [],
  images: new Map(),
  isLossy: false,
});

export const isMesh = (object: THREE.Object3D): object is THREE.Mesh =>
  (object as THREE.Mesh).isMesh === true;

export const paint = (color: THREE.ColorRepresentation = "#b8bcc4") =>
  new THREE.MeshStandardMaterial({ color, roughness: 0.55, metalness: 0.05 });

/** What GLTFExporter writes back, or what only made the file smaller. */
const KEPT_EXTENSIONS =
  /^(KHR_(lights_punctual|mesh_quantization|texture_transform|materials_(anisotropy|clearcoat|dispersion|emissive_strength|ior|iridescence|sheen|specular|transmission|unlit|volume))|EXT_(materials_bump|mesh_gpu_instancing|meshopt_compression|texture_webp))$/;

export async function readModel(
  bytes: ArrayBuffer,
  extension: string,
): Promise<Model> {
  const model = emptyModel();
  const { parts, images } = model;
  if (extension === "stl") {
    const mesh = new THREE.Mesh(new STLLoader().parse(bytes), paint());
    mesh.name = "Model";
    mesh.rotateX(-Math.PI / 2); // STL files are Z-up.
    model.root.add(mesh);
    parts.add(mesh);
    return model;
  }
  if (extension === "obj") {
    model.root = new OBJLoader().parse(new TextDecoder().decode(bytes));
    model.root.traverse((object) => {
      if (!isMesh(object)) return;
      const old = [object.material].flat()[0] as THREE.MeshPhongMaterial;
      object.material = paint(old.color);
      parts.add(object);
    });
    return model;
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
    if (isNode && !(object as THREE.Bone).isBone) parts.add(object);
  });

  const {
    extensionsUsed = [],
    scenes = [],
    textures = [],
    images: files = [],
  } = parser.json;
  for (const [object, mapping] of parser.associations) {
    const index = mapping?.textures;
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
  return { root: scene, parts, clips: animations, images, isLossy };
}

/** The animations, without those of deleted parts. */
const livingClips = ({ root, clips }: Model): THREE.AnimationClip[] =>
  clips.flatMap((clip) => {
    const living = clip.clone();
    living.tracks = living.tracks.filter(({ name }) => {
      const { nodeName } = THREE.PropertyBinding.parseTrackName(name);
      return THREE.PropertyBinding.findNode(root, nodeName);
    });
    return living.tracks.length > 0 ? [living] : [];
  });

/** The parts of GLTFExporter's writer that its types leave out. */
interface ImageWriter {
  json: { images?: { mimeType: string; bufferView?: number }[] };
  pending: Promise<unknown>[];
  processImage(image: unknown, ...rest: unknown[]): number;
  processBufferViewImage(blob: Blob): Promise<number>;
}

export async function writeGlb(model: Model): Promise<ArrayBuffer> {
  const exporter = new GLTFExporter();
  exporter.register((untyped) => {
    // Pictures go back as they came. Encoding them again on every save would slowly ruin them.
    const writer = untyped as unknown as ImageWriter;
    const encode = writer.processImage.bind(writer);
    const written = new Map<unknown, number>();
    writer.processImage = (image, ...rest) => {
      const original = model.images.get(image);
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
  const { name, userData, children } = model.root;
  const root = Object.assign(new THREE.Scene(), { name, userData, children });
  const glb = await exporter.parseAsync(root, {
    binary: true,
    onlyVisible: false,
    animations: livingClips(model),
  });
  return glb as ArrayBuffer;
}

/** What a save must keep, as numbers: each shape with its place, pose, bones and paint, then the animations. */
function measure(model: Model): number[] {
  const numbers: number[] = [];
  model.root.updateMatrixWorld(true);
  model.root.traverse((object) => {
    const mesh = object as THREE.SkinnedMesh & THREE.InstancedMesh;
    if (!mesh.geometry) return;
    const { index, attributes } = mesh.geometry;
    numbers.push(
      index?.count ?? 0,
      attributes.position?.count ?? 0,
      Object.keys(attributes).length,
      mesh.count ?? 0,
      mesh.skeleton?.bones.length ?? 0,
      ...(mesh.morphTargetInfluences ?? []),
      ...mesh.matrixWorld.elements,
    );
    for (const material of [mesh.material].flat()) {
      const { color, metalness, roughness, opacity } =
        material as THREE.MeshStandardMaterial;
      const pictures = Object.values(material).filter(
        (value) => value instanceof THREE.Texture,
      );
      numbers.push(...(color?.toArray() ?? []), metalness ?? 0, roughness ?? 0);
      numbers.push(opacity, pictures.length);
    }
  });
  return [...numbers, ...livingClips(model).map(({ tracks }) => tracks.length)];
}

/** Reopens a written file and compares it with the model, so a save can't drop something unnoticed. */
export async function isIntact(
  glb: ArrayBuffer,
  model: Model,
): Promise<boolean> {
  const copy = await readModel(glb, "glb").catch(() => null);
  if (!copy) return false;
  const after = measure(copy);
  const before = measure(model);
  return (
    before.length === after.length &&
    before.every((n, i) => Math.abs(n - after[i]!) <= Math.abs(n) * 1e-4 + 1e-6)
  );
}
