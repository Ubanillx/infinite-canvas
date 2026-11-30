import { Float32BufferAttribute, LatheGeometry, SphereGeometry, Vector2 } from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { mergeVertices } from "three/addons/utils/BufferGeometryUtils.js";
import type { CharacterBodyType } from "../../schema/directorProject";

type XYZ = [number, number, number];
type Part = { color: string; position: XYZ };

const skin = "#D4AF92";
const hairColor = "#564033";
const eyeColor = "#443632";
export const trousersColor = "#58616D";
const shoeColor = "#444951";
const soleColor = "#7E8288";

// A single set of unit meshes serves all body presets and crowd members.
function contour(profile: [radius: number, height: number][], segments = 24) {
  return new LatheGeometry(profile.map(([radius, height]) => new Vector2(radius, height)), segments);
}

const shirt = contour([
  [0, -1], [0.84, -1], [0.87, -0.94], [0.87, -0.86], [0.83, -0.81],
  [0.79, -0.55], [0.80, -0.20], [0.89, 0.11], [0.99, 0.32], [1, 0.49],
  [0.91, 0.60], [0.74, 0.70], [0.52, 0.80], [0.32, 0.86], [0.32, 0.91], [0.30, 1], [0, 1],
]);
const shirtPositions = shirt.getAttribute("position");
const shirtTones: number[] = [];
for (let i = 0; i < shirtPositions.count; i++) {
  const y = shirtPositions.getY(i);
  const tone = y <= -0.86 || y >= 0.9 ? 0.72 : 1;
  shirtTones.push(tone, tone, tone);
}
shirt.setAttribute("color", new Float32BufferAttribute(shirtTones, 3));

const hips = contour([
  [0, -1], [0.55, -1], [0.80, -0.9], [0.95, -0.57], [1, -0.04],
  [0.94, 0.45], [0.86, 0.84], [0.77, 1], [0, 1],
]);
const limb = contour([
  [0, -1], [0.61, -0.995], [0.72, -0.88], [0.78, -0.61],
  [0.86, -0.16], [0.95, 0.3], [1, 0.53], [0.96, 0.77], [0.82, 0.95], [0.62, 1], [0, 1],
], 16);
const upperSleeve = contour([
  [0, -1], [0.61, -0.995], [0.73, -0.88], [0.80, -0.57], [0.87, -0.13], [0.99, 0.32],
  [1.06, 0.63], [1.09, 0.87], [1.05, 1.05], [0.94, 1.20], [0.73, 1.31], [0.43, 1.38], [0, 1.41],
], 18);

const headProfile: [number, number][] = [
  [0, -1], [0.35, -0.96], [0.58, -0.84], [0.75, -0.67], [0.86, -0.42],
  [0.92, -0.24], [0.94, -0.12], [0.96, 0.03], [0.98, 0.17], [0.96, 0.39],
  [0.86, 0.65], [0.67, 0.84], [0.42, 0.96], [0.18, 0.995], [0, 1],
];

function smoothSurface(shell: SphereGeometry | LatheGeometry | RoundedBoxGeometry) {
  shell.deleteAttribute("normal").deleteAttribute("uv");
  const geometry = mergeVertices(shell);
  shell.dispose();
  geometry.computeVertexNormals();
  return geometry;
}

function sculptHead() {
  const shell = contour(headProfile, 48);
  const position = shell.getAttribute("position");
  for (let i = 0; i < position.count; i++) {
    const z = position.getZ(i);
    if (z <= 0) continue;
    const x = position.getX(i);
    const y = position.getY(i);
    const bridge = Math.max(0, 1 - (x / 0.29) ** 2) * Math.max(0, 1 - ((y + 0.13) / 0.43) ** 2) ** 2;
    const cheek = Math.max(0, 1 - ((Math.abs(x) - 0.48) / 0.33) ** 2) * Math.max(0, 1 - ((y + 0.25) / 0.32) ** 2);
    position.setZ(i, z + bridge * 0.20 + cheek * 0.045);
  }
  // Weld the lathe seam before calculating normals for the sculpted face.
  return smoothSurface(shell);
}

