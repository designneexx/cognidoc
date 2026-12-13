import ForceGraph3D from '3d-force-graph';
import * as THREE from 'three';
import { marked } from 'marked';
import packageIcon from 'lucide-static/icons/package.svg?raw';
import fileIcon from 'lucide-static/icons/file-code.svg?raw';
import entityIcon from 'lucide-static/icons/code-2.svg?raw';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { DOC, nodeAnchor, routeOf, type DocPage } from '../docs/doc';
import type { AnswerResearchGraph } from '../ask/researchGraph';
import { AnswerGraphScene } from './AnswerGraphScene';

type NodeKind = 'project' | 'package' | 'file' | 'entity';
type ProjectNode = {
  id: string;
  label: string;
  kind: NodeKind;
  entityKind?: string;
  relPath?: string;
  name?: string;
  parentId?: string;
  lines: number;
  dependencies: number;
  risk: number;
  color: string;
  size: number;
  children: boolean;
  detail: string;
  x?: number;
  y?: number;
  z?: number;
  fx?: number;
  fy?: number;
  fz?: number;
};
type ProjectLink = {
  source: string | ProjectNode;
  target: string | ProjectNode;
  kind: 'structure' | 'dependency';
};
type GraphData = { nodes: ProjectNode[]; links: ProjectLink[] };
type ForceGraphApi = {
  graphData(data: GraphData): ForceGraphApi;
  width(value: number): ForceGraphApi;
  height(value: number): ForceGraphApi;
  nodeId(value: string): ForceGraphApi;
  nodeLabel(value: (node: ProjectNode) => string): ForceGraphApi;
  nodeVal(value: (node: ProjectNode) => number): ForceGraphApi;
  nodeColor(value: (node: ProjectNode) => string): ForceGraphApi;
  nodeThreeObject(value: (node: ProjectNode) => THREE.Object3D): ForceGraphApi;
  linkColor(value: (link: ProjectLink) => string): ForceGraphApi;
  linkWidth(value: (link: ProjectLink) => number): ForceGraphApi;
  linkOpacity(value: number): ForceGraphApi;
  linkDirectionalArrowLength(value: number): ForceGraphApi;
  linkDirectionalArrowRelPos(value: number): ForceGraphApi;
  zoomToFit(duration?: number, padding?: number, filterFn?: (node: ProjectNode) => boolean): ForceGraphApi;
  cameraPosition(position: { x: number; y: number; z: number }, lookAt?: { x: number; y: number; z: number }, transitionDuration?: number): ForceGraphApi;
  controls(): { target: THREE.Vector3 };
  camera(): THREE.Camera;
  renderer(): THREE.WebGLRenderer;
  onNodeClick(value: (node: ProjectNode) => void): ForceGraphApi;
  backgroundColor(value: string): ForceGraphApi;
  showNavInfo(value: boolean): ForceGraphApi;
  enableNodeDrag(value: boolean): ForceGraphApi;
  _destructor(): void;
};

type PackageGroup = { id: string; dir: string; label: string; pages: DocPage[] };

function dirname(path: string): string {
  const index = path.lastIndexOf('/');
  return index < 0 ? '' : path.slice(0, index);
}

function inside(path: string, dir: string): boolean {
  return dir === '' || path === dir || path.startsWith(`${dir}/`);
}

function getPackages(pages: DocPage[]): PackageGroup[] {
  const manifestDirs = [...new Set(
    pages.filter((page) => page.relPath === 'package.json' || page.relPath.endsWith('/package.json'))
      .map((page) => dirname(page.relPath)),
  )].sort();
  const nested = manifestDirs.filter(Boolean);
  const boundaries = nested.length > 0 ? nested : [''];

  return boundaries.map((dir) => {
    const label = dir ? dir.slice(dir.lastIndexOf('/') + 1) : DOC?.project || 'Проект';
    return {
      id: `package:${dir || '.'}`,
      dir,
      label,
      pages: pages.filter((page) => inside(page.relPath, dir)),
    };
  });
}

