import './globals.css';

export const metadata = {
  title: 'Ledgerly — German e-invoicing workspace',
  description: 'Prepare, validate, and download structured German business invoices.',
};

export default function RootLayout({ children }) {
  const apiBase = (process.env.NEXT_PUBLIC_API_URL || 'http://127.0.0.1:3001').replace(/\/$/, '');
  const safeApiBase = JSON.stringify(apiBase).replaceAll('<', '\\u003c');
  return <html lang="en"><body>
    <script dangerouslySetInnerHTML={{ __html: `window.LEDGERLY_API_BASE=${safeApiBase};` }} />
    {children}
  </body></html>;
}