function scalpRadius(height: number) {
  const index = headProfile.findIndex(([, y]) => y >= height);
  if (index <= 0) return 0;
  const [bottomRadius, bottomY] = headProfile[index - 1];
  const [topRadius, topY] = headProfile[index];
  return bottomRadius + (topRadius - bottomRadius) * (height - bottomY) / (topY - bottomY);
}

function createHair(bob: boolean) {
  const shell = new SphereGeometry(1, 48, 24, 0, Math.PI * 2, 0, Math.PI * 0.5);
  const position = shell.getAttribute("position");
  for (let i = 0; i < position.count; i++) {
    const x = position.getX(i);
    const z = position.getZ(i);
    const angle = Math.atan2(x, z);
    const front = Math.max(0, Math.cos(angle));
    const sweep = Math.sin(angle * 3 + 0.45) * front;
    const hairline = bob ? -0.7 + 1.24 * front ** 5 + 0.10 * sweep : -0.38 + 0.92 * front ** 2 + 0.24 * Math.sin(angle) ** 4 + 0.10 * sweep;
    const progress = Math.acos(Math.min(1, position.getY(i))) / (Math.PI * 0.5);
    const height = 1 - progress * (1 - hairline);
    const part = Math.sin(angle * 7 + progress * 3) * Math.sin(progress * Math.PI);
    const radius = scalpRadius(height) * (1.055 + part * 0.015);
    position.setXYZ(i, Math.sin(angle) * radius, height + 0.055 * (1 - progress), Math.cos(angle) * radius);
  }
  return smoothSurface(shell);
}

const head = sculptHead();
const croppedHair = createHair(false);
const bobHair = createHair(true);
const round = new SphereGeometry(1, 16, 12);
const shoe = new RoundedBoxGeometry(2, 2, 2, 2, 0.65);
const shoeUpper = shoe.clone();
const shoePositions = shoeUpper.getAttribute("position");
for (let i = 0; i < shoePositions.count; i++) {
  const y = shoePositions.getY(i);
  if (y > 0) shoePositions.setY(i, y * (0.76 - shoePositions.getZ(i) * 0.25));
}
const sneaker = smoothSurface(shoeUpper);

function Matte({ color }: { color: string }) {
  return <meshStandardMaterial color={color} roughness={0.82} />;
}

export function Segment({ color, length, position, radius, shoulder }: Part & { length: number; radius: number; shoulder?: boolean }) {
  return <mesh position={position} geometry={shoulder ? upperSleeve : limb} scale={[radius, length / 2 + radius * 1.15, radius * (shoulder ? 0.99 : 0.91)]}>
    <Matte color={color} />
  </mesh>;
}

export function Joint({ color, position, radius, scale = [1, 1, 1] }: Part & { radius: number; scale?: XYZ }) {
  return <mesh name="humanoid-joint" position={position} geometry={round} scale={[radius * scale[0], radius * scale[1], radius * scale[2]]}>
    <Matte color={color} />
  </mesh>;
}

export function Hand({ color, position, radius, scale, side }: Part & { radius: number; scale: XYZ; side: "left" | "right" }) {
  const [x, y, z] = scale.map((axis) => axis * radius);
  const thumb = side === "left" ? 1 : -1;
  return <group position={position}>
    <mesh name={`humanoid-${side}-hand`} geometry={round} scale={[x * 0.84, y, z * 0.6]}>
      <Matte color={skin} />
    </mesh>
    <mesh position={[thumb * x * 0.63, y * 0.22, z * 0.23]} rotation-z={thumb * -0.28} geometry={round} scale={[x * 0.38, y * 0.51, z * 0.42]}>
      <Matte color={skin} />
    </mesh>
    <mesh position-y={y * 0.77} geometry={round} scale={[x * 0.81, y * 0.33, z * 0.66]}>
      <Matte color={color} />
    </mesh>
  </group>;
}

