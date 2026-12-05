import { useNavigate } from 'react-router-dom';
import type { CategoryGraph } from '../docs/categoryGraph';
import { categoryRoute, nodeAnchor, routeOf } from '../docs/doc';
import { ThreeCategoryGraph } from './ThreeCategoryGraph';

export function CategoryGraph3D({ graph }: { graph: CategoryGraph }) {
  const navigate = useNavigate();

  if (graph.nodes.length === 0) return null;

  return (
    <section className="sec cat3d">
      <h2>Граф в 3D</h2>
      <p className="cat__hint">
        Перетаскивайте фон, чтобы вращать граф; используйте колесо для масштаба, правую кнопку мыши
        для перемещения. Размер показывает объём кода и число связей. Цвет — оценка сложности и
        критичности по объёму кода и связям: от зелёного к красному. Это оценка по документации,
        а не измеренная цикломатическая сложность.
      </p>
      <ul className="cat3d__legend" aria-label="Легенда 3D-графа">
        <li><span className="cat3d__shape cat3d__shape--entity" /> сущность</li>
        <li><span className="cat3d__shape cat3d__shape--category" /> категория</li>
        <li><span className="cat3d__gradient" /> проще / меньше критичность → сложнее / критичнее</li>
      </ul>
      <ThreeCategoryGraph
        graph={graph}
        onNodeClick={(node) => {
          if (node.kind === 'category' && node.category) {
            navigate(categoryRoute(node.category));
            return;
          }
          if (node.relPath) {
            navigate(`${routeOf(node.relPath)}${node.name ? `#${nodeAnchor(node.name)}` : ''}`);
          }
        }}
      />
    </section>
  );
}