function riskColor(risk: number): string {
  const stops = [
    { at: 0, rgb: [57, 185, 128] },
    { at: 0.5, rgb: [228, 207, 70] },
    { at: 0.75, rgb: [237, 135, 61] },
    { at: 1, rgb: [227, 75, 75] },
  ];
  const value = Math.max(0, Math.min(1, risk));
  let index = 0;
  while (index < stops.length - 2 && value > stops[index + 1]!.at) index++;
  const from = stops[index]!;
  const to = stops[index + 1]!;
  const amount = (value - from.at) / (to.at - from.at);
  return `#${from.rgb.map((channel, i) => Math.round(channel + (to.rgb[i]! - channel) * amount).toString(16).padStart(2, '0')).join('')}`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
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

function nodeHeading(node: ProjectNode): string {
  if (node.kind === 'package') return `Пакет: ${node.label}`;
  if (node.kind === 'file') return `Файл: ${node.label}`;
  if (node.kind === 'entity') return `${entityKindLabel(node.entityKind ?? '')}: ${node.label}`;
  return `Проект: ${node.label}`;
}

function nodeIcon(node: ProjectNode): string {
  if (node.kind === 'package' || node.kind === 'project') return packageIcon;
  if (node.kind === 'file') return fileIcon;
  return entityIcon;
}

function renderMarkdown(value: string): string {
  const html = marked.parse(escapeHtml(value), { async: false }) as string;
  return html
    .replace(/\bhref="([^"]*)"/gi, (_match: string, href: string) =>
      `href="${/^(https?:\/\/|mailto:|\/|#|\.\.?\/)/i.test(href) ? href : '#'}"`,
    )
    .replace(/<img\b[^>]*>/gi, '');
}


function countLines(page: DocPage): number {
  return Math.max(1, ...page.nodes.map((node) => node.toLine), 1);
}

function makeNode(
  input: Omit<ProjectNode, 'color' | 'size' | 'risk'> & { incoming: number; outgoing: number },
  maxLines: number,
  maxDependencies: number,
): ProjectNode {
  const code = Math.sqrt(input.lines / Math.max(1, maxLines));
  const links = Math.log1p(input.dependencies) / Math.log1p(Math.max(1, maxDependencies));
  const risk = Math.min(1, code * 0.55 + links * 0.3 + Math.min(1, input.incoming / 12) * 0.15);
  const size = Math.min(11, 2.5 + code * 7 + Math.sqrt(input.incoming + input.outgoing) * 0.5);
  return { ...input, risk, color: riskColor(risk), size };
}

function sphericalPosition(index: number, total: number, radius: number): { x: number; y: number; z: number } {
  const y = 1 - ((index + 0.5) / total) * 2;
  const ringRadius = Math.sqrt(1 - y * y);
  const angle = index * Math.PI * (3 - Math.sqrt(5));
  return {
    x: Math.cos(angle) * ringRadius * radius,
    y: y * radius,
    z: Math.sin(angle) * ringRadius * radius,
  };
}