export function Foot({ length, position, radius, scale, side }: { length: number; position: XYZ; radius: number; scale: XYZ; side: "left" | "right" }) {
  const width = radius * scale[0];
  const height = radius * scale[2];
  const depth = (length * 0.5 + radius) * scale[1] + radius * 0.25;
  return <group position={position}>
    <mesh name={`humanoid-${side}-foot`} position={[0, height * 0.12, radius * 0.25]} geometry={sneaker} scale={[width, height * 0.84, depth]}>
      <Matte color={shoeColor} />
    </mesh>
    {/* Keep the sole at the foot-contact height used by the walk solver. */}
    <mesh position={[0, -height * 0.83, radius * 0.25]} geometry={shoe} scale={[width, height * 0.17, depth]}>
      <Matte color={soleColor} />
    </mesh>
  </group>;
}

export function Torso({ color, hipsY, hipsSize, shoulderWidth, chestDepth, neckY }: {
  color: string; hipsY: number; hipsSize: XYZ; shoulderWidth: number; chestDepth: number; neckY: number;
}) {
  const hem = hipsY + hipsSize[1] * 0.38;
  return <>
    <mesh name="humanoid-shirt" position-y={(neckY + hem) / 2} geometry={shirt} scale={[shoulderWidth, (neckY - hem) / 2, chestDepth]}>
      <meshStandardMaterial color={color} roughness={0.82} vertexColors />
    </mesh>
    <mesh name="humanoid-pelvis" position-y={hipsY} geometry={hips} scale={hipsSize}>
      <Matte color={trousersColor} />
    </mesh>
  </>;
}

export function Head({ bodyType, headRadius, headScale, neckHeight, neckPosition, neckRadius, position, rotation }: {
  bodyType: CharacterBodyType; headRadius: number; headScale: XYZ; neckHeight: number; neckPosition: XYZ; neckRadius: number; position: XYZ; rotation: XYZ;
}) {
  const [width, height, depth] = headScale.map((axis) => axis * headRadius);
  return <>
    <mesh name="humanoid-neck" position={neckPosition} geometry={limb} scale={[neckRadius * 0.9, neckHeight * 0.64, neckRadius * 0.88]}>
      <Matte color={skin} />
    </mesh>
    <group position={position} rotation={rotation}>
      <mesh name="humanoid-head" geometry={head} scale={[width, height, depth]}>
        <Matte color={skin} />
      </mesh>
      <mesh name="humanoid-hair" geometry={bodyType === "female" ? bobHair : croppedHair} scale={[width, height, depth]}>
        <Matte color={hairColor} />
      </mesh>
      {[-1, 1].map((side) => <group key={side}>
        <mesh position={[side * width * 0.92, -height * 0.11, -depth * 0.02]} rotation-z={side * 0.15} geometry={round} scale={[width * 0.12, height * 0.16, depth * 0.17]}>
          <Matte color={skin} />
        </mesh>
        <mesh position={[side * width * 0.36, height * 0.065, depth * 0.905]} rotation={[0, side * 0.3, side * 0.03]} geometry={round} scale={[width * 0.128, height * 0.042, depth * 0.024]}>
          <Matte color={eyeColor} />
        </mesh>
        <mesh position={[side * width * 0.37, height * 0.197, depth * 0.91]} rotation={[0, side * 0.31, side * -0.07]} geometry={round} scale={[width * 0.126, height * 0.022, depth * 0.024]}>
          <Matte color={hairColor} />
        </mesh>
      </group>)}
      <mesh position={[0, height * -0.48, depth * 0.853]} geometry={round} scale={[width * 0.221, height * 0.025, depth * 0.028]}>
        <Matte color="#9A6D5E" />
      </mesh>
    </group>
  </>;
}
