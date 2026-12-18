export type RoleAnalystOutput = {
  nodes: {
    name: string;
    detail: string;
    tags: string[];
    capabilities: string[];
    /** Что сущность делает, по-русски и коротко: для навигации, а не для кода. */
    label: string;
  }[];
  whyDepends: string;
  howUsed: string;
  whatPresupposed: string;
};
