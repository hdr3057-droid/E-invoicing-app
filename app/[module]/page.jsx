const modules = ['onboarding','auth','invoices','incoming','customers','exports','validation','archive','settings','billing'];
const legacyPage = { incoming: 'delivery.html?tab=inbox', exports: 'archive.html#exports' };
const pageTitle = { onboarding: 'Set up your workspace', auth: 'Sign in', invoices: 'Invoices', incoming: 'Incoming invoices', customers: 'Customers', exports: 'Exports', validation: 'Validation', archive: 'Archive', settings: 'Settings', billing: 'Plan and billing' };

export function generateStaticParams() { return modules.map(module => ({ module })); }

export default async function ModulePage({ params }) {
  const { module } = await params;
  if (!modules.includes(module)) return <main className="not-found"><a href="/">← Back to overview</a><h1>Workflow not found</h1></main>;
  const source = legacyPage[module] || `${module}.html`;
  const sourceUrl = new URL(`https://ledgerly.invalid/legacy/${source}`);
  sourceUrl.searchParams.set('apiBase', (process.env.NEXT_PUBLIC_API_URL || 'http://127.0.0.1:3001').replace(/\/$/, ''));
  return <main className="workflow-frame"><header className="frame-bar"><a href="/" aria-label="Back to workspace">← <span>Workspace overview</span></a><div><span className="frame-secure"/>Ledgerly workspace</div><strong>{pageTitle[module]}</strong></header><iframe title={pageTitle[module]} src={`${sourceUrl.pathname}${sourceUrl.search}`} allow="clipboard-read; clipboard-write"/></main>;
}
