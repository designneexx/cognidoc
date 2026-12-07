import ForceGraph3D from '3d-force-graph';
import * as THREE from 'three';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { DOC, nodeAnchor, routeOf, type DocNode, type DocPage } from '../docs/doc';

type NodeKind = 'project' | 'package' | 'file' | 'entity';
type ProjectNode = {
  id: string;
  label: string;
  kind: NodeKind;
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
  linkOpacity(value: number): ForceGraphApi;
  linkDirectionalArrowLength(value: number): ForceGraphApi;
  linkDirectionalArrowRelPos(value: number): ForceGraphApi;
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
    const manifest = pages.find((page) => page.relPath === (dir ? `${dir}/package.json` : 'package.json'));
    const label = dir || DOC?.project || 'Проект';
    return {
      id: `package:${dir || '.'}`,
      dir,
      label,
      pages: pages.filter((page) => inside(page.relPath, dir)),
    };
  }).map((group) => {
    const manifest = pages.find((page) => page.relPath === (group.dir ? `${group.dir}/package.json` : 'package.json'));
    return { ...group, label: manifest?.name || group.label };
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

function countLines(page: DocPage): number {
  return Math.max(1, ...page.nodes.map((node) => node.toLine), 1);
}

function makeNode(
  input: Omit<ProjectNode, 'color' | 'size' | 'risk'> & { incoming: number; outgoing: number },
  maxLines: number,
  maxDependencies: number,
): ProjectNode {
  const code = Math.log1p(input.lines) / Math.log1p(Math.max(1, maxLines));
  const links = Math.log1p(input.dependencies) / Math.log1p(Math.max(1, maxDependencies));
  const risk = Math.min(1, code * 0.55 + links * 0.3 + Math.min(1, input.incoming / 12) * 0.15);
  const size = Math.min(11, 2.5 + Math.sqrt(input.lines) * 0.35 + Math.sqrt(input.incoming + input.outgoing) * 0.65);
  return { ...input, risk, color: riskColor(risk), size };
}

function buildVisibleGraph(activeId: string, packages: PackageGroup[], pages: DocPage[]): GraphData {
  const rootId = 'project';
  const activePackage = packages.find((item) => item.id === activeId);
  const activePage = pages.find((item) => `file:${item.relPath}` === activeId);
  const isProject = activeId === rootId;
  const packageView = Boolean(activePackage);
  const parent = isProject ? undefined : activePackage?.id ?? `package:${dirname(activePage?.relPath ?? '') || '.'}`;
  const children: Array<{ id: string; label: string; kind: NodeKind; relPath?: string; name?: string; lines: number; dependencies: number; detail: string; hasChildren: boolean }> = [];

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
        relPath: entity.relPath,
        name: entity.name,
        lines: Math.max(1, entity.toLine - entity.fromLine + 1),
        dependencies: entity.dependencies.length,
        detail: entity.detail || entity.description,
        hasChildren: false,
      });
    }
  }

  const activePageCount = activePackage?.pages.length ?? pages.length;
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
  }, Math.max(1, ...pages.map(countLines)), 1);

  const visible = children.map((item, index) => makeNode({
    ...item,
    parentId: activeId,
    incoming: 0,
    outgoing: item.dependencies,
    children: item.hasChildren,
    x: Math.cos((index / Math.max(1, children.length)) * Math.PI * 2) * 90,
    y: -70,
    z: Math.sin((index / Math.max(1, children.length)) * Math.PI * 2) * 90,
  }, Math.max(1, ...children.map((child) => child.lines)), Math.max(1, ...children.map((child) => child.dependencies))));
  root.x = 0;
  root.y = 75;
  root.z = 0;
  const nodes = [root, ...visible];
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const links: ProjectLink[] = visible.map((node) => ({ source: root.id, target: node.id, kind: 'structure' }));
  const visibleIdForPath = (path: string, entityName?: string): string | undefined => {
    if (entityName && activePage && path === activePage.relPath) return `entity:${path}::${entityName}`;
    const direct = `file:${path}`;
    if (byId.has(direct)) return direct;
    const group = packages.filter((item) => inside(path, item.dir)).sort((a, b) => b.dir.length - a.dir.length)[0];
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

export function ProjectGraph3D() {
  const navigate = useNavigate();
  const containerRef = useRef<HTMLDivElement>(null);
  const clickRef = useRef<(node: ProjectNode) => void>(() => undefined);
  const [history, setHistory] = useState<string[]>(['project']);
  const pages = useMemo(() => Object.values(DOC?.pages ?? {}).sort((a, b) => a.relPath.localeCompare(b.relPath)), []);
  const packages = useMemo(() => getPackages(pages), [pages]);
  const activeId = history[history.length - 1] ?? 'project';
  const data = useMemo(() => buildVisibleGraph(activeId, packages, pages), [activeId, packages, pages]);
  const canGoBack = history.length > 1;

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

    instance
      .graphData(data)
      .nodeId('id')
      .nodeLabel((node) => `<strong>${escapeHtml(node.label)}</strong><br>${escapeHtml(node.kind)} · ${node.lines} строк · ${node.dependencies} зависимостей · риск ${Math.round(node.risk * 100)}%<br>${escapeHtml(node.detail)}`)
      .nodeVal((node) => node.size)
      .nodeColor((node) => node.color)
      .nodeThreeObject((node) => {
        const geometry = node.kind === 'project'
          ? new THREE.DodecahedronGeometry(node.size, 0)
          : node.kind === 'package'
            ? new THREE.OctahedronGeometry(node.size, 0)
            : node.kind === 'file'
              ? new THREE.BoxGeometry(node.size * 1.35, node.size * 1.35, node.size * 1.35)
              : new THREE.SphereGeometry(node.size, 16, 12);
        return new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color: node.color, roughness: 0.5, metalness: 0.12 }));
      })
      .linkColor((link) => link.kind === 'structure' ? colorFor('--border', '#30363d') : colorFor('--edge-outer', '#a371f7'))
      .linkOpacity(0.68)
      .linkDirectionalArrowLength(2.5)
      .linkDirectionalArrowRelPos(0.6)
      .onNodeClick((node) => clickRef.current(node))
      .backgroundColor(colorFor('--bg', '#0d1117'))
      .showNavInfo(false)
      .enableNodeDrag(true);

    const resize = (): void => {
      const bounds = container.getBoundingClientRect();
      if (bounds.width > 0 && bounds.height > 0) instance.width(bounds.width).height(bounds.height);
    };
    const observer = new ResizeObserver(resize);
    observer.observe(container);
    resize();
    return () => {
      observer.disconnect();
      instance._destructor();
    };
  }, [data]);

  if (!DOC) return null;

  return (
    <section className="sec project3d">
      <h2>Структура проекта в 3D</h2>
      <p className="cat__hint">Щёлкните пакет, файл или сущность, чтобы раскрыть следующий уровень. Перетаскивайте фон для вращения графа; колесо меняет масштаб. Размер и цвет узла отражают объём кода и число связей.</p>
      <div className="project3d__toolbar">
        <button type="button" onClick={() => setHistory((current) => current.length > 1 ? current.slice(0, -1) : current)} disabled={!canGoBack}>← Назад</button>
        <span>{data.nodes[0]?.label ?? DOC.project}</span>
        <span className="cat__size">{data.nodes.length - 1} узлов на уровне</span>
      </div>
      {pages.length === 0 ? <p className="cat__hint">В документации нет файлов для отображения.</p> : (
        <div ref={containerRef} className="project3d__canvas" role="img" aria-label="Интерактивный трёхмерный граф структуры проекта" />
      )}
    </section>
  );
}