function buildVisibleGraph(activeId: string, packages: PackageGroup[], pages: DocPage[]): GraphData {
  const rootId = 'project';
  const activePackage = packages.find((item) => item.id === activeId);
  const activePage = pages.find((item) => `file:${item.relPath}` === activeId);
  const isProject = activeId === rootId;
  const packageView = Boolean(activePackage);
  const parent = isProject ? undefined : activePackage?.id ?? `package:${dirname(activePage?.relPath ?? '') || '.'}`;
  const children: Array<{ id: string; label: string; kind: NodeKind; entityKind?: string; relPath?: string; name?: string; lines: number; dependencies: number; detail: string; hasChildren: boolean }> = [];

  if (isProject && packages.length > 1) {
    for (const group of packages) {
      const lines = group.pages.reduce((sum, page) => sum + countLines(page), 0);
      children.push({ id: group.id, label: group.label, kind: 'package', lines, dependencies: 0, detail: `${group.pages.length} файлов`, hasChildren: group.pages.length > 0 });
    }
  } else if (isProject || packageView) {
    const selected = isProject ? pages : activePackage!.pages;
    for (const page of selected) {
      const lines = countLines(page);
      children.push({ id: `file:${page.relPath}`, label: page.relPath, kind: 'file', relPath: page.relPath, lines, dependencies: page.dependsOn.length, detail: page.purpose, hasChildren: page.nodes.length > 0 });
    }
  } else if (activePage) {
    for (const entity of activePage.nodes) {
      children.push({
        id: `entity:${entity.relPath}::${entity.name}`,
        label: entity.name,
        kind: 'entity',
        entityKind: entity.kind,
        relPath: entity.relPath,
        name: entity.name,
        lines: Math.max(1, entity.toLine - entity.fromLine + 1),
        dependencies: entity.dependencies.length,
        detail: entity.detail || entity.description,
        hasChildren: false,
      });
    }
  }

  const maxPageLines = pages.reduce((max, page) => Math.max(max, countLines(page)), 1);

  const root = makeNode({
    id: activeId,
    label: isProject ? DOC?.project ?? 'Проект' : activePackage?.label ?? activePage?.relPath ?? activeId,
    kind: isProject ? 'project' : activePackage ? 'package' : 'file',
    ...(activePage?.relPath ? { relPath: activePage.relPath } : {}),
    parentId: parent,
    lines: activePage ? countLines(activePage) : activePackage ? activePackage.pages.reduce((sum, page) => sum + countLines(page), 0) : pages.reduce((sum, page) => sum + countLines(page), 0),
    dependencies: activePage?.dependsOn.length ?? activePackage?.pages.reduce((sum, page) => sum + page.dependsOn.length, 0) ?? pages.reduce((sum, page) => sum + page.dependsOn.length, 0),
    incoming: 0,
    outgoing: children.length,
    children: children.length > 0,
    detail: isProject ? `${pages.length} файлов · ${packages.length} пакетов` : activePackage ? `${activePackage.pages.length} файлов` : activePage?.purpose ?? '',
  }, maxPageLines, 1);

  const visible = children.map((item, index) => {
    const position = sphericalPosition(index, children.length, 180);
    return makeNode({
      ...item,
      parentId: activeId,
      incoming: 0,
      outgoing: item.dependencies,
      children: item.hasChildren,
      x: position.x,
      y: position.y,
      z: position.z,
      fx: position.x,
      fy: position.y,
      fz: position.z,
    }, children.reduce((max, child) => Math.max(max, child.lines), 1), children.reduce((max, child) => Math.max(max, child.dependencies), 1));
  });
  root.x = 0;
  root.y = 0;
  root.z = 0;
  root.fx = 0;
  root.fy = 0;
  root.fz = 0;
  const nodes = [root, ...visible];
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const links: ProjectLink[] = visible.map((node) => ({ source: root.id, target: node.id, kind: 'structure' }));
  const packagesBySpecificity = [...packages].sort((a, b) => b.dir.length - a.dir.length);
  const visibleIdForPath = (path: string, entityName?: string): string | undefined => {
    if (entityName && activePage && path === activePage.relPath) return `entity:${path}::${entityName}`;
    const direct = `file:${path}`;
    if (byId.has(direct)) return direct;
    const group = packagesBySpecificity.find((item) => inside(path, item.dir));
    if (group && byId.has(group.id)) return group.id;
    return undefined;
  };
  const seen = new Set<string>();
  const addDependency = (source: string, target: string): void => {
    if (source === target || !byId.has(source) || !byId.has(target)) return;
    const key = `${source}->${target}`;
    if (seen.has(key)) return;
    seen.add(key);
    links.push({ source, target, kind: 'dependency' });
  };

  if (activePage) {
    const entityIds = new Set(visible.map((node) => node.id));
    for (const entity of activePage.nodes) {
      const source = `entity:${entity.relPath}::${entity.name}`;
      for (const relation of entity.dependencies) {
        addDependency(source, visibleIdForPath(relation.relPath, relation.name) ?? '');
      }
    }
    // Dependencies between entities are actual documentation relations; no synthetic edges are added.
    void entityIds;
  } else {
    const pageByPath = new Map(pages.map((page) => [page.relPath, page]));
    for (const page of pages) {
      const source = visibleIdForPath(page.relPath);
      if (!source) continue;
      for (const relation of page.dependsOn) {
        const target = visibleIdForPath(relation.relPath);
        if (target) addDependency(source, target);
      }
      for (const entity of page.nodes) {
        for (const relation of entity.dependencies) {
          const target = visibleIdForPath(relation.relPath);
          if (target) addDependency(source, target);
        }
      }
      void pageByPath;
    }
  }

  return { nodes, links };
}

