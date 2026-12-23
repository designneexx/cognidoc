import type { DeepNodePlan } from '@cognidoc/contracts';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { deepGraphLayout, type PlacedNode } from './deepGraphLayout';
import { graphLights } from './graphAppearance';

type Handlers = {
  toggle: (id: string) => void;
  hover: (node?: PlacedNode, above?: boolean) => void;
  fail: () => void;
};

/** Сцена не запускает физическую симуляцию. По одному пакету на каждую
 * геометрию и один кадр на изменение камеры, темы или выбора. */
export function mountDeepGraph(element: HTMLElement, plan: DeepNodePlan, events: Handlers) {
  const { nodes, links, radius } = deepGraphLayout(plan);
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  const canvas = renderer.domElement;
  const scene = new THREE.Scene();
  scene.add(...graphLights());
  element.appendChild(canvas);
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 8 * radius);
  camera.position.z = 3 * radius;
  const controls = new OrbitControls(camera, canvas);
  controls.minZoom = 0.4;
  controls.maxZoom = Math.max(6, radius / 30);

  const solid = new THREE.MeshStandardMaterial({ roughness: 0.42, metalness: 0.08 });
  const transform = new THREE.Object3D();
  const groups = (['sphere', 'cube', 'cylinder'] as const).flatMap((shape) => {
    const members = nodes.filter((node) => node.shape === shape);
    if (!members.length) return [];
    const geometry =
      shape === 'sphere'
        ? new THREE.SphereGeometry(1, 22, 16)
        : shape === 'cube'
          ? new THREE.BoxGeometry(1.56, 1.56, 1.56)
          : new THREE.CylinderGeometry(0.85, 0.85, 1.8, 24);
    const mesh = new THREE.InstancedMesh(geometry, solid, members.length);
    transform.rotation.set(shape === 'sphere' ? 0 : 0.4, -0.48, 0);
    members.forEach(({ position, size }, i) => {
      transform.position.set(...position);
      transform.scale.setScalar(size);
      transform.updateMatrix();
      mesh.setMatrixAt(i, transform.matrix);
    });
    scene.add(mesh);
    return [{ mesh, members }];
  });

  const edges = new THREE.BufferGeometry();
  edges.setAttribute(
    'position',
    new THREE.Float32BufferAttribute(
      links.flatMap(({ source, target }) => [...source.position, ...target.position]),
      3,
    ),
  );
  const edgeColors = new THREE.BufferAttribute(new Float32Array(links.length * 6), 3);
  edges.setAttribute('color', edgeColors);
  const lines = new THREE.LineSegments(edges, new THREE.LineBasicMaterial({ vertexColors: true }));
  const arrows = new THREE.InstancedMesh(
    new THREE.ConeGeometry(2.4, 7, 8),
    new THREE.MeshBasicMaterial(),
    links.length,
  );
  // Даже на плотном графе линии не должны заслонять узел под курсором.
  for (const object of [lines, arrows]) {
    object.renderOrder = -1;
    object.material.depthWrite = false;
  }
  const up = new THREE.Vector3(0, 1, 0);
  transform.scale.setScalar(1);
  links.forEach(({ source, target }, i) => {
    const start = new THREE.Vector3(...source.position);
    const end = new THREE.Vector3(...target.position);
    const direction = new THREE.Vector3().subVectors(end, start).normalize();
    transform.position.copy(end).addScaledVector(direction, -target.size * 1.3 - 6);
    transform.quaternion.setFromUnitVectors(up, direction);
    transform.updateMatrix();
    arrows.setMatrixAt(i, transform.matrix);
  });
  scene.add(lines, arrows);

  const labels = nodes.slice(0, nodes.length <= 45 ? nodes.length : 1).map((node) => {
    const label = document.createElement('span');
    label.textContent = node.item.name;
    label.className = 'deep-graph__label';
    element.appendChild(label);
    return { node, label };
  });

  let selected: ReadonlySet<string> = new Set();
  let focus: PlacedNode | undefined;
  let frame = 0;
  const draw = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      renderer.render(scene, camera);
      const { clientWidth: width, clientHeight: height } = element;
      const scale = (height * camera.zoom) / (camera.top - camera.bottom);
      // Подписи ближних уровней имеют приоритет. При вращении скрываем
      // пересекающиеся имена до следующего свободного положения.
      const spots = labels.map(({ node, label }) => {
        const v = new THREE.Vector3(...node.position).project(camera);
        return {
          x: ((v.x + 1) * width) / 2,
          y: ((1 - v.y) * height) / 2,
          r: node.size * scale * 1.18,
          label,
          w: label.offsetWidth,
          h: label.offsetHeight,
        };
      });
      const occupied = spots.map(({ x, y, r }) => ({ x, y, w: r * 2, h: r * 2 }));
      for (const { label, x, y, r, w, h } of spots) {
        const place = [
          { x, y: y + r + 4 + h / 2 },
          { x, y: y - r - 4 - h / 2 },
          { x: x + Math.sign(x - width / 2) * (r + 4 + w / 2), y },
        ].find(
          (p) =>
            p.x > w / 2 &&
            p.x < width - w / 2 &&
            p.y > h / 2 &&
            p.y < height - h / 2 &&
            !occupied.some(
              (b) =>
                Math.abs(p.x - b.x) < (w + b.w) / 2 + 2 && Math.abs(p.y - b.y) < (h + b.h) / 2 + 2,
            ),
        );
        label.style.visibility = place ? 'visible' : 'hidden';
        if (!place) continue;
        occupied.push({ ...place, w, h });
        label.style.left = place.x + 'px';
        label.style.top = place.y - h / 2 + 'px';
      }
    });
  };
  const included = (node: PlacedNode) => node.item.role === 'root' || selected.has(node.item.id);
  const refresh = () => {
    const style = getComputedStyle(element);
    const color = (name: string) => new THREE.Color(style.getPropertyValue(name).trim());
    const background = color('--bg');
    const muted = color('--muted');
    const accent = color('--accent');
    // Доли смешиваются в пространстве sRGB для одинакового контраста в темах.
    const blend = (amount: number) =>
      muted
        .clone()
        .convertLinearToSRGB()
        .lerp(background.clone().convertLinearToSRGB(), amount)
        .convertSRGBToLinear();
    const dense = links.length > 100;
    const off = blend(0.38);
    const dim = blend(dense ? 0.8 : 0.62);
    const inactive = blend(dense ? 0.92 : 0.8);
    const connected = new Set([focus]);
    links.forEach(({ source, target }, i) => {
      const active = focus === source || focus === target;
      if (active) {
        connected.add(source);
        connected.add(target);
      }
      const enabled = included(source) && included(target);
      const edge = active ? accent : !enabled ? inactive : focus || dense ? dim : off;
      edgeColors.setXYZ(2 * i, edge.r, edge.g, edge.b);
      edgeColors.setXYZ(2 * i + 1, edge.r, edge.g, edge.b);
      arrows.setColorAt(i, !focus && enabled ? (dense ? off : muted) : edge);
    });
    edgeColors.needsUpdate = true;
    if (arrows.instanceColor) arrows.instanceColor.needsUpdate = true;
    for (const { mesh, members } of groups) {
      members.forEach((node, i) => {
        const base = included(node) ? new THREE.Color(node.color) : off.clone();
        if (node === focus) base.lerp(new THREE.Color('white'), 0.32);
        else if (focus && !connected.has(node)) base.lerp(background, 0.6);
        mesh.setColorAt(i, base);
      });
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
    for (const { node, label } of labels) label.style.opacity = included(node) ? '1' : '0.48';
    draw();
  };

  const pointer = new THREE.Vector2();
  const raycaster = new THREE.Raycaster();
  const pick = (event: PointerEvent) => {
    const rect = canvas.getBoundingClientRect();
    pointer.set(
      (2 * (event.clientX - rect.left)) / rect.width - 1,
      1 - (2 * (event.clientY - rect.top)) / rect.height,
    );
    raycaster.setFromCamera(pointer, camera);
    const hit = raycaster.intersectObjects(
      groups.map(({ mesh }) => mesh),
      false,
    )[0];
    if (hit?.instanceId === undefined) return;
    return groups.find(({ mesh }) => mesh === hit.object)?.members[hit.instanceId];
  };
  const hover = (node?: PlacedNode) => {
    if (focus === node) return;
    focus = node;
    canvas.toggleAttribute('data-node', !!node && node.item.role !== 'root');
    events.hover(node, pointer.y < 0);
    refresh();
  };
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  let down: [number, number] | undefined;
  canvas.addEventListener(
    'pointerdown',
    (e) => {
      down = e.button === 0 && e.isPrimary ? [e.clientX, e.clientY] : undefined;
      hover();
    },
    options,
  );
  canvas.addEventListener(
    'pointermove',
    (e) => {
      if (!e.buttons && e.pointerType !== 'touch') hover(pick(e));
    },
    options,
  );
  canvas.addEventListener('pointerleave', () => hover(), options);
  canvas.addEventListener(
    'pointerup',
    (e) => {
      if (down && Math.hypot(e.clientX - down[0], e.clientY - down[1]) < 5) {
        const node = pick(e);
        hover(node);
        if (node && node.item.role !== 'root') events.toggle(node.item.id);
      }
      down = undefined;
    },
    options,
  );
  canvas.addEventListener('webglcontextlost', events.fail, options);
  controls.addEventListener('change', draw);
  controls.addEventListener('start', () => hover());
  const resize = new ResizeObserver(() => {
    const { clientWidth: w, clientHeight: h } = element;
    if (!w || !h) return;
    const scale = radius / Math.min(w, h);
    camera.top = h * scale;
    camera.bottom = -camera.top;
    camera.right = w * scale;
    camera.left = -camera.right;
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(w, h);
    draw();
  });
  resize.observe(element);
  const theme = new MutationObserver(refresh);
  theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  return {
    select(ids: ReadonlySet<string>) {
      selected = ids;
      refresh();
    },
    fit() {
      hover();
      controls.reset();
      draw();
    },
    dispose() {
      cancelAnimationFrame(frame);
      listeners.abort();
      resize.disconnect();
      theme.disconnect();
      controls.removeEventListener('change', draw);
      controls.dispose();
      solid.dispose();
      for (const { mesh } of groups) {
        mesh.geometry.dispose();
        mesh.dispose();
      }
      lines.geometry.dispose();
      lines.material.dispose();
      arrows.geometry.dispose();
      arrows.material.dispose();
      arrows.dispose();
      renderer.dispose();
      element.replaceChildren();
    },
  };
}
