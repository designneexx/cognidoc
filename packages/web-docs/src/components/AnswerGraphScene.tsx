import ForceGraph3D from '3d-force-graph';
import { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import type { AnswerResearchGraph } from '../ask/researchGraph';
import {
  answerNodeLabel,
  answerSceneData,
  type AnswerSceneData,
  type AnswerSceneNode,
} from './answerGraphModel';

type GraphApi = {
  graphData(data: AnswerSceneData): GraphApi;
  width(value: number): GraphApi;
  height(value: number): GraphApi;
  nodeLabel(value: typeof answerNodeLabel): GraphApi;
  nodeThreeObject(value: (node: AnswerSceneNode) => THREE.Object3D): GraphApi;
  linkColor(value: (link: AnswerSceneData['links'][number]) => string): GraphApi;
  linkWidth(value: (link: AnswerSceneData['links'][number]) => number): GraphApi;
  linkOpacity(value: number): GraphApi;
  linkDirectionalArrowLength(value: number): GraphApi;
  linkDirectionalArrowRelPos(value: number): GraphApi;
  backgroundColor(value: string): GraphApi;
  showNavInfo(value: boolean): GraphApi;
  enableNodeDrag(value: boolean): GraphApi;
  zoomToFit(duration: number, padding: number): GraphApi;
  renderer(): THREE.WebGLRenderer;
  _destructor(): void;
};

function numberedNode(node: AnswerSceneNode): THREE.Object3D {
  const group = new THREE.Group();
  group.add(
    new THREE.Mesh(
      new THREE.SphereGeometry(5, 16, 12),
      new THREE.MeshStandardMaterial({ color: node.color, roughness: 0.5, metalness: 0.12 }),
    ),
  );
  const canvas = document.createElement('canvas');
  canvas.width = 96;
  canvas.height = 64;
  const context = canvas.getContext('2d');
  if (!context) return group;
  context.fillStyle = '#ffffff';
  context.font = 'bold 42px sans-serif';
  context.textAlign = 'center';
  context.fillText(String(node.order), 48, 48);
  const label = new THREE.Sprite(
    new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(canvas), depthTest: false }),
  );
  label.position.y = 10;
  label.scale.set(18, 12, 1);
  group.add(label);
  return group;
}

function disposeNodes(objects: THREE.Object3D[]): void {
  objects.forEach((object) =>
    object.traverse((child) => {
      if (child instanceof THREE.Mesh) child.geometry.dispose();
      if (child instanceof THREE.Mesh || child instanceof THREE.Sprite) {
        const materials = Array.isArray(child.material) ? child.material : [child.material];
        materials.forEach((material) => {
          if ('map' in material && material.map instanceof THREE.Texture) material.map.dispose();
          material.dispose();
        });
      }
    }),
  );
}

/** A live scene containing only the files from this answer's research trace. */
export function AnswerGraphScene({
  graph,
  onUnavailable,
}: {
  graph: AnswerResearchGraph;
  onUnavailable: () => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const apiRef = useRef<GraphApi | null>(null);
  const objects = useRef(new Map<string, THREE.Object3D>());
  const onUnavailableRef = useRef(onUnavailable);
  onUnavailableRef.current = onUnavailable;
  const [failed, setFailed] = useState(false);
  const data = useMemo(() => answerSceneData(graph), [graph]);
  const dataRef = useRef(data);
  dataRef.current = data;
  const firstFit = useRef(false);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || failed) return;
    let instance: GraphApi | undefined;
    let observer: ResizeObserver | undefined;
    let canvas: HTMLCanvasElement | undefined;
    const fail = (): void => {
      setFailed(true);
      onUnavailableRef.current();
    };
    let width = Math.max(1, container.clientWidth);
    let height = Math.max(1, container.clientHeight);
    try {
      instance = new ForceGraph3D(container) as unknown as GraphApi;
      apiRef.current = instance;
      instance
        .width(width)
        .height(height)
        .nodeLabel(answerNodeLabel)
        .nodeThreeObject((node) => {
          const object = objects.current.get(node.id) ?? numberedNode(node);
          objects.current.set(node.id, object);
          object.traverse((child) => {
            if (child instanceof THREE.Mesh && child.material instanceof THREE.MeshStandardMaterial)
              child.material.color.set(node.color);
          });
          return object;
        })
        .linkColor((link) => (link.kind === 'sequence' ? '#58a6ff' : '#a371f7'))
        .linkWidth((link) => (link.kind === 'sequence' ? 1.8 : 0.6))
        .linkOpacity(0.75)
        .linkDirectionalArrowLength(3.5)
        .linkDirectionalArrowRelPos(0.7)
        .backgroundColor(
          getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() || '#0d1117',
        )
        .showNavInfo(false)
        .enableNodeDrag(false)
        .graphData(dataRef.current);
      canvas = instance.renderer().domElement;
      canvas.addEventListener('webglcontextlost', fail);
      const resize = (): void => {
        const nextWidth = container.clientWidth;
        const nextHeight = container.clientHeight;
        if (!nextWidth || !nextHeight || (width === nextWidth && height === nextHeight)) return;
        width = nextWidth;
        height = nextHeight;
        instance?.width(width).height(height);
      };
      observer = new ResizeObserver(resize);
      observer.observe(container);
      resize();
    } catch {
      fail();
    }
    return () => {
      observer?.disconnect();
      canvas?.removeEventListener('webglcontextlost', fail);
      instance?._destructor();
      disposeNodes([...objects.current.values()]);
      objects.current.clear();
      apiRef.current = null;
    };
  }, [failed]);

  useEffect(() => {
    if (failed || !apiRef.current) return;
    apiRef.current.graphData(data);
    if (firstFit.current || !data.nodes.length) return;
    const frame = requestAnimationFrame(() => {
      apiRef.current?.zoomToFit(0, 45);
      firstFit.current = true;
    });
    return () => cancelAnimationFrame(frame);
  }, [data, failed]);

  if (failed) return null;
  return (
    <>
      <div className="answer-graph__toolbar">
        <span>{data.nodes.length} файлов</span>
        <button type="button" onClick={() => apiRef.current?.zoomToFit(500, 45)}>
          Показать весь граф
        </button>
      </div>
      <div
        ref={containerRef}
        className="project3d__canvas answer-graph__canvas"
        role="img"
        aria-label="3D граф файлов ответа: номера обозначают порядок чтения"
      />
    </>
  );
}