/** Use the answer trace when supplied; otherwise show the existing project overview. */
export function ProjectGraph3D({ answerGraph, onUnavailable = () => undefined }: {
  answerGraph?: AnswerResearchGraph;
  onUnavailable?: () => void;
} = {}) {
  return answerGraph ? <AnswerGraphScene graph={answerGraph} onUnavailable={onUnavailable} /> : <ProjectStructureGraph3D />;
}

function ProjectStructureGraph3D() {
  const navigate = useNavigate();
  const sectionRef = useRef<HTMLElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const clickRef = useRef<(node: ProjectNode) => void>(() => undefined);
  const [history, setHistory] = useState<string[]>(['project']);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedPackage, setSelectedPackage] = useState('');
  const [selectedFile, setSelectedFile] = useState('');
  const [selectedEntity, setSelectedEntity] = useState('');
  const graphRef = useRef<ForceGraphApi | null>(null);
  const nodeMaterialsRef = useRef<Map<string, THREE.MeshStandardMaterial>>(new Map());
  const nodeObjectsRef = useRef<Map<string, THREE.Object3D>>(new Map());
  const matchedNodeIdsRef = useRef<Set<string>>(new Set());
  const filterActiveRef = useRef(false);
  const animateNodesRef = useRef<() => void>(() => undefined);
  const pages = useMemo(() => Object.values(DOC?.pages ?? {}).sort((a, b) => a.relPath.localeCompare(b.relPath)), []);
  const packages = useMemo(() => getPackages(pages), [pages]);
  const activeId = history[history.length - 1] ?? 'project';
  const activePackage = packages.find((item) => item.id === activeId);
  const activePage = pages.find((item) => `file:${item.relPath}` === activeId);
  const data = useMemo(() => buildVisibleGraph(activeId, packages, pages), [activeId, packages, pages]);
  const filterActive = Boolean(searchQuery.trim() || selectedPackage || selectedFile || selectedEntity);
  const matchedNodeIds = useMemo(() => {
    const query = searchQuery.trim().toLocaleLowerCase();
    const selectedPackageGroup = packages.find((item) => item.id === selectedPackage);
    const selectedEntityPage = pages.find((page) => page.nodes.some((node) => `entity:${node.relPath}::${node.name}` === selectedEntity));
    const selectedEntityNode = selectedEntityPage?.nodes.find((node) => `entity:${node.relPath}::${node.name}` === selectedEntity);
    const containsPage = (node: ProjectNode, path: string): boolean => {
      if (node.kind === 'package') return packages.find((item) => item.id === node.id)?.pages.some((page) => page.relPath === path) ?? false;
      return node.relPath === path;
    };

    return new Set(data.nodes.slice(1).filter((node) => {
      if (query && ![node.label, node.name, node.relPath, node.detail, node.entityKind]
        .some((value) => value?.toLocaleLowerCase().includes(query))) return false;
      if (selectedPackage && node.id !== selectedPackage
        && !(selectedPackageGroup && node.relPath && selectedPackageGroup.pages.some((page) => page.relPath === node.relPath))) return false;
      if (selectedFile && !containsPage(node, selectedFile)) return false;
      if (selectedEntity && (!selectedEntityPage || !selectedEntityNode
        || !containsPage(node, selectedEntityPage.relPath)
        || (node.kind === 'entity' && node.id !== selectedEntity))) return false;
      return true;
    }).map((node) => node.id));
  }, [data, pages, packages, searchQuery, selectedPackage, selectedFile, selectedEntity]);

  useEffect(() => {
    setSelectedPackage('');
    setSelectedFile('');
    setSelectedEntity('');
  }, [activeId]);

  useEffect(() => {
    matchedNodeIdsRef.current = matchedNodeIds;
    filterActiveRef.current = filterActive;
  }, [matchedNodeIds, filterActive]);

  const canGoBack = history.length > 1;

  useEffect(() => {
    const syncFullscreen = (): void => {
      setIsFullscreen(document.fullscreenElement === sectionRef.current);
    };
    document.addEventListener('fullscreenchange', syncFullscreen);
    return () => document.removeEventListener('fullscreenchange', syncFullscreen);
  }, []);

  const toggleFullscreen = (): void => {
    const section = sectionRef.current;
    if (!section) return;
    if (document.fullscreenElement === section) {
      void document.exitFullscreen().catch(() => undefined);
      return;
    }
    void section.requestFullscreen().catch(() => undefined);
  };

  clickRef.current = (node) => {
    if (node.children) {
      setHistory((current) => [...current, node.id]);
      return;
    }
    if (node.relPath && node.kind === 'entity') {
      navigate(`${routeOf(node.relPath)}#${nodeAnchor(node.name ?? '')}`);
    } else if (node.relPath && node.kind === 'file') {
      navigate(routeOf(node.relPath));
    }
  };

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return undefined;
    const styles = getComputedStyle(document.documentElement);
    const colorFor = (property: string, fallback: string): string => styles.getPropertyValue(property).trim() || fallback;
    const instance = new ForceGraph3D(container) as unknown as ForceGraphApi;
    graphRef.current = instance;
    nodeMaterialsRef.current.clear();
    const nodeIdByObject = new Map<THREE.Object3D, string>();
    let hoveredNodeId: string | undefined;
    const nodeColorById = new Map(data.nodes.map((node) => [node.id, node.color]));
    type LinkHighlight = { value: number; target: number; color: string };
    const backgroundColor = new THREE.Color(colorFor('--bg', '#0d1117'));
    const linkBaseColorByLink = new Map(data.links.map((link) => {
      const original = link.kind === 'structure' ? colorFor('--border', '#30363d') : colorFor('--edge-outer', '#a371f7');
      return [link, new THREE.Color(original).lerp(backgroundColor, 0.97)] as const;
    }));
    const linkColorScratch = new THREE.Color();
    const linkHighlightColorScratch = new THREE.Color();
    const linkHighlightByLink = new Map<ProjectLink, LinkHighlight>(
      data.links.map((link) => [link, { value: 0, target: 0, color: '' }]),
    );
    const linkWidth = (link: ProjectLink): number =>
      (linkHighlightByLink.get(link)?.value ?? 0) * 2.5;
    const linkColor = (link: ProjectLink): string => {
      const dimmed = linkColorScratch.copy(linkBaseColorByLink.get(link) ?? backgroundColor);
      const highlight = linkHighlightByLink.get(link);
      if (highlight?.value) {
        dimmed.lerp(linkHighlightColorScratch.set(highlight.color), highlight.value);
      }
      return `#${dimmed.getHexString()}`;
    };

    let animationFrame = 0;
    let lastFrameTime = 0;
    const animateHover = (time: number): void => {
      const delta = Math.min(time - (lastFrameTime || time - 16), 64);
      lastFrameTime = time;
      const amount = 1 - Math.exp(-delta / 90);
      let animating = false;

      for (const [object, id] of nodeIdByObject) {
        const target = id === hoveredNodeId
          ? 2.25
          : filterActiveRef.current && matchedNodeIdsRef.current.has(id) ? 1.75 : 1;
        const next = object.scale.x + (target - object.scale.x) * amount;
        if (Math.abs(target - next) < 0.005) {
          object.scale.setScalar(target);
        } else {
          object.scale.setScalar(next);
          animating = true;
        }
      }

      for (const highlight of linkHighlightByLink.values()) {
        const next = highlight.value + (highlight.target - highlight.value) * amount;
        if (Math.abs(highlight.target - next) < 0.005) {
          highlight.value = highlight.target;
        } else {
          highlight.value = next;
          animating = true;
        }
      }

      instance.linkColor(linkColor);
      instance.linkWidth(linkWidth);
      if (animating) {
        animationFrame = requestAnimationFrame(animateHover);
      } else {
        animationFrame = 0;
        lastFrameTime = 0;
      }
    };
    const scheduleHoverAnimation = (): void => {
      if (animationFrame === 0) animationFrame = requestAnimationFrame(animateHover);
    };
    animateNodesRef.current = scheduleHoverAnimation;

    instance
      .graphData(data)
      .nodeId('id')
      .nodeLabel((node) => `<strong class="scene-tooltip__title"><span class="scene-tooltip__icon">${nodeIcon(node)}</span>${escapeHtml(nodeHeading(node))}</strong><ul><li>${node.lines} строк</li><li>${node.dependencies} зависимостей</li><li>Риск: ${Math.round(node.risk * 100)}%</li></ul>${node.detail ? `<div class="scene-tooltip__description">${renderMarkdown(node.detail)}</div>` : ''}`)
      .nodeVal((node) => node.size)
      .nodeColor((node) => node.color)
      .nodeThreeObject((node) => {
        const geometry = new THREE.SphereGeometry(node.size, 16, 12);
        const material = new THREE.MeshStandardMaterial({ color: node.color, roughness: 0.5, metalness: 0.12, transparent: true, opacity: 1 });
        nodeMaterialsRef.current.set(node.id, material);
        const object = new THREE.Mesh(geometry, material);
        nodeIdByObject.set(object, node.id);
        nodeObjectsRef.current.set(node.id, object);
        return object;
      })
      .linkColor(linkColor)
      .linkWidth(linkWidth)
      .linkOpacity(0.68)
      .linkDirectionalArrowLength(2.5)
      .linkDirectionalArrowRelPos(0.6)
      .onNodeClick((node) => clickRef.current(node))
      .backgroundColor(colorFor('--bg', '#0d1117'))
      .showNavInfo(false)
      .enableNodeDrag(false);

    const canvas = instance.renderer().domElement;
    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    const setHoveredNode = (nextHoveredNodeId: string | undefined): void => {
      if (nextHoveredNodeId === hoveredNodeId) return;
      hoveredNodeId = nextHoveredNodeId;

      for (const link of data.links) {
        const sourceId = typeof link.source === 'string' ? link.source : link.source.id;
        const targetId = typeof link.target === 'string' ? link.target : link.target.id;
        const highlight = linkHighlightByLink.get(link);
        if (!highlight) continue;
        const related = Boolean(hoveredNodeId && (hoveredNodeId === sourceId || hoveredNodeId === targetId));
        highlight.target = related ? 1 : 0;
        if (related && hoveredNodeId) {
          highlight.color = nodeColorById.get(hoveredNodeId) ?? '#30363d';
        }
      }

      canvas.style.cursor = hoveredNodeId ? 'pointer' : '';
      scheduleHoverAnimation();
    };
    const updateHover = (event: PointerEvent): void => {
      const bounds = canvas.getBoundingClientRect();
      if (bounds.width === 0 || bounds.height === 0) return;
      pointer.x = ((event.clientX - bounds.left) / bounds.width) * 2 - 1;
      pointer.y = -((event.clientY - bounds.top) / bounds.height) * 2 + 1;
      raycaster.setFromCamera(pointer, instance.camera());
      const nodeObjects = [...nodeIdByObject.keys()];
      const intersection = raycaster.intersectObjects(nodeObjects, false)[0];
      setHoveredNode(intersection ? nodeIdByObject.get(intersection.object) : undefined);
    };
    const clearHover = (): void => {
      setHoveredNode(undefined);
    };
    canvas.addEventListener('pointermove', updateHover);
    canvas.addEventListener('pointerleave', clearHover);

    const resize = (): void => {
      const bounds = container.getBoundingClientRect();
      if (bounds.width > 0 && bounds.height > 0) instance.width(bounds.width).height(bounds.height);
    };
    const observer = new ResizeObserver(resize);
    observer.observe(container);
    resize();
    return () => {
      observer.disconnect();
      canvas.removeEventListener('pointermove', updateHover);
      canvas.removeEventListener('pointerleave', clearHover);
      canvas.style.cursor = '';
      if (animationFrame !== 0) cancelAnimationFrame(animationFrame);
      for (const object of nodeObjectsRef.current.values()) {
        if (object instanceof THREE.Mesh) object.geometry.dispose();
      }
      for (const material of nodeMaterialsRef.current.values()) material.dispose();
      nodeMaterialsRef.current.clear();
      nodeObjectsRef.current.clear();
      animateNodesRef.current = () => undefined;
      graphRef.current = null;
      instance._destructor();
    };
  }, [data]);

  useEffect(() => {
    const dimmed = new Set(data.nodes
      .filter((node) => node.id !== 'project' && filterActive && !matchedNodeIds.has(node.id))
      .map((node) => node.id));
    for (const [id, material] of nodeMaterialsRef.current) {
      material.opacity = dimmed.has(id) ? 0.25 : 1;
    }
    animateNodesRef.current();
    if (!filterActive || matchedNodeIds.size === 0) return undefined;
    const frame = requestAnimationFrame(() => {
      const graph = graphRef.current;
      if (!graph) return;
      const selectedNodes = data.nodes.filter((node) => matchedNodeIds.has(node.id));
      const positionedNodes = selectedNodes.filter((node) =>
        Number.isFinite(node.x) && Number.isFinite(node.y) && Number.isFinite(node.z),
      );
      if (positionedNodes.length === 0) return;

      const root = data.nodes.find((node) => node.id === 'project');
      const graphCenter = new THREE.Vector3(root?.x ?? 0, root?.y ?? 0, root?.z ?? 0);
      const target = positionedNodes.reduce(
        (sum, node) => sum.add(new THREE.Vector3(node.x!, node.y!, node.z!)),
        new THREE.Vector3(),
      ).divideScalar(positionedNodes.length);
      const direction = target.clone().sub(graphCenter);
      if (direction.lengthSq() < 1e-6) {
        const firstDirection = positionedNodes
          .map((node) => new THREE.Vector3(node.x!, node.y!, node.z!).sub(graphCenter))
          .find((candidate) => candidate.lengthSq() >= 1e-6);
        if (!firstDirection) return;
        direction.copy(firstDirection);
      }
      direction.normalize();

      const distance = 260;
      const position = graphCenter.clone().addScaledVector(direction, distance);
      graph.controls().target.copy(graphCenter);
      graph.cameraPosition(position, graphCenter, 700);
    });
    return () => cancelAnimationFrame(frame);
  }, [data, filterActive, matchedNodeIds]);

  if (!DOC) return null;

  return (
    <section ref={sectionRef} className="sec project3d">
      <h2>Структура проекта в 3D</h2>
      <p className="cat__hint">Щёлкните пакет, файл или сущность, чтобы раскрыть следующий уровень. Перетаскивайте фон для вращения графа; колесо меняет масштаб. Размер и цвет узла отражают объём кода и число связей.</p>
      <div className="project3d__toolbar">
        <button type="button" onClick={() => setHistory((current) => current.length > 1 ? current.slice(0, -1) : current)} disabled={!canGoBack}>← Назад</button>
        <span>{data.nodes[0]?.label ?? DOC.project}</span>
        <span className="cat__size">{data.nodes.length - 1} узлов на уровне</span>
        <div className="project3d__filters">
          <input
            type="search"
            aria-label="Поиск по узлам графа"
            placeholder="Поиск по названию, описанию или пути"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
          />
          {activeId === 'project' && (
            <select aria-label="Фильтр по пакету" value={selectedPackage} onChange={(event) => setSelectedPackage(event.target.value)}>
              <option value="">Все пакеты</option>
              {packages.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
          )}
          {activePackage && (
            <select aria-label="Фильтр по файлу" value={selectedFile} onChange={(event) => setSelectedFile(event.target.value)}>
              <option value="">Все файлы</option>
              {activePackage.pages.map((page) => <option key={page.relPath} value={page.relPath}>{page.relPath}</option>)}
            </select>
          )}
          {activePage && (
            <select aria-label="Фильтр по код-сниппету" value={selectedEntity} onChange={(event) => setSelectedEntity(event.target.value)}>
              <option value="">Все узлы</option>
              {activePage.nodes.map((node) => {
                const id = `entity:${node.relPath}::${node.name}`;
                return <option key={id} value={id}>{node.name} — {node.relPath}</option>;
              })}
            </select>
          )}
          <button type="button" onClick={() => {
            setSearchQuery('');
            setSelectedPackage('');
            setSelectedFile('');
            setSelectedEntity('');
          }} disabled={!filterActive}>Сбросить фильтры</button>
        </div>
        <button
          type="button"
          className="project3d__fullscreen"
          aria-pressed={isFullscreen}
          onClick={toggleFullscreen}
        >
          {isFullscreen ? 'Выйти из полного экрана' : 'На весь экран'}
        </button>
      </div>
      {pages.length === 0 ? <p className="cat__hint">В документации нет файлов для отображения.</p> : (
        <div ref={containerRef} className="project3d__canvas" role="img" aria-label="Интерактивный трёхмерный граф структуры проекта" />
      )}
    </section>
  );
}
