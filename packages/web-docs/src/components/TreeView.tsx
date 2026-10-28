import { NavLink, useLocation } from 'react-router-dom';
import { routeOf } from '../docs/links';
import type { TreeNode } from '../docs/types';

function NodeLabel({ node }: { node: TreeNode }) {
  if (!node.page) return <span className="tree__label tree__label--empty">{node.name}</span>;

  return (
    <NavLink to={routeOf(node.page.path)} className="tree__label" end>
      {node.name}
    </NavLink>
  );
}

/** Открыт ли узел: раскрываем ветку, внутри которой лежит текущая страница. */
function containsRoute(node: TreeNode, pathname: string): boolean {
  if (node.page && routeOf(node.page.path) === pathname) return true;

  return node.children.some((child) => containsRoute(child, pathname));
}

function TreeItem({ node, pathname }: { node: TreeNode; pathname: string }) {
  if (node.children.length === 0) {
    return (
      <li className="tree__item">
        <NodeLabel node={node} />
      </li>
    );
  }

  return (
    <li className="tree__item">
      <details open={containsRoute(node, pathname)}>
        <summary>
          <NodeLabel node={node} />
        </summary>
        <TreeView nodes={node.children} />
      </details>
    </li>
  );
}

export function TreeView({ nodes }: { nodes: TreeNode[] }) {
  const { pathname } = useLocation();

  return (
    <ul className="tree">
      {nodes.map((node) => (
        <TreeItem key={node.name} node={node} pathname={pathname} />
      ))}
    </ul>
  );
}
