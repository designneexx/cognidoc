import ForceGraph3D, { type ForceGraph3DInstance } from '3d-force-graph';
import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import type { ProjectItem } from './projectGraphModel';

type ProjectNode = {
  id: string;
  size: number;
  color: string;
  fx: number;
  fy: number;
  fz: number;
  x: number;
  y: number;
  z: number;
};
type ProjectLink = {
  source: string | ProjectNode;
  target: string | ProjectNode;
  kind: 'structure' | 'dependency';
};
type GraphApi = ForceGraph3DInstance<ProjectNode, ProjectLink>;

function volumeColor(volume: number): string {
  const stops = [
    { at: 0, rgb: [57, 185, 128] },
    { at: 0.5, rgb: [228, 207, 70] },
    { at: 0.75, rgb: [237, 135, 61] },
    { at: 1, rgb: [227, 75, 75] },
  ];
  const value = Math.max(0, Math.min(1, volume));
  let index = 0;
  while (index < stops.length - 2 && value > stops[index + 1]!.at) index++;
  const from = stops[index]!;
  const to = stops[index + 1]!;
  const amount = (value - from.at) / (to.at - from.at);
  return `#${from.rgb
    .map((channel, i) =>
      Math.round(channel + (to.rgb[i]! - channel) * amount)
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!,
  );
}

function entityKindLabel(kind: string): string {
  const value = kind.toLowerCase();
  if (/function|method/.test(value)) return 'Функция';
  if (/constant|\bconst\b/.test(value)) return 'Константа';
  if (/class/.test(value)) return 'Класс';
  if (/interface/.test(value)) return 'Интерфейс';
  if (/type/.test(value)) return 'Тип';
  if (/enum/.test(value)) return 'Перечисление';
  if (/variable|\bvar\b/.test(value)) return 'Переменная';
  return kind ? `${kind[0]!.toUpperCase()}${kind.slice(1)}` : 'Сущность';
}

function nodeHeading(node: ProjectItem): string {
  if (node.entity) return entityKindLabel(node.entity.kind) + ' · ' + node.label;
  if (node.kind === 'file') return 'Файл · ' + node.label;
  if (node.kind === 'package') return 'Пакет · ' + node.label;
  return 'Проект · ' + node.label;
}

function nodeLabel(node: ProjectItem, center: boolean) {
  const action = center
    ? node.parent
      ? 'Вернуться на уровень выше'
      : 'Текущий проект'
    : node.entity
      ? 'Исследовать узел'
      : node.kind === 'package'
        ? 'Открыть пакет'
        : 'Открыть файл';
  const info = node.entity
    ? node.path + ' · ' + node.entity.fromLine + '–' + node.entity.toLine
    : node.kind === 'file'
      ? node.path + ' · узлов ' + node.children.length
      : 'Элементов ' + node.children.length;
  return (
    '<strong>' +
    escapeHtml(nodeHeading(node)) +
    '</strong><p>' +
    escapeHtml(info) +
    '</p>' +
    (node.description ? '<p>' + escapeHtml(node.description) + '</p>' : '') +
    '<p>' +
    action +
    '</p>'
  );
}

function sphericalPosition(
  index: number,
  total: number,
  radius: number,
): { x: number; y: number; z: number } {
  const y = 1 - ((index + 0.5) / total) * 2;
  const ringRadius = Math.sqrt(1 - y * y);
  const angle = index * Math.PI * (3 - Math.sqrt(5));
  return {
    x: Math.cos(angle) * ringRadius * radius,
    y: y * radius,
    z: Math.sin(angle) * ringRadius * radius,
  };
}

/** Фиксированные координаты удерживают граф на месте при навигации и наведении. */
function buildVisibleGraph(level: ProjectItem) {
  const total = level.children.length;
  const maximum = level.children.reduce((value, child) => Math.max(value, child.lines), 1);
  const ids = new Set(level.children.map((child) => child.id));
  const links: ProjectLink[] = [];
  const nodes = [
    { id: level.id, size: 17, color: '#579fff', x: 0, y: 0, z: 0, fx: 0, fy: 0, fz: 0 },
  ];
  level.children.forEach((child, i) => {
    const angle = (i * 2 * Math.PI) / total;
    const { x, y, z } =
      total <= 14
        ? { x: 160 * Math.sin(angle), y: 160 * Math.cos(angle), z: 45 * Math.sin(angle * 3) }
        : sphericalPosition(i, total, 165);
    const volume = Math.sqrt(child.lines / maximum);
    const size = (total <= 14 ? 9 : 4) + volume * 7;
    nodes.push({ id: child.id, size, color: volumeColor(volume), x, y, z, fx: x, fy: y, fz: z });
    links.push({ source: level.id, target: child.id, kind: 'structure' });
    for (const target of child.dependencies)
      if (ids.has(target)) links.push({ source: child.id, target, kind: 'dependency' });
  });
  return { nodes, links };
}

/** На небольших уровнях название всегда видно, на плотных есть подсказка. */
function labelSprite(name: string, color: string) {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 80;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.font = '600 42px Inter, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillStyle = color;
  ctx.fillText(name.length > 18 ? name.slice(0, 16) + '…' : name, 256, 56, 500);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  const label = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, depthTest: false }));
  label.scale.set(108, 17, 1);
  label.position.y = -27;
  return label;
}

type SceneProps = {
  level: ProjectItem;
  highlighted?: string;
  onSelect: (item: ProjectItem) => void;
  onHover: (id: string | undefined) => void;
  onUnavailable: () => void;
};

export function ProjectGraph3D(props: SceneProps) {
  const { level, highlighted } = props;
  const containerRef = useRef<HTMLDivElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const highlight = useRef<(id?: string) => void>(() => undefined);
  const fit = useRef<() => void>(() => undefined);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const items = new Map([level, ...level.children].map((node) => [node.id, node]));
    const styles = getComputedStyle(document.documentElement);
    const colorFor = (key: string) => styles.getPropertyValue(key).trim();
    const data = buildVisibleGraph(level);
    const spheres = new Map<string, THREE.Mesh<THREE.SphereGeometry, THREE.MeshStandardMaterial>>();
    const labels: THREE.Sprite[] = [];
    let instance: GraphApi | undefined;
    let observer: ResizeObserver | undefined;
    let canvas: HTMLCanvasElement | undefined;
    let theme: MutationObserver | undefined;
    const fail = () => latest.current.onUnavailable();
    try {
      const graph = new ForceGraph3D(container, { controlType: 'orbit' }) as unknown as GraphApi;
      instance = graph;
      const drawLinks = (id?: string) => {
        const related = (link: ProjectLink) =>
          Boolean(
            id && [link.source, link.target].some((n) => (typeof n === 'string' ? n : n.id) === id),
          );
        graph
          .linkVisibility(
            (link) => link.kind === 'structure' || data.links.length < 85 || related(link),
          )
          .linkColor((link) =>
            related(link)
              ? colorFor('--accent')
              : link.kind === 'structure'
                ? colorFor('--muted')
                : colorFor('--edge-outer'),
          )
          .linkWidth((link) => (related(link) ? 1.6 : 0))
          .linkDirectionalArrowLength((link) => (link.kind === 'dependency' ? 4 : 0));
      };
      highlight.current = (id) => {
        for (const [key, sphere] of spheres) {
          sphere.scale.setScalar(key === id ? 1.45 : 1);
          sphere.material.opacity = !id || key === id || key === level.id ? 1 : 0.56;
        }
        drawLinks(id);
      };
      graph
        .width(container.clientWidth)
        .height(container.clientHeight)
        .cooldownTicks(0)
        .nodeLabel((n) => nodeLabel(items.get(n.id)!, n.id === level.id))
        .nodeThreeObject((n) => {
          const group = new THREE.Group();
          const mesh = new THREE.Mesh(
            new THREE.SphereGeometry(n.size, 24, 16),
            new THREE.MeshStandardMaterial({
              color: n.color,
              roughness: 0.45,
              metalness: 0.1,
              transparent: true,
              emissive: n.color,
              emissiveIntensity: 0.22,
            }),
          );
          spheres.set(n.id, mesh);
          group.add(mesh);
          if (data.nodes.length <= 15) {
            const sprite = labelSprite(items.get(n.id)!.label, colorFor('--text'));
            if (sprite) {
              labels.push(sprite);
              group.add(sprite);
            }
          }
          return group;
        })
        .linkOpacity(0.55)
        .linkDirectionalArrowRelPos(0.65)
        .onNodeClick((node) => {
          const target = node.id === level.id ? level.parent : items.get(node.id);
          if (target) latest.current.onSelect(target);
        })
        .onNodeHover((node) => latest.current.onHover(node?.id))
        .backgroundColor(colorFor('--bg'))
        .showNavInfo(false)
        .enableNodeDrag(false)
        .graphData(data);
      canvas = graph.renderer().domElement;
      canvas.addEventListener('webglcontextlost', fail);
      fit.current = () => {
        const ratio = container.clientWidth / Math.max(1, container.clientHeight);
        const camera = graph.camera() as THREE.PerspectiveCamera;
        const distance = 213 / Math.tan((camera.fov * Math.PI) / 360) / Math.min(1, ratio);
        graph.cameraPosition({ x: 0, y: 0, z: distance }, { x: 0, y: 0, z: 0 });
      };
      const resize = () => {
        if (container.clientWidth && container.clientHeight) {
          graph.width(container.clientWidth).height(container.clientHeight);
          fit.current();
        }
      };
      observer = new ResizeObserver(resize);
      observer.observe(container);
      resize();
      theme = new MutationObserver(() => {
        graph.backgroundColor(colorFor('--bg'));
        for (const sprite of labels) {
          const image = sprite.material.map!.image as HTMLCanvasElement;
          const ctx = image.getContext('2d')!;
          ctx.globalCompositeOperation = 'source-in';
          ctx.fillStyle = colorFor('--text');
          ctx.fillRect(0, 0, image.width, image.height);
          sprite.material.map!.needsUpdate = true;
        }
        drawLinks(latest.current.highlighted);
      });
      theme.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme'],
      });
    } catch {
      fail();
    }
    return () => {
      observer?.disconnect();
      theme?.disconnect();
      canvas?.removeEventListener('webglcontextlost', fail);
      highlight.current = () => undefined;
      fit.current = () => undefined;
      instance?._destructor();
      for (const mesh of spheres.values()) {
        mesh.geometry.dispose();
        mesh.material.dispose();
      }
      for (const sprite of labels) {
        sprite.material.map?.dispose();
        sprite.material.dispose();
      }
      container.replaceChildren();
    };
  }, [level]);
  useEffect(() => {
    highlight.current(highlighted);
  }, [level, highlighted]);

  return (
    <>
      <div
        ref={containerRef}
        className="project3d__canvas visualization__canvas"
        role="img"
        aria-label="Интерактивный трёхмерный граф структуры проекта"
      />
      <button className="visualization__fit" type="button" onClick={() => fit.current()}>
        Весь граф
      </button>
    </>
  );
}
