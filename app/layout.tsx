import type { Metadata, Viewport } from 'next';
import './globals.css';
import './future.css';

export const metadata: Metadata = {
  title: 'MAS AUTOMATE PICK SYSTEM',
  description: 'EFL · MAS weekly plan tracking from ZMMBE, KFC, PFC, PLANT and TRR reports',
};
export const viewport: Viewport = { width: 'device-width', initialScale: 1, viewportFit: 'cover' };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* v148: the theme chosen on this device, set before the first paint (no flash) */}
        <script dangerouslySetInnerHTML={{ __html: "try{if(window.chrome&&window.chrome.webview)document.documentElement.classList.add('desk-app')}catch(e){}try{var t=localStorage.getItem('mas-theme');if(t==='light'||t==='dark')document.documentElement.setAttribute('data-theme',t)}catch(e){}try{var ss=JSON.parse(localStorage.getItem('shade-tracker-session')||'null'),uu=ss&&ss.user&&ss.user.username,pp=uu&&JSON.parse(localStorage.getItem('mas-prof:'+uu)||'null');if(pp){var de=document.documentElement;de.setAttribute('data-wall',pp.wall||'grid');de.style.setProperty('--wall-dim',String(pp.wallDim==null?0.55:pp.wallDim));if(pp.wall==='img'){var ww=JSON.parse(localStorage.getItem('mas-wall:'+uu)||'null');if(ww&&ww.img)de.style.setProperty('--wall-img','url(\"'+ww.img+'\")')}}}catch(e){}try{document.documentElement.setAttribute('data-ui',localStorage.getItem('mas-ui-mode')==='advanced'?'advanced':'simple')}catch(e){document.documentElement.setAttribute('data-ui','simple')}" }} />
        {/* v258: one click only — a double click (or a second click on the same button within 0.7 s) does nothing more.
            Runs first (window, capture), before the page's own click handlers. A button that must take quick repeat clicks
            can carry data-multi.
            v264: only real clicks of a person are checked — a click the page makes itself (the drop zone opening the file
            chooser) and clicks in fields are let through; the v258 guard took the file chooser's click for a second click. */}
        <script dangerouslySetInnerHTML={{ __html: "(function(){var last=null,t=0;window.addEventListener('click',function(e){if(!e.isTrusted)return;var tg=e.target;if(tg&&(tg.tagName==='SELECT'||tg.tagName==='TEXTAREA'||(tg.tagName==='INPUT'&&!/^(submit|button)$/i.test(tg.type))))return;var el=tg&&tg.closest&&tg.closest('button,a.btn,[role=button],input[type=submit],input[type=button]');if(!el||el.closest('[data-multi]'))return;var now=Date.now();if(e.detail>1||(el===last&&now-t<700)){e.preventDefault();e.stopPropagation();e.stopImmediatePropagation();return;}last=el;t=now;},true);window.addEventListener('dblclick',function(e){if(!e.isTrusted)return;var el=e.target&&e.target.closest&&e.target.closest('button,a.btn,[role=button]');if(el&&!el.closest('[data-multi]')){e.preventDefault();e.stopPropagation();e.stopImmediatePropagation();}},true);})();" }} />
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="" />
        <link
          rel="stylesheet"
          href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500&family=Montserrat:wght@400;500;600;700;800&family=IBM+Plex+Sans+Condensed:wght@500;600&family=IBM+Plex+Sans:wght@400;500;600&family=Noto+Sans+Sinhala:wght@400;600&family=Orbitron:wght@600;700;800&family=Sora:wght@400;500;600;700&family=JetBrains+Mono:wght@400;600&display=swap"
        />
      </head>
      <body>{children}</body>
    </html>
  );
}
