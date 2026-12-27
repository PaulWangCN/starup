import type { ReactNode } from 'react';
import {
  Activity,
  ArrowUpRight,
  Brain,
  ChartNoAxesColumn,
  FlaskConical,
  Network,
  Plug,
  RefreshCw,
  Sparkles,
  Webhook,
} from 'lucide-react';
import '../styles/capabilities.css';

interface CapLink {
  href: string;
  icon: ReactNode;
  title: string;
  tag: string;
  desc: string;
}

interface CapGroup {
  id: string;
  index: string;
  eyebrow: string;
  title: string;
  desc: string;
  links: CapLink[];
}

/**
 * 能力中心的分组只按「用户为什么来这里」组织：
 * 扩展（接外部能力）、代码与记忆（让总控更懂仓库）、洞察与治理（复盘与改进）。
 * 具体的独立页面、路由与接口都保持原样，这里只做导航聚合。
 */
const GROUPS: CapGroup[] = [
  {
    id: 'extend',
    index: '01',
    eyebrow: 'EXTEND',
    title: '扩展',
    desc: '给总控接入外部工具、可复用技能与自动化钩子，按需生效。',
    links: [
      {
        href: '#/skills',
        icon: <Sparkles size={18} aria-hidden="true" />,
        title: 'Skills',
        tag: '按需加载',
        desc: '管理可复用的技能包：查看内容、启停与删除，模型按需加载。',
      },
      {
        href: '#/mcp',
        icon: <Plug size={18} aria-hidden="true" />,
        title: 'MCP',
        tag: '外部工具',
        desc: '托管 MCP 服务，把外部工具与数据源接入 Agent。',
      },
      {
        href: '#/hooks',
        icon: <Webhook size={18} aria-hidden="true" />,
        title: 'Hooks',
        tag: '生命周期',
        desc: '在工具调用前后或会话起止时，执行你显式授权的命令。',
      },
    ],
  },
  {
    id: 'code',
    index: '02',
    eyebrow: 'CODE & MEMORY',
    title: '代码与记忆',
    desc: '让总控先看仓库地图再动手，并把项目约定跨会话沉淀下来。',
    links: [
      {
        href: '#/codegraph',
        icon: <Network size={18} aria-hidden="true" />,
        title: '代码图谱',
        tag: '本地索引',
        desc: '本地代码索引、依赖关系与符号检索，让 Agent 先看地图再读代码。',
      },
      {
        href: '#/memory',
        icon: <Brain size={18} aria-hidden="true" />,
        title: '记忆',
        tag: '跨会话',
        desc: '查看长期记忆库：项目约定、关键决策与踩坑经验。',
      },
    ],
  },
  {
    id: 'insight',
    index: '03',
    eyebrow: 'INSIGHTS',
    title: '洞察与治理',
    desc: '看清消耗与可靠性，把每次运行变成可复用的回归证据与偏好改进。',
    links: [
      {
        href: '#/usage',
        icon: <ChartNoAxesColumn size={18} aria-hidden="true" />,
        title: '用量与成本',
        tag: '账本',
        desc: '查看模型调用账本、token 消耗与成本估算。',
      },
      {
        href: '#/reliability',
        icon: <Activity size={18} aria-hidden="true" />,
        title: '可靠性',
        tag: 'Trace',
        desc: '任务级 Trace、失败归因与运行质量指标。',
      },
      {
        href: '#/evals',
        icon: <FlaskConical size={18} aria-hidden="true" />,
        title: '评测与回归门',
        tag: '回归',
        desc: '沉淀失败样本、复跑回归评测并导出 CI 回归门禁包。',
      },
      {
        href: '#/iteration',
        icon: <RefreshCw size={18} aria-hidden="true" />,
        title: '自迭代',
        tag: '改进',
        desc: '审阅偏好提案与源码进化建议，让 StarUp 慢慢更懂你。',
      },
    ],
  },
];

/** 主导航一级入口「能力」：分组展示技能、扩展与治理工具，避免它们在设置里被埋没。 */
export function CapabilitiesPage() {
  return (
    <div className="page capabilities-page">
      <div className="page-head">
        <div className="page-head-main">
          <div className="page-title-row">
            <span className="page-title-icon" aria-hidden="true">
              <Sparkles size={18} />
            </span>
            <h1 className="page-title">能力</h1>
          </div>
          <p className="page-desc">
            约定先行的默认体验之外，这里按需接入扩展与治理工具。日常开发不需要逐项配置——打开什么，才需要关心什么。
          </p>
        </div>
      </div>

      <section className="cap-defaults" aria-label="默认约定">
        <span className="cap-defaults-icon" aria-hidden="true">
          <Sparkles size={16} />
        </span>
        <div className="cap-defaults-main">
          <h2 className="cap-defaults-title">默认就能开工，不必先配置</h2>
          <p className="cap-defaults-desc">
            总控助手会自动选择模型、拆解任务并按需生成专家。只有需要接入外部工具、沉淀技能或复盘运行质量时，才需要进入下面的能力。
          </p>
        </div>
        <div className="cap-defaults-links">
          <a className="cap-defaults-link" href="#/settings" title="在设置中管理模型与 Agent">
            模型与 Agent
            <ArrowUpRight size={13} aria-hidden="true" />
          </a>
        </div>
      </section>

      <div className="cap-groups">
        {GROUPS.map((group) => (
          <section key={group.id} className="cap-group" data-id={group.id} aria-labelledby={`cap-group-${group.id}`}>
            <div className="cap-group-head">
              <span className="cap-group-index mono" aria-hidden="true">
                {group.index}
              </span>
              <div className="cap-group-heading">
                <div className="cap-group-title-row">
                  <h2 className="cap-group-title" id={`cap-group-${group.id}`}>
                    {group.title}
                  </h2>
                  <span className="cap-group-eyebrow mono">{group.eyebrow}</span>
                </div>
                <p className="cap-group-desc">{group.desc}</p>
              </div>
            </div>
            <div className="cap-grid">
              {group.links.map((link) => (
                <a key={link.href} href={link.href} className="cap-card" title={link.desc}>
                  <span className="cap-card-icon" aria-hidden="true">
                    {link.icon}
                  </span>
                  <span className="cap-card-body">
                    <span className="cap-card-head">
                      <span className="cap-card-title">{link.title}</span>
                      <span className="cap-card-tag">{link.tag}</span>
                    </span>
                    <span className="cap-card-desc">{link.desc}</span>
                  </span>
                  <ArrowUpRight size={15} className="cap-card-arrow" aria-hidden="true" />
                </a>
              ))}
            </div>
          </section>
        ))}
      </div>

      <p className="cap-footnote">
        这些能力都是可选的，不配置也不影响对话与任务。原来的地址（如 <code>#/skills</code>、<code>#/mcp</code>
        ）保持可用，可直接收藏。
      </p>
    </div>
  );
}
