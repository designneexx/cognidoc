import ForceGraph3D, { type ForceGraph3DInstance } from '3d-force-graph';
import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import {
  evidenceLabel,
  type ServiceEdge,
  type ServiceGraph,
  type ServiceItem,
} from '../world/serviceGraph';
import { graphLights, volumeColor } from './graphAppearance';
import { volumeLabel, volumeRatio } from './graphVolume';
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
  edge?: ServiceEdge;
};
type GraphApi = ForceGraph3DInstance<ProjectNode, ProjectLink>;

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
  return 'Галактика · ' + node.label;
}

function serviceLabel(item: ServiceItem) {
  const { service } = item;
  const info = service.error || volumeLabel(item.ownLines, item.lines, item.estimated);
  return (
    '<strong>' +
    escapeHtml(item.label) +
    '</strong><p>' +
    escapeHtml(info) +
    '</p>' +
    (!service.error
      ? '<p>Файлов ' +
        (service.files ?? '—') +
        ' · узлов ' +
        (service.nodes ?? '—') +
        ' · зависимостей ' +
        item.dependencies.size +
        '</p>'
      : '') +
    (item.description ? '<p>' + escapeHtml(item.description.slice(0, 280)) + '</p>' : '') +
    (!service.error && service.hasGraph ? '<p>Открыть структуру галактики →</p>' : '')
  );
}
function nodeLabel(node: ProjectItem, center: boolean, canExit: boolean) {
  const action = center
    ? node.parent || canExit
      ? 'Вернуться на уровень выше'
      : 'Текущая галактика'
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
    '</p><p>' +
    volumeLabel(node.ownLines, node.lines, node.estimated) +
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
function buildVisibleGraph(level: ProjectItem, services?: ServiceGraph) {
  if (services) {
    const nodes = services.galaxies.map(({ id, ratio, service }) => {
      const { x, y, z } = services.positions.get(id)!;
      const available = !service.error && service.ownLines !== undefined;
      return {
        id,
        x,
        y,
        z,
        fx: x,
        fy: y,
        fz: z,
        size: available ? 9 + ratio * 11 : 9,
        color: available ? volumeColor(ratio) : '#838c99',
      };
    });
    const links: ProjectLink[] = services.edges.map((edge) => ({
      source: edge.from,
      target: edge.to,
      kind: 'dependency',
      edge,
    }));
    return { nodes, links };
  }
  const total = level.children.length;
  const maximum = level.children.reduce(
    (value, child) => Math.max(value, child.lines),
    level.lines,
  );
  function sphere(item: ProjectItem, x: number, y: number, z: number): ProjectNode {
    const volume = volumeRatio(item.lines, maximum);
    const size = (total <= 14 ? 9 : 4) + volume * 7;
    return { id: item.id, size, color: volumeColor(volume), x, y, z, fx: x, fy: y, fz: z };
  }
  const ids = new Set(level.children.map((child) => child.id));
  const links: ProjectLink[] = [];
  const nodes = [sphere(level, 0, 0, 0)];
  level.children.forEach((child, i) => {
    const angle = (i * 2 * Math.PI) / total;
    const { x, y, z } =
      total <= 14
        ? { x: 160 * Math.sin(angle), y: 160 * Math.cos(angle), z: 45 * Math.sin(angle * 3) }
        : sphericalPosition(i, total, 165);
    nodes.push(sphere(child, x, y, z));
    links.push({ source: level.id, target: child.id, kind: 'structure' });
    for (const target of child.dependencies)
      if (ids.has(target)) links.push({ source: child.id, target, kind: 'dependency' });
  });
  return { nodes, links };
}

/** На небольших уровнях название всегда видно, на плотных есть подсказка. */
function paintLabel(canvas: HTMLCanvasElement, name: string, color: string, background?: string) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.font = background ? '600 47px Inter, sans-serif' : '600 42px Inter, sans-serif';
  const text = name.length > 18 ? name.slice(0, 16) + '…' : name;
  if (background) {
    const width = Math.min(512, ctx.measureText(text).width + 46);
    ctx.fillStyle = background;
    ctx.globalAlpha = 0.95;
    ctx.beginPath();
    ctx.roundRect(256 - width / 2, 3, width, 76, 20);
    ctx.fill();
    ctx.globalAlpha = 1;
  }
  ctx.textAlign = 'center';
  ctx.fillStyle = color;
  ctx.fillText(text, 256, 57, background ? 474 : 500);
}
function labelSprite(name: string, color: string, background?: string) {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 80;
  paintLabel(canvas, name, color, background);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  const label = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, depthTest: false }));
  label.name = name;
  label.scale.set(background ? 123 : 108, background ? 19 : 17, 1);
  label.position.y = background ? -34 : -27;
  label.renderOrder = 3;
  return label;
}

/** Обводка не меняет радиус, отражающий число строк. */
function focusRing() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 192;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.beginPath();
  ctx.arc(96, 96, 81, 0, Math.PI * 2);
  ctx.lineWidth = 4;
  ctx.strokeStyle = '#fff';
  ctx.shadowColor = '#fff';
  ctx.shadowBlur = 8;
  ctx.stroke();
  const ring = new THREE.Sprite(
    new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(canvas), depthWrite: false }),
  );
  ring.visible = false;
  ring.raycast = () => {};
  return ring;
}

