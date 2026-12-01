'use client';

import { useEffect, useState } from 'react';

const apiBase = (process.env.NEXT_PUBLIC_API_URL || 'http://127.0.0.1:3001').replace(/\/$/, '');
const tools = [
  { title: 'Incoming invoices', description: 'Review XML and ZUGFeRD documents, inspect validation findings, and download results.', href: '/incoming/', icon: '↓', tone: 'mint', label: 'RECEIVE & REVIEW' },
  { title: 'Create an invoice', description: 'Prepare an invoice, generate structured XML, and check it with the configured ruleset.', href: '/invoices/', icon: '＋', tone: 'violet', label: 'CREATE & VALIDATE' },
  { title: 'Validation reports', description: 'Check service availability and review recorded validation outcomes.', href: '/validation/', icon: '✓', tone: 'blue', label: 'QUALITY CHECKS' },
  { title: 'Workspace settings', description: 'Configure your business profile, delivery details, and workspace preferences.', href: '/settings/', icon: '⚙', tone: 'amber', label: 'WORKSPACE' },
];

export default function Home() {
  const [health, setHealth] = useState({ state: 'checking', text: 'Checking API and validator…' });
  useEffect(() => {
    let active = true;
    fetch(`${apiBase}/api/health`, { credentials: 'include' })
      .then(async response => { if (!response.ok) throw new Error('API did not respond successfully.'); return response.json(); })
      .then(data => { if (!active) return; const validator = data.validator; setHealth(validator?.running ? { state: 'ready', text: `${validator.engine} · ${validator.ruleset}` } : { state: 'limited', text: validator?.configured ? 'API is online; start the configured KoSIT validator to run invoice checks.' : 'API is online; KoSIT validator is not configured.' }); })
      .catch(() => { if (active) setHealth({ state: 'offline', text: 'API is not reachable. Start the backend or check its deployment URL.' }); });
    return () => { active = false; };
  }, []);

  return <main className="dashboard">
    <aside className="rail"><a className="brand" href="/"> <span className="brand-mark">L</span><span>ledgerly<span className="dot">.</span></span></a><div className="rail-bottom"><span className="secure-dot"/>Private workspace</div></aside>
    <section className="main-column">
      <header className="topbar"><div className="crumb"><span>Workspace</span><b>/</b><strong>Overview</strong></div><a className="top-link" href="/onboarding/">Open workspace <span>↗</span></a></header>
      <div className="page-content">
        <div className="welcome-row"><div><div className="eyebrow"><span className="eyebrow-dot"/> E-INVOICING WORKSPACE</div><h1>Invoice operations,<br/><em>made clear.</em></h1><p className="intro">Create, review, and validate German business invoices from one secure workspace.</p></div><a className="primary-button" href="/onboarding/"><span>＋</span> Get started <b>→</b></a></div>
        <section className={`health-card ${health.state}`} aria-live="polite"><span className="health-icon">{health.state === 'ready' ? '✓' : health.state === 'checking' ? '◌' : '!'}</span><div><small>PROCESSING STATUS</small><strong>{health.state === 'ready' ? 'Validator ready' : health.state === 'checking' ? 'Connecting to services' : health.state === 'offline' ? 'Backend unavailable' : 'Validation unavailable'}</strong><p>{health.text}</p></div><span className="health-tag">{health.state === 'ready' ? 'LIVE' : 'STATUS'}</span></section>
        <div className="section-heading"><div><small>YOUR WORKSPACE</small><h2>Choose a workflow</h2></div><span>Independent tools · one account</span></div>
        <section className="tool-grid">{tools.map((tool, index) => <a className="tool-card" href={tool.href} key={tool.title} style={{ '--delay': `${index * 70}ms` }}><div className="card-top"><span className={`tool-icon ${tool.tone}`}>{tool.icon}</span><span className="card-arrow">↗</span></div><small className="card-label">{tool.label}</small><h3>{tool.title}</h3><p>{tool.description}</p><span className="card-link">Open workflow <b>→</b></span></a>)}</section>
        <section className="privacy-note"><div className="privacy-mark">⌂</div><div><strong>Invoice files are for your records.</strong><p>Download and keep your originals on your own computer. This service is being configured to process invoices temporarily; do not rely on this prototype as your only archive.</p></div><span className="privacy-badge">LOCAL RETENTION</span></section>
        <footer className="footer"><span>© 2026 Ledgerly</span><span>German e-invoicing · XRechnung · ZUGFeRD</span></footer>
      </div>
    </section>
  </main>;
}