type SceneProps = {
  services?: ServiceGraph;
  onEdge?: (edge: ServiceEdge) => void;
  onExitRoot?: () => void;
  level: ProjectItem;
  highlighted?: string;
  onSelect: (item: ProjectItem) => void;
  onHover: (id: string | undefined) => void;
  onUnavailable: () => void;
};

export function ProjectGraph3D(props: SceneProps) {
  const { level, highlighted, services } = props;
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
    const data = buildVisibleGraph(level, services);
    const ring = services ? focusRing() : undefined;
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
            (link) =>
              link.kind === 'structure' ||
              data.links.length < 85 ||
              related(link) ||
              (!!services && !id),
          )
          .linkColor((link) =>
            related(link)
              ? colorFor('--accent')
              : services && id
                ? colorFor('--muted')
                : link.kind === 'structure'
                  ? colorFor('--muted')
                  : colorFor('--edge-outer'),
          )
          .linkWidth((link) => (related(link) ? 1.6 : services ? (id ? 0.5 : 1.1) : 0))
          .linkDirectionalArrowLength((link) =>
            link.kind === 'dependency' ? (services ? 9 : 4) : 0,
          );
        if (services && !window.matchMedia('(prefers-reduced-motion: reduce)').matches)
          graph
            .linkDirectionalParticles((link) => (related(link) ? 2 : 0))
            .linkDirectionalParticleWidth(2.2)
            .linkDirectionalParticleSpeed(0.004);
      };
      highlight.current = (id) => {
        const focused = id ? services?.services.get(id) : undefined;
        if (ring) {
          const pos = focused && services?.positions.get(focused.id);
          ring.visible = !!pos;
          if (pos) {
            ring.position.set(pos.x, pos.y, pos.z);
            ring.material.color.set(colorFor('--accent'));
            ring.scale.setScalar((9 + 11 * focused!.ratio + 5) * 2.4);
          }
        }
        for (const [key, sphere] of spheres) {
          sphere.scale.setScalar(!services && key === id ? 1.45 : 1);
          const near =
            !!focused &&
            (focused.dependencies.has(key) || items.get(key)?.dependencies.has(focused.id));
          sphere.material.opacity = !id || key === id || key === level.id || near ? 1 : 0.47;
        }
        drawLinks(id);
      };
      if (services) {
        if (ring) graph.scene().add(ring);
        graph
          .linkLabel(({ edge }) =>
            edge
              ? '<strong>' +
                escapeHtml(edge.from + ' → ' + edge.to) +
                '</strong><p>' +
                escapeHtml(evidenceLabel(edge)) +
                '</p><p>Показать источники связи</p>'
              : '',
          )
          .onLinkClick((link) => {
            if (link.edge) latest.current.onEdge?.(link.edge);
          })
          .linkCurvature((link) =>
            link.edge && items.get(link.edge.to)?.dependencies.has(link.edge.from) ? 0.25 : 0.045,
          );
      }
      graph
        .width(container.clientWidth)
        .height(container.clientHeight)
        .lights(graphLights())
        .cooldownTicks(0)
        .nodeLabel((n) =>
          services
            ? serviceLabel(services.services.get(n.id)!)
            : nodeLabel(items.get(n.id)!, n.id === level.id, !!latest.current.onExitRoot),
        )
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
          if (data.nodes.length <= (services ? 24 : 15)) {
            const sprite = labelSprite(
              items.get(n.id)!.label,
              colorFor('--text'),
              services ? colorFor('--bg') : undefined,
            );
            if (sprite) {
              labels.push(sprite);
              group.add(sprite);
            }
          }
          return group;
        })
        .linkOpacity(services?.edges.length ? 0.8 : 0.55)
        .linkDirectionalArrowRelPos(0.65)
        .onNodeClick((node) => {
          const target = node.id === level.id ? level.parent : items.get(node.id);
          if (target) latest.current.onSelect(target);
          else if (node.id === level.id) latest.current.onExitRoot?.();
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
        const slope = Math.tan((camera.fov * Math.PI) / 360);
        const distance = services
          ? Math.max(
              150 / slope,
              ...data.nodes.map(
                ({ x, y, z }) => z + Math.max((Math.abs(x) + 68) / ratio, Math.abs(y) + 55) / slope,
              ),
            )
          : 213 / slope / Math.min(1, ratio);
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
          paintLabel(
            image,
            sprite.name,
            colorFor('--text'),
            services ? colorFor('--bg') : undefined,
          );
          sprite.material.map!.needsUpdate = true;
        }
        highlight.current(latest.current.highlighted);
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
      if (ring) {
        ring.removeFromParent();
        ring.material.map?.dispose();
        ring.material.dispose();
      }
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
  }, [level, services]);
  useEffect(() => {
    highlight.current(highlighted);
  }, [level, highlighted]);

  return (
    <>
      <div
        ref={containerRef}
        className="project3d__canvas visualization__canvas"
        role="img"
        aria-label={
          services
            ? 'Трёхмерный граф связей между галактиками'
            : 'Интерактивный трёхмерный граф структуры галактики'
        }
      />
      <button className="visualization__fit" type="button" onClick={() => fit.current()}>
        Весь граф
      </button>
    </>
  );
}
